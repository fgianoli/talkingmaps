import os
import uuid
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db, get_system_db
from core.security import get_current_user, require_editor
from core.config import settings
from core.quota import check_quota, add_usage, remove_upload

router = APIRouter()

ALLOWED_TYPES = {
    "image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml",
    "video/mp4", "video/webm",
    "audio/mpeg", "audio/ogg", "audio/wav",
    "application/pdf",
}

# Fallback extension per accepted type, used when the uploaded filename carries
# nothing usable. content_type is validated against ALLOWED_TYPES first, so this
# never trusts the client any further than that check already does.
_EXT_BY_TYPE = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif",
    "image/webp": ".webp", "image/svg+xml": ".svg",
    "video/mp4": ".mp4", "video/webm": ".webm",
    "audio/mpeg": ".mp3", "audio/ogg": ".ogg", "audio/wav": ".wav",
    "application/pdf": ".pdf",
}


def _check_content(content_type: str, content: bytes) -> None:
    """Refuse a file that is not what its declared type says.

    The type comes from the browser and costs nothing to fake. Images are opened,
    the others are recognised by the bytes every file of that format starts with.
    """
    bad = HTTPException(status_code=400, detail="Il contenuto del file non corrisponde al tipo dichiarato")
    head = content[:64]
    if content_type == "image/svg+xml":
        sample = content[:4096].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
        if not (sample.startswith(b"<?xml") or sample.startswith(b"<svg") or sample.startswith(b"<!--") or sample.startswith(b"<!doctype svg")) or b"<svg" not in content[:65536].lower():
            raise bad
    elif content_type.startswith("image/"):
        try:
            from PIL import Image
            from io import BytesIO
            with Image.open(BytesIO(content)) as img:
                img.verify()
        except Exception:
            raise bad
    elif content_type == "application/pdf":
        if not head.startswith(b"%PDF-"):
            raise bad
    elif content_type == "video/mp4":
        if head[4:8] != b"ftyp":
            raise bad
    elif content_type == "video/webm":
        if not head.startswith(b"\x1a\x45\xdf\xa3"):
            raise bad
    elif content_type == "audio/ogg":
        if not head.startswith(b"OggS"):
            raise bad
    elif content_type == "audio/wav":
        if not (head.startswith(b"RIFF") and head[8:12] == b"WAVE"):
            raise bad
    elif content_type == "audio/mpeg":
        if not (head.startswith(b"ID3") or (len(head) > 1 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0)):
            raise bad


@router.get("/")
async def list_media(
    story_id: int | None = None,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    q = "SELECT id, filename, original_name, mime_type, file_size, file_path, thumbnail_path, width, height, story_id, created_at FROM media"
    params = {}
    # story_id narrows the list; it must never replace the ownership filter, or any
    # user could enumerate another user's media by guessing story ids.
    clauses = []
    if story_id is not None:
        clauses.append("story_id = :sid")
        params["sid"] = story_id
    if user["role"] != "admin":
        clauses.append("owner_id = :uid")
        params["uid"] = user["id"]
    if clauses:
        q += " WHERE " + " AND ".join(clauses)
    q += " ORDER BY created_at DESC"
    result = await db.execute(text(q), params)
    return [dict(r) for r in result.mappings().all()]


@router.post("/upload")
async def upload_media(
    file: UploadFile = File(...),
    story_id: int | None = Form(None),
    user: dict = Depends(require_editor),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    if file.content_type not in ALLOWED_TYPES:
        raise HTTPException(status_code=400, detail=f"Tipo file non supportato: {file.content_type}")
    if story_id is not None:
        # Attaching a file to a story is a write on that story
        from core.authz import require_story_access
        await require_story_access(db, story_id, user, require_role="editor")

    content = await file.read()
    if len(content) > settings.MAX_UPLOAD_SIZE_MB * 1024 * 1024:
        raise HTTPException(status_code=400, detail=f"File troppo grande (max {settings.MAX_UPLOAD_SIZE_MB}MB)")

    _check_content(file.content_type, content)
    await check_quota(system_db, user["id"], len(content))

    # The extension decides how the file is served, so it follows the type that
    # was just checked and never the name the browser sent: "page.html" declared
    # as image/png used to be stored as .html and served as a page of this site.
    ext = _EXT_BY_TYPE[file.content_type]
    filename = f"{uuid.uuid4().hex}{ext}"

    # Determine subdirectory based on type
    if file.content_type.startswith("image"):
        subdir = "media/images"
    elif file.content_type.startswith("video"):
        subdir = "media/videos"
    elif file.content_type.startswith("audio"):
        subdir = "media/audio"
    else:
        subdir = "media/docs"

    dirpath = os.path.join(settings.UPLOAD_DIR, subdir)
    os.makedirs(dirpath, exist_ok=True)
    filepath = os.path.join(dirpath, filename)

    with open(filepath, "wb") as f:
        f.write(content)

    # Get image dimensions if applicable
    width, height = None, None
    thumbnail_path = None
    if file.content_type.startswith("image") and file.content_type != "image/svg+xml":
        try:
            from PIL import Image
            from io import BytesIO
            img = Image.open(BytesIO(content))
            width, height = img.size

            # Create thumbnail (max 400px)
            thumb_size = (400, 400)
            img.thumbnail(thumb_size, Image.LANCZOS)
            thumb_filename = f"thumb_{filename}"
            thumb_dir = os.path.join(settings.UPLOAD_DIR, "media/thumbnails")
            os.makedirs(thumb_dir, exist_ok=True)
            thumb_path = os.path.join(thumb_dir, thumb_filename)
            img.save(thumb_path, quality=85)
            thumbnail_path = f"/uploads/media/thumbnails/{thumb_filename}"
        except Exception:
            pass

    file_url = f"/uploads/{subdir}/{filename}"
    result = await db.execute(text(
        """INSERT INTO media (filename, original_name, mime_type, file_size, file_path, thumbnail_path, width, height, owner_id, story_id)
           VALUES (:fn, :orig, :mime, :size, :path, :thumb, :w, :h, :owner, :sid)
           RETURNING id"""
    ), {
        "fn": filename, "orig": file.filename, "mime": file.content_type,
        "size": len(content), "path": file_url, "thumb": thumbnail_path,
        "w": width, "h": height, "owner": user["id"], "sid": story_id,
    })
    media_id = result.fetchone()[0]
    await db.commit()
    await add_usage(system_db, user["id"], len(content))

    return {
        "id": media_id,
        "url": file_url,
        "thumbnail": thumbnail_path,
        "filename": file.filename,
        "mime_type": file.content_type,
        "size": len(content),
        "width": width,
        "height": height,
    }


@router.delete("/{media_id}")
async def delete_media(
    media_id: int,
    user: dict = Depends(require_editor),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    # Ownership check: only owner or admin
    if user["role"] != "admin":
        result = await db.execute(text("SELECT file_path, thumbnail_path, owner_id, file_size FROM media WHERE id = :id AND owner_id = :uid"), {"id": media_id, "uid": user["id"]})
    else:
        result = await db.execute(text("SELECT file_path, thumbnail_path, owner_id, file_size FROM media WHERE id = :id"), {"id": media_id})
    row = result.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Media non trovato o non autorizzato")

    # Delete files from disk (remove_upload refuses anything outside the upload folder)
    remove_upload(row[0])
    remove_upload(row[1])

    await db.execute(text("DELETE FROM media WHERE id = :id"), {"id": media_id})
    await db.commit()
    # Give back what the upload was charged, to whoever was charged for it
    await add_usage(system_db, row[2], -int(row[3] or 0))
    return {"detail": "Media eliminato"}
