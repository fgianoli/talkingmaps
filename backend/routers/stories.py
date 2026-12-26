import json
import hashlib
import re
import uuid
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, HTTPException, Query, Request, UploadFile, File
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db, get_system_db
from core.security import (
    get_current_user, get_current_user_optional, require_editor, hash_password, verify_password,
)
from core.story_copy import insert_slide, insert_markers, relink_markers, remap_layer_refs
from fastapi.encoders import jsonable_encoder

router = APIRouter()


async def _check_story_access(db: AsyncSession, system_db: AsyncSession, story_id: int, user: dict, require_role: str = "viewer") -> str | None:
    """Check if user has access to a story. Returns the effective role or None."""
    if user["role"] == "admin":
        return "owner"
    # Check ownership
    owner_check = await db.execute(text("SELECT author_id FROM stories WHERE id = :id"), {"id": story_id})
    owner_row = owner_check.fetchone()
    if not owner_row:
        return None
    if owner_row[0] == user["id"]:
        return "owner"
    # Check collaborator role
    collab = await db.execute(
        text("SELECT role FROM story_collaborators WHERE story_id = :sid AND user_id = :uid"),
        {"sid": story_id, "uid": user["id"]},
    )
    collab_row = collab.fetchone()
    if not collab_row:
        return None
    collab_role = collab_row[0]  # 'editor' or 'viewer'
    if require_role == "editor" and collab_role == "viewer":
        return None  # viewer can't edit
    return collab_role


STORY_STATUSES = ("draft", "published", "archived")
STORY_VISIBILITIES = ("private", "public", "unlisted")

# Keys of story.settings that only the server writes, and that never leave it
_SERVER_ONLY_SETTINGS = ("password_hash",)
# Timestamps the scheduler acts on (see core/scheduler.py)
_SCHEDULE_KEYS = ("publish_at", "unpublish_at")


def _settings_of(story: dict) -> dict:
    settings = story.get("settings") or {}
    if isinstance(settings, str):
        try:
            settings = json.loads(settings)
        except ValueError:
            settings = {}
    return settings if isinstance(settings, dict) else {}


def _present(story, member: bool = False) -> dict:
    """A story row as it may be sent to a client.

    The password hash stays on the server; what a reader learns is that there is
    one. The share token is the key to the story's private link, so only the
    people working on the story get it back.
    """
    out = dict(story)
    settings = dict(_settings_of(out))
    out["password_protected"] = bool(settings.get("password_hash"))
    for key in _SERVER_ONLY_SETTINGS:
        settings.pop(key, None)
    out["settings"] = settings
    if not member:
        out.pop("share_token", None)
    return out


async def _is_member(db: AsyncSession, story: dict, user: dict | None) -> bool:
    """Author, collaborator or administrator: the people who work on a story."""
    if not user:
        return False
    if user["role"] == "admin" or story.get("author_id") == user["id"]:
        return True
    collab = await db.execute(
        text("SELECT 1 FROM story_collaborators WHERE story_id = :sid AND user_id = :uid"),
        {"sid": story["id"], "uid": user["id"]},
    )
    return collab.fetchone() is not None


async def _authorize_read(
    db: AsyncSession, story: dict, user: dict | None,
    share: str | None = None, password: str | None = None,
) -> bool:
    """Let a caller read a story in full, or raise. Returns whether they are a member.

    Members always read. Everyone else needs the story to be published and either
    public/unlisted or opened through its share link, and then its password if it
    has one. "Not allowed" is a 404, so the answer does not confirm the story
    exists; a missing or wrong password is a 403 the viewer turns into a prompt.
    """
    import hmac

    if await _is_member(db, story, user):
        return True
    published = story.get("status") == "published"
    listed = published and story.get("visibility") in ("public", "unlisted")
    token = story.get("share_token") or ""
    shared = published and bool(share) and bool(token) and hmac.compare_digest(str(share), str(token))
    if not (listed or shared):
        raise HTTPException(status_code=404, detail="Storia non trovata")
    pw_hash = _settings_of(story).get("password_hash")
    if pw_hash:
        if not password:
            raise HTTPException(status_code=403, detail="password_required")
        try:
            ok = verify_password(password[:200], pw_hash)
        except ValueError:
            ok = False
        if not ok:
            raise HTTPException(status_code=403, detail="password_wrong")
    return False


def _clean_settings(incoming: dict | None, current: dict | None = None) -> dict:
    """story.settings as a client may set it.

    Server-only keys cannot be written from outside and are carried over from the
    stored value. Schedule timestamps must be real ones: the scheduler would
    otherwise trip over them every minute.
    """
    settings = dict(incoming or {})
    for key in _SERVER_ONLY_SETTINGS:
        settings.pop(key, None)
        if current and current.get(key):
            settings[key] = current[key]
    for key in _SCHEDULE_KEYS:
        value = settings.get(key)
        if value in (None, ""):
            settings.pop(key, None)
            continue
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            raise HTTPException(status_code=400, detail=f"Data non valida per {key}")
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        settings[key] = parsed.astimezone(timezone.utc).isoformat()
    domains = settings.get("embed_domains")
    if domains is not None:
        if not isinstance(domains, list):
            raise HTTPException(status_code=400, detail="embed_domains deve essere un elenco")
        cleaned = []
        for d in domains[:50]:
            d = str(d).strip().lower()
            d = re.sub(r"^[a-z]+://", "", d).split("/")[0]
            if re.fullmatch(r"(\*\.)?[a-z0-9.-]{1,253}(:\d{1,5})?", d):
                cleaned.append(d)
        settings["embed_domains"] = cleaned
    return settings


def _clean_cover(value: str | None) -> str | None:
    """A cover image address: a path on this site or an http(s) URL, nothing else."""
    if value is None:
        return None
    value = value.strip()
    if not value:
        return ""
    if len(value) > 500 or re.search(r"[\s\"'<>()\\]", value):
        raise HTTPException(status_code=400, detail="Indirizzo della copertina non valido")
    if not (value.startswith("/") and not value.startswith("//")) and not re.match(r"^https?://", value, re.I) \
            and not re.match(r"^(img|uploads)/", value):
        raise HTTPException(status_code=400, detail="Indirizzo della copertina non valido")
    return value


def _hash_ip(ip: str | None) -> str | None:
    """Hash IP address for GDPR compliance - store only anonymized fingerprint."""
    if not ip:
        return None
    return hashlib.sha256(ip.encode()).hexdigest()[:16]


def slugify(title: str) -> str:
    slug = re.sub(r"[^\w\s-]", "", title.lower().strip())
    return re.sub(r"[-\s]+", "-", slug)


class StoryCreate(BaseModel):
    title: str
    description: str | None = None
    visibility: str = "private"
    theme: dict = {}
    settings: dict = {}


class StoryUpdate(BaseModel):
    title: str | None = None
    description: str | None = None
    cover_image: str | None = None
    status: str | None = None
    visibility: str | None = None
    theme: dict | None = None
    settings: dict | None = None


@router.get("/")
async def list_stories(
    status: str | None = None,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """List stories. Admins see all, editors see own + shared, viewers see public."""
    if user["role"] == "admin":
        q = """SELECT s.*, COALESCE(v.view_count, 0) as view_count, NULL as collab_role
               FROM stories s
               LEFT JOIN (SELECT story_id, COUNT(*) as view_count FROM story_views GROUP BY story_id) v ON v.story_id = s.id"""
        params = {}
        if status:
            q += " WHERE s.status = :status"
            params["status"] = status
        q += " ORDER BY s.updated_at DESC"
    elif user["role"] == "editor":
        # Own stories + stories shared with this user
        q = """SELECT s.*, COALESCE(v.view_count, 0) as view_count, sc.role as collab_role
               FROM stories s
               LEFT JOIN (SELECT story_id, COUNT(*) as view_count FROM story_views GROUP BY story_id) v ON v.story_id = s.id
               LEFT JOIN story_collaborators sc ON sc.story_id = s.id AND sc.user_id = :uid
               WHERE (s.author_id = :uid OR sc.user_id = :uid)"""
        params = {"uid": user["id"]}
        if status:
            # The OR group must stay parenthesised: AND binds tighter, so without the
            # brackets the status filter silently stops applying to the caller's own stories
            q += " AND s.status = :status"
            params["status"] = status
        q += " ORDER BY s.updated_at DESC"
    else:
        q = """SELECT s.*, COALESCE(v.view_count, 0) as view_count, sc.role as collab_role
               FROM stories s
               LEFT JOIN (SELECT story_id, COUNT(*) as view_count FROM story_views GROUP BY story_id) v ON v.story_id = s.id
               LEFT JOIN story_collaborators sc ON sc.story_id = s.id AND sc.user_id = :uid
               WHERE (s.status = 'published' AND s.visibility = 'public') OR sc.user_id = :uid
               ORDER BY s.updated_at DESC"""
        params = {"uid": user["id"]}
    result = await db.execute(text(q), params)
    # Everything listed here is the caller's own, shared with them, or (for a
    # read-only account) public; only the first two get the share token back.
    rows = [dict(r) for r in result.mappings().all()]
    return [
        _present(r, member=user["role"] == "admin" or r.get("author_id") == user["id"] or bool(r.get("collab_role")))
        for r in rows
    ]


@router.get("/public")
async def list_public_stories(db: AsyncSession = Depends(get_db)):
    """Public endpoint: no auth needed."""
    result = await db.execute(text(
        """SELECT s.id, s.slug, s.title, s.description, s.cover_image, s.theme,
                  s.author_id, s.created_at, s.updated_at,
                  (COALESCE(s.settings->>'password_hash', '') <> '') AS password_protected
           FROM stories s
           WHERE s.status = 'published' AND s.visibility = 'public'
           ORDER BY s.updated_at DESC"""
    ))
    return [dict(r) for r in result.mappings().all()]


def _import_cover(value) -> str | None:
    """The cover of an imported story, dropped rather than refused if it is not an address."""
    try:
        return _clean_cover(value if isinstance(value, str) else None) or None
    except HTTPException:
        return None


@router.post("/import")
async def import_story(user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db), file: UploadFile = File(...)):
    """Import a story from a TalkingMaps JSON export."""
    import json as json_module
    content = await file.read()
    try:
        data = json_module.loads(content)
    except Exception:
        raise HTTPException(400, "JSON non valido")

    if "talkingmaps_version" not in data:
        raise HTTPException(400, "Non è un export TalkingMaps valido")

    story_data = data.get("story") or {}
    if not isinstance(story_data, dict) or not isinstance(data.get("slides", []), list):
        raise HTTPException(400, "Non è un export TalkingMaps valido")
    # "or", not a .get() default: an export can carry an explicit null title, and
    # the column does not accept one
    title = str(story_data.get("title") or "Storia importata")[:500]
    slug = slugify(title)[:50] + "-" + uuid.uuid4().hex[:6]
    result = await db.execute(text(
        "INSERT INTO stories (slug, title, description, cover_image, author_id, status, visibility, theme, settings) "
        "VALUES (:slug, :title, :desc, :cover, :uid, 'draft', 'private', CAST(:theme AS jsonb), CAST(:settings AS jsonb)) RETURNING id"
    ), {
        "slug": slug, "title": title,
        "desc": str(story_data.get("description") or ""), "cover": _import_cover(story_data.get("cover_image")),
        "uid": user["id"],
        "theme": json_module.dumps(story_data.get("theme") if isinstance(story_data.get("theme"), dict) else {}),
        "settings": json_module.dumps(_clean_settings(story_data.get("settings") if isinstance(story_data.get("settings"), dict) else {})),
    })
    story_id = result.fetchone()[0]

    # Layers first: the slides refer to them by id, and the ids are new here.
    # They used to be skipped altogether, so an imported story had no layers.
    layer_ids: dict[str, int] = {}
    for position, layer in enumerate(data.get("layers") or []):
        if not isinstance(layer, dict) or not layer.get("layer_type"):
            continue
        created = await db.execute(text(
            """INSERT INTO layers (name, description, layer_type, source_config, style_config, owner_id, public)
               VALUES (:name, :desc, :lt, CAST(:src AS jsonb), CAST(:style AS jsonb), :owner, FALSE)
               RETURNING id"""
        ), {
            "name": str(layer.get("name") or "Layer importato")[:255],
            "desc": layer.get("description") or "",
            "lt": layer["layer_type"],
            "src": json_module.dumps(layer.get("source_config") or {}),
            "style": json_module.dumps(layer.get("style_config") or {}),
            "owner": user["id"],
        })
        new_layer_id = created.fetchone()[0]
        if layer.get("layer_id") is not None:
            layer_ids[str(layer["layer_id"])] = new_layer_id
        await db.execute(text(
            """INSERT INTO story_layers (story_id, layer_id, position, visible, opacity, custom_style)
               VALUES (:sid, :lid, :pos, :vis, :opa, CAST(:cs AS jsonb))"""
        ), {
            "sid": story_id, "lid": new_layer_id,
            "pos": layer.get("position", position),
            "vis": layer.get("visible") is not False,
            "opa": layer.get("opacity") if layer.get("opacity") is not None else 1.0,
            "cs": json_module.dumps(layer.get("custom_style") or {}),
        })

    marker_ids: dict = {}
    for idx, slide_data in enumerate(data.get("slides") or []):
        if not isinstance(slide_data, dict):
            continue
        slide_data = dict(slide_data)
        slide_data["layer_visibility"] = remap_layer_refs(slide_data.get("layer_visibility") or {}, layer_ids)
        slide_data["map_config"] = remap_layer_refs(slide_data.get("map_config") or {}, layer_ids)
        # A basemap id belongs to the installation the export came from
        slide_data["basemap_id"] = None
        slide_id = await insert_slide(db, story_id, slide_data, position=idx)
        marker_ids.update(await insert_markers(db, slide_id, slide_data.get("markers") or []))
    await relink_markers(db, story_id, marker_ids)

    await db.commit()
    return {"id": story_id, "detail": "Storia importata con successo"}


@router.get("/shared/{token}")
async def get_shared_story(token: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Access story via share token (no auth)."""
    result = await db.execute(text(
        """SELECT s.* FROM stories s
           WHERE s.share_token = :token AND s.status = 'published'"""
    ), {"token": token})
    story = result.mappings().fetchone()
    if not story:
        raise HTTPException(status_code=404, detail="Storia non trovata")
    # Record view
    try:
        await db.execute(text(
            "INSERT INTO story_views (story_id, viewer_ip, user_agent, referrer) VALUES (:sid, :ip, :ua, :ref)"
        ), {"sid": story["id"], "ip": _hash_ip(request.client.host if request.client else None),
            "ua": request.headers.get("user-agent", "")[:500], "ref": request.headers.get("referer", "")[:500]})
        await db.commit()
    except Exception:
        # A failed insert leaves the session dirty; without a rollback every later
        # statement in this request fails too.
        await db.rollback()
    shown = _present(story)
    if shown["password_protected"]:
        # Enough to ask for the password, and nothing more until it is given
        return {"id": shown["id"], "title": shown["title"], "password_protected": True}
    return shown


@router.get("/{story_id}/embed")
async def get_story_embed(story_id: int, request: Request, db: AsyncSession = Depends(get_db), system_db: AsyncSession = Depends(get_system_db)):
    """Get full story data for embed mode (no auth, only public/shared stories)."""
    story_r = await db.execute(text(
        "SELECT s.* FROM stories s WHERE s.id = :id AND s.status = 'published' AND s.visibility IN ('public', 'unlisted')"
    ), {"id": story_id})
    story = story_r.mappings().fetchone()
    if not story:
        raise HTTPException(status_code=404, detail="Storia non trovata o non pubblica")
    # An embed is an anonymous read: the password applies to it like to any other
    await _authorize_read(db, dict(story), None, password=request.headers.get("x-story-password"))

    # Record view
    try:
        await db.execute(text(
            "INSERT INTO story_views (story_id, viewer_ip, user_agent, referrer) VALUES (:sid, :ip, :ua, :ref)"
        ), {"sid": story_id, "ip": _hash_ip(request.client.host if request.client else None),
            "ua": request.headers.get("user-agent", "")[:500], "ref": request.headers.get("referer", "")[:500]})
        await db.commit()
    except Exception:
        # A failed insert leaves the session dirty; without a rollback every later
        # statement in this request fails too.
        await db.rollback()

    # Slides
    slides_r = await db.execute(text(
        "SELECT * FROM slides WHERE story_id = :sid ORDER BY position"
    ), {"sid": story_id})
    slides = [dict(s) for s in slides_r.mappings().all()]

    # Markers
    slide_ids = [s["id"] for s in slides]
    markers = []
    if slide_ids:
        markers_r = await db.execute(text(
            "SELECT id, slide_id, ST_X(geom) as lng, ST_Y(geom) as lat, title, popup_content, icon, color FROM markers WHERE slide_id = ANY(:ids)"
        ), {"ids": slide_ids})
        markers = [dict(m) for m in markers_r.mappings().all()]

    # Story layers
    layers_r = await db.execute(text(
        """SELECT sl.*, l.name as layer_name, l.layer_type, l.source_config, l.style_config, l.legend_config
           FROM story_layers sl JOIN layers l ON sl.layer_id = l.id
           WHERE sl.story_id = :sid ORDER BY sl.position"""
    ), {"sid": story_id})
    layers = [dict(l) for l in layers_r.mappings().all()]

    # Basemaps
    basemaps_r = await system_db.execute(text("SELECT * FROM basemaps WHERE active = TRUE ORDER BY position"))
    basemaps = [dict(b) for b in basemaps_r.mappings().all()]

    # Cesium Ion token (system DB)
    cesium_token = ""
    try:
        token_r = await system_db.execute(text("SELECT value FROM system_settings WHERE key = 'cesium_ion_token'"))
        token_row = token_r.fetchone()
        if token_row and token_row[0]:
            cesium_token = token_row[0]
    except Exception:
        await system_db.rollback()

    story_dict = _present(story)
    if cesium_token:
        story_dict["settings"]["cesium_ion_token"] = cesium_token

    return {
        "story": story_dict,
        "slides": slides,
        "markers": markers,
        "layers": layers,
        "basemaps": basemaps,
    }


@router.get("/{story_id}")
async def get_story(
    story_id: int,
    request: Request,
    share: str | None = None,
    db: AsyncSession = Depends(get_db),
    user: dict | None = Depends(get_current_user_optional),
):
    result = await db.execute(text(
        "SELECT s.* FROM stories s WHERE s.id = :id"
    ), {"id": story_id})
    story = result.mappings().fetchone()
    if not story:
        raise HTTPException(status_code=404, detail="Storia non trovata")
    story = dict(story)
    is_member = await _authorize_read(db, story, user, share, request.headers.get("x-story-password"))
    return _present(story, member=is_member)


@router.post("/")
async def create_story(req: StoryCreate, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    if (req.visibility or "private") not in STORY_VISIBILITIES:
        raise HTTPException(status_code=400, detail="Visibilità non valida")
    req.settings = _clean_settings(req.settings)
    slug = (slugify(req.title) or "untitled")[:200]
    # Ensure unique slug
    existing = await db.execute(text("SELECT id FROM stories WHERE slug = :s"), {"s": slug})
    if existing.fetchone():
        slug = f"{slug}-{uuid.uuid4().hex[:6]}"

    try:
        result = await db.execute(text(
            """INSERT INTO stories (title, slug, description, visibility, theme, settings, author_id)
               VALUES (:title, :slug, :desc, :vis, CAST(:theme AS jsonb), CAST(:settings AS jsonb), :author)
               RETURNING id, slug, share_token"""
        ), {
            "title": req.title, "slug": slug, "desc": req.description,
            "vis": req.visibility or "private",
            "theme": json.dumps(req.theme) if req.theme else "{}",
            "settings": json.dumps(req.settings) if req.settings else "{}",
            "author": user["id"],
        })
        row = result.mappings().fetchone()
        await db.commit()
    except Exception as e:
        await db.rollback()
        # The database's own words stay in the log; they named tables and columns
        print(f"[STORIES] create failed: {e}")
        raise HTTPException(status_code=500, detail="Errore nella creazione della storia")

    return {"id": row["id"], "slug": row["slug"], "share_token": row["share_token"]}


@router.put("/{story_id}")
async def update_story(story_id: int, req: StoryUpdate, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    # Ownership or collaborator-editor check
    access = await _check_story_access(db, None, story_id, user, require_role="editor")
    if not access:
        raise HTTPException(status_code=403, detail="Non autorizzato a modificare questa storia")
    import json
    sets = []
    params = {"id": story_id}
    if req.title is not None:
        sets.append("title = :title")
        params["title"] = req.title
    if req.description is not None:
        sets.append("description = :desc")
        params["desc"] = req.description
    if req.cover_image is not None:
        sets.append("cover_image = :cover")
        params["cover"] = _clean_cover(req.cover_image)
    if req.status is not None:
        # Any string used to be stored, and a story with a made-up status
        # disappears from every list that filters on the real ones
        if req.status not in STORY_STATUSES:
            raise HTTPException(status_code=400, detail="Stato non valido")
        sets.append("status = :status")
        params["status"] = req.status
    if req.visibility is not None:
        if req.visibility not in STORY_VISIBILITIES:
            raise HTTPException(status_code=400, detail="Visibilità non valida")
        sets.append("visibility = :vis")
        params["vis"] = req.visibility
    if req.theme is not None:
        sets.append("theme = CAST(:theme AS jsonb)")
        params["theme"] = json.dumps(req.theme)
    if req.settings is not None:
        current = await db.execute(text("SELECT settings FROM stories WHERE id = :id"), {"id": story_id})
        current_row = current.fetchone()
        current_settings = _settings_of({"settings": current_row[0]}) if current_row else {}
        sets.append("settings = CAST(:settings AS jsonb)")
        params["settings"] = json.dumps(_clean_settings(req.settings, current_settings))
    if not sets:
        raise HTTPException(status_code=400, detail="Nessun campo da aggiornare")
    sets.append("updated_at = NOW()")
    q = f"UPDATE stories SET {', '.join(sets)} WHERE id = :id RETURNING id"
    result = await db.execute(text(q), params)
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Storia non trovata")
    await db.commit()
    return {"detail": "Storia aggiornata"}


@router.delete("/{story_id}")
async def delete_story(story_id: int, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    # Ownership check
    if user["role"] != "admin":
        result = await db.execute(text("DELETE FROM stories WHERE id = :id AND author_id = :uid RETURNING id"), {"id": story_id, "uid": user["id"]})
    else:
        result = await db.execute(text("DELETE FROM stories WHERE id = :id RETURNING id"), {"id": story_id})
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Storia non trovata o non autorizzato")
    await db.commit()
    return {"detail": "Storia eliminata"}


@router.post("/{story_id}/duplicate")
async def duplicate_story(story_id: int, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    import json
    # Duplicating copies the whole story into the caller's account, so it needs read
    # rights on the source — otherwise any editor could clone private work by id
    if not await _check_story_access(db, None, story_id, user, require_role="viewer"):
        raise HTTPException(status_code=404, detail="Storia non trovata")
    # Get original story
    result = await db.execute(text("SELECT * FROM stories WHERE id = :id"), {"id": story_id})
    original = result.mappings().fetchone()
    if not original:
        raise HTTPException(status_code=404, detail="Storia non trovata")

    new_slug = f"{original['slug']}-copy-{uuid.uuid4().hex[:6]}"
    new_story = await db.execute(text(
        """INSERT INTO stories (title, slug, description, cover_image, author_id, status, visibility, theme, settings)
           VALUES (:title, :slug, :desc, :cover, :author, 'draft', 'private', CAST(:theme AS jsonb), CAST(:settings AS jsonb))
           RETURNING id"""
    ), {
        "title": f"{original['title']} (copia)",
        "slug": new_slug,
        "desc": original["description"],
        "cover": original["cover_image"],
        "author": user["id"],
        "theme": json.dumps(original["theme"] or {}),
        "settings": json.dumps({
            k: v for k, v in _settings_of(dict(original)).items()
            if k not in _SERVER_ONLY_SETTINGS and k not in _SCHEDULE_KEYS
        }),
    })
    new_id = new_story.fetchone()[0]

    # Duplicate slides, with their markers
    slides = await db.execute(text("SELECT * FROM slides WHERE story_id = :sid ORDER BY position"), {"sid": story_id})
    marker_ids: dict = {}
    for slide in slides.mappings().all():
        new_slide_id = await insert_slide(db, new_id, dict(slide))
        markers = await db.execute(text(
            "SELECT id, title, popup_content, icon, color, ST_X(geom) AS lng, ST_Y(geom) AS lat FROM markers WHERE slide_id = :sid ORDER BY id"
        ), {"sid": slide["id"]})
        marker_ids.update(await insert_markers(db, new_slide_id, [dict(m) for m in markers.mappings().all()]))
    await relink_markers(db, new_id, marker_ids)

    # Duplicate story_layers
    layers = await db.execute(text("SELECT * FROM story_layers WHERE story_id = :sid"), {"sid": story_id})
    for layer in layers.mappings().all():
        await db.execute(text(
            """INSERT INTO story_layers (story_id, layer_id, position, visible, opacity, custom_style)
               VALUES (:sid, :lid, :pos, :vis, :opa, CAST(:cs AS jsonb))"""
        ), {
            "sid": new_id, "lid": layer["layer_id"], "pos": layer["position"],
            "vis": layer["visible"], "opa": layer["opacity"],
            "cs": json.dumps(layer["custom_style"] or {}),
        })

    await db.commit()
    return {"id": new_id, "slug": new_slug}


@router.get("/{story_id}/full")
async def get_story_full(
    story_id: int,
    request: Request,
    share: str | None = None,
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
    user: dict | None = Depends(get_current_user_optional),
):
    """Get complete story with slides, layers, markers - for the viewer.

    ?share=<token> opens a published story through its private link, which is
    what makes that link work for a story that is not public. A story with a
    password also wants it in the X-Story-Password header.
    """
    # Story (data DB)
    story_r = await db.execute(text(
        "SELECT s.* FROM stories s WHERE s.id = :id"
    ), {"id": story_id})
    story = story_r.mappings().fetchone()
    if not story:
        raise HTTPException(status_code=404, detail="Storia non trovata")
    is_member = await _authorize_read(db, dict(story), user, share, request.headers.get("x-story-password"))

    # Record view
    try:
        await db.execute(text(
            "INSERT INTO story_views (story_id, viewer_ip, user_agent, referrer) VALUES (:sid, :ip, :ua, :ref)"
        ), {"sid": story_id, "ip": _hash_ip(request.client.host if request.client else None),
            "ua": request.headers.get("user-agent", "")[:500], "ref": request.headers.get("referer", "")[:500]})
        await db.commit()
    except Exception:
        # A failed insert leaves the session dirty; without a rollback every later
        # statement in this request fails too and the whole read turns into a 500.
        await db.rollback()

    # Slides
    slides_r = await db.execute(text(
        "SELECT * FROM slides WHERE story_id = :sid ORDER BY position"
    ), {"sid": story_id})
    slides = [dict(s) for s in slides_r.mappings().all()]

    # Markers for each slide
    slide_ids = [s["id"] for s in slides]
    markers = []
    if slide_ids:
        markers_r = await db.execute(text(
            "SELECT id, slide_id, ST_X(geom) as lng, ST_Y(geom) as lat, title, popup_content, icon, color FROM markers WHERE slide_id = ANY(:ids)"
        ), {"ids": slide_ids})
        markers = [dict(m) for m in markers_r.mappings().all()]

    # Story layers
    layers_r = await db.execute(text(
        """SELECT sl.*, l.name as layer_name, l.layer_type, l.source_config, l.style_config, l.legend_config
           FROM story_layers sl JOIN layers l ON sl.layer_id = l.id
           WHERE sl.story_id = :sid ORDER BY sl.position"""
    ), {"sid": story_id})
    layers = [dict(l) for l in layers_r.mappings().all()]

    # Basemaps (system DB)
    basemaps_r = await system_db.execute(text("SELECT * FROM basemaps WHERE active = TRUE ORDER BY position"))
    basemaps = [dict(b) for b in basemaps_r.mappings().all()]

    # Cesium Ion token (system DB)
    cesium_token = ""
    try:
        token_r = await system_db.execute(text("SELECT value FROM system_settings WHERE key = 'cesium_ion_token'"))
        token_row = token_r.fetchone()
        if token_row and token_row[0]:
            cesium_token = token_row[0]
    except Exception:
        await system_db.rollback()

    story_dict = _present(story, member=is_member)
    # Inject cesium token into story settings so the frontend can use it
    if cesium_token:
        story_dict["settings"]["cesium_ion_token"] = cesium_token

    return {
        "story": story_dict,
        "slides": slides,
        "markers": markers,
        "layers": layers,
        "basemaps": basemaps,
    }


@router.get("/{story_id}/analytics")
async def get_story_analytics(story_id: int, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    """Get view analytics for a story."""
    # Any signed-in account could read the figures of any story by its number
    if not await _check_story_access(db, None, story_id, user, require_role="viewer"):
        raise HTTPException(status_code=404, detail="Storia non trovata")
    # Total views
    total = await db.execute(text("SELECT COUNT(*) FROM story_views WHERE story_id = :sid"), {"sid": story_id})
    total_count = total.scalar()
    # Views last 7 days
    week = await db.execute(text("SELECT COUNT(*) FROM story_views WHERE story_id = :sid AND viewed_at > NOW() - INTERVAL '7 days'"), {"sid": story_id})
    week_count = week.scalar()
    # Views last 30 days
    month = await db.execute(text("SELECT COUNT(*) FROM story_views WHERE story_id = :sid AND viewed_at > NOW() - INTERVAL '30 days'"), {"sid": story_id})
    month_count = month.scalar()
    # Daily views last 30 days for chart
    daily = await db.execute(text("""
        SELECT DATE(viewed_at) as day, COUNT(*) as views
        FROM story_views WHERE story_id = :sid AND viewed_at > NOW() - INTERVAL '30 days'
        GROUP BY DATE(viewed_at) ORDER BY day
    """), {"sid": story_id})
    daily_data = [{"day": str(r[0]), "views": r[1]} for r in daily.fetchall()]
    return {"total": total_count, "week": week_count, "month": month_count, "daily": daily_data}


@router.get("/{story_id}/export")
async def export_story(story_id: int, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    """Export story with all slides, markers and layer configs as JSON."""
    # Anyone who can open the story in the editor can export it: its author, an
    # admin, a collaborator. Checking author_id alone turned the last two away.
    if not await _check_story_access(db, None, story_id, user, require_role="viewer"):
        raise HTTPException(404, "Storia non trovata")
    story_result = await db.execute(text("SELECT * FROM stories WHERE id = :id"), {"id": story_id})
    story = story_result.mappings().first()
    if not story:
        raise HTTPException(404, "Storia non trovata")

    slides_result = await db.execute(text("SELECT * FROM slides WHERE story_id = :sid ORDER BY position"), {"sid": story_id})
    slides = [dict(s) for s in slides_result.mappings().all()]

    for slide in slides:
        markers_result = await db.execute(text(
            "SELECT id, title, popup_content, icon, color, ST_X(geom) as lng, ST_Y(geom) as lat FROM markers WHERE slide_id = :sid ORDER BY id"
        ), {"sid": slide["id"]})
        slide["markers"] = [dict(m) for m in markers_result.mappings().all()]
        # Remove DB internal fields
        for key in ["id", "story_id", "created_at", "updated_at"]:
            slide.pop(key, None)

    layers_result = await db.execute(text(
        "SELECT l.id AS layer_id, l.name, l.description, l.layer_type, l.source_config, l.style_config, "
        "sl.position, sl.visible, sl.opacity, sl.custom_style "
        "FROM story_layers sl JOIN layers l ON l.id = sl.layer_id WHERE sl.story_id = :sid ORDER BY sl.position"
    ), {"sid": story_id})
    layers = [dict(l) for l in layers_result.mappings().all()]

    export = {
        "talkingmaps_version": "2.0",
        "exported_at": datetime.utcnow().isoformat(),
        "story": {
            "title": story["title"],
            "description": story["description"],
            "cover_image": story["cover_image"],
            "theme": story["theme"],
            "settings": _present(story)["settings"],
            "status": story["status"],
            "visibility": story["visibility"],
        },
        "slides": slides,
        "layers": layers,
    }

    # Through the encoder: the slides carry NUMERIC columns, which arrive as Decimal,
    # and JSONResponse cannot serialise those. Every story with a slide failed here.
    return JSONResponse(content=jsonable_encoder(export), headers={
        "Content-Disposition": f'attachment; filename="talkingmaps-{story["slug"] or story_id}.json"'
    })


# ── Password protection ─────────────────────

@router.put("/{story_id}/password")
async def set_story_password(story_id: int, body: dict, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    """Protect a story with a password, or remove the protection.

    Body: {"password": "..."} to set one, {"password": null} (or "") to remove it.
    Only the owner or an administrator. The password is stored hashed, inside the
    story's settings under a key no client can read or write.
    """
    access = await _check_story_access(db, None, story_id, user, require_role="editor")
    if access != "owner":
        raise HTTPException(status_code=403, detail="Solo il proprietario può impostare la password")
    password = body.get("password")
    if password in (None, ""):
        await db.execute(
            text("UPDATE stories SET settings = COALESCE(settings, '{}'::jsonb) - 'password_hash', updated_at = NOW() WHERE id = :id"),
            {"id": story_id},
        )
        await db.commit()
        return {"detail": "Password rimossa", "password_protected": False}
    if not isinstance(password, str) or len(password) < 4 or len(password.encode()) > 72:
        raise HTTPException(status_code=400, detail="La password deve avere da 4 a 72 caratteri")
    await db.execute(
        text("""UPDATE stories
                SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{password_hash}', to_jsonb(CAST(:h AS text))),
                    updated_at = NOW()
                WHERE id = :id"""),
        {"id": story_id, "h": hash_password(password)},
    )
    await db.commit()
    return {"detail": "Password impostata", "password_protected": True}


# ── Social preview ─────────────────────

@router.get("/{story_id}/preview", response_class=HTMLResponse)
async def story_preview(story_id: int, request: Request, db: AsyncSession = Depends(get_db)):
    """A tiny page with the story's title, description and cover as meta tags.

    The application is a single page that draws itself with JavaScript, so a link
    to a story showed every social network and chat app the same generic card.
    They do not run scripts: they read this page (nginx serves it at /s/<id>),
    while a person who follows the link is sent on to the story.
    """
    from html import escape

    result = await db.execute(text(
        "SELECT id, title, description, cover_image, settings FROM stories "
        "WHERE id = :id AND status = 'published' AND visibility IN ('public', 'unlisted')"
    ), {"id": story_id})
    story = result.mappings().fetchone()
    if not story:
        raise HTTPException(status_code=404, detail="Storia non trovata")

    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "https").split(",")[0].strip()
    host = (request.headers.get("host") or request.url.netloc).strip()
    if proto not in ("http", "https") or not re.fullmatch(r"[A-Za-z0-9.\-:\[\]]{1,255}", host):
        raise HTTPException(status_code=400, detail="Richiesta non valida")
    base = f"{proto}://{host}"

    protected = bool(_settings_of(dict(story)).get("password_hash"))
    title = story["title"] or "TalkingMaps"
    # A protected story shows its name and keeps the rest for those with the password
    description = "" if protected else re.sub(r"\s+", " ", story["description"] or "").strip()[:300]
    cover = "" if protected else (story["cover_image"] or "")
    if cover and not re.match(r"^https?://", cover, re.I):
        cover = base + "/" + cover.lstrip("/")
    target = f"{base}/#/view/{story['id']}"
    # As a JavaScript string that cannot close the script element it sits in
    target_js = json.dumps(target).replace("<", "\\u003c")

    tags = [
        f'<title>{escape(title)}</title>',
        f'<link rel="canonical" href="{escape(base + "/s/" + str(story["id"]), quote=True)}">',
        f'<meta property="og:type" content="article">',
        f'<meta property="og:site_name" content="TalkingMaps">',
        f'<meta property="og:title" content="{escape(title, quote=True)}">',
        f'<meta property="og:url" content="{escape(base + "/s/" + str(story["id"]), quote=True)}">',
        f'<meta name="twitter:card" content="{"summary_large_image" if cover else "summary"}">',
        f'<meta name="twitter:title" content="{escape(title, quote=True)}">',
    ]
    if description:
        tags.append(f'<meta name="description" content="{escape(description, quote=True)}">')
        tags.append(f'<meta property="og:description" content="{escape(description, quote=True)}">')
        tags.append(f'<meta name="twitter:description" content="{escape(description, quote=True)}">')
    if cover:
        tags.append(f'<meta property="og:image" content="{escape(cover, quote=True)}">')
        tags.append(f'<meta name="twitter:image" content="{escape(cover, quote=True)}">')

    html = (
        '<!DOCTYPE html><html lang="it"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + "".join(tags)
        + f'<meta http-equiv="refresh" content="0; url={escape(target, quote=True)}">'
        + '</head><body>'
        + f'<p><a href="{escape(target, quote=True)}">{escape(title)}</a></p>'
        + f'<script>location.replace({target_js});</script>'
        + '</body></html>'
    )
    return HTMLResponse(html, headers={"Cache-Control": "public, max-age=300"})


# ── Story Versioning ─────────────────────

@router.post("/{story_id}/versions")
async def create_version(story_id: int, body: dict, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    """Save a snapshot of the current story state."""
    # Get current version number
    last = await db.execute(text("SELECT MAX(version_number) FROM story_versions WHERE story_id = :sid"), {"sid": story_id})
    next_version = (last.scalar() or 0) + 1

    # Whoever may edit the story may snapshot it — the same rule restore uses
    if not await _check_story_access(db, None, story_id, user, require_role="editor"):
        raise HTTPException(404, "Storia non trovata")

    slides = await db.execute(text("SELECT * FROM slides WHERE story_id = :sid ORDER BY position"), {"sid": story_id})
    slides_data = [dict(s) for s in slides.mappings().all()]

    for s in slides_data:
        markers = await db.execute(text(
            "SELECT id, title, popup_content, icon, color, ST_X(geom) as lng, ST_Y(geom) as lat FROM markers WHERE slide_id = :sid ORDER BY id"
        ), {"sid": s["id"]})
        s["markers"] = [dict(m) for m in markers.mappings().all()]

    snapshot = {"slides": slides_data}

    await db.execute(text(
        "INSERT INTO story_versions (story_id, version_number, snapshot, created_by, message) VALUES (:sid, :ver, CAST(:snap AS jsonb), :uid, :msg)"
    ), {"sid": story_id, "ver": next_version, "snap": json.dumps(snapshot, default=str), "uid": user["id"], "msg": body.get("message", f"Versione {next_version}")})
    await db.commit()
    return {"version": next_version, "detail": "Versione salvata"}


@router.get("/{story_id}/versions")
async def list_versions(story_id: int, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    if not await _check_story_access(db, None, story_id, user, require_role="viewer"):
        raise HTTPException(status_code=404, detail="Storia non trovata")
    result = await db.execute(text(
        "SELECT id, version_number, message, created_by, created_at FROM story_versions WHERE story_id = :sid ORDER BY version_number DESC"
    ), {"sid": story_id})
    return [dict(r) for r in result.mappings().all()]


@router.post("/{story_id}/versions/{version_id}/restore")
async def restore_version(story_id: int, version_id: int, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    """Restore a story to a specific version."""
    # This wipes every slide in the story, so it needs edit rights on that story,
    # not merely the editor role
    if not await _check_story_access(db, None, story_id, user, require_role="editor"):
        raise HTTPException(status_code=403, detail="Non autorizzato a modificare questa storia")
    version = await db.execute(text("SELECT snapshot FROM story_versions WHERE id = :vid AND story_id = :sid"), {"vid": version_id, "sid": story_id})
    row = version.fetchone()
    if not row:
        raise HTTPException(404, "Versione non trovata")

    snapshot = row[0] if isinstance(row[0], dict) else json.loads(row[0])

    # Delete current slides (cascade deletes markers too)
    await db.execute(text("DELETE FROM slides WHERE story_id = :sid"), {"sid": story_id})

    # Recreate slides from snapshot
    marker_ids: dict = {}
    for s in snapshot.get("slides", []):
        slide_id = await insert_slide(db, story_id, s)
        marker_ids.update(await insert_markers(db, slide_id, s.get("markers") or []))
    await relink_markers(db, story_id, marker_ids)

    await db.execute(text("UPDATE stories SET updated_at = NOW() WHERE id = :sid"), {"sid": story_id})
    await db.commit()
    return {"detail": "Versione ripristinata"}


# ── Custom Templates ─────────────────────

@router.post("/{story_id}/save-as-template")
async def save_as_template(story_id: int, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    """Save current story as a reusable template."""
    # It answered "saved" to anyone, and changed nothing unless they were the author
    if not await _check_story_access(db, None, story_id, user, require_role="editor"):
        raise HTTPException(404, "Storia non trovata")
    await db.execute(text("UPDATE stories SET settings = jsonb_set(COALESCE(settings, '{}'), '{is_template}', 'true') WHERE id = :id"), {"id": story_id})
    await db.commit()
    return {"detail": "Salvata come template"}


@router.get("/templates/list")
async def list_templates(user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    """List stories marked as templates."""
    result = await db.execute(text(
        "SELECT id, title, description, slug FROM stories WHERE settings->>'is_template' = 'true' AND (author_id = :uid OR (visibility = 'public' AND status = 'published')) ORDER BY title"
    ), {"uid": user["id"]})
    return [dict(r) for r in result.mappings().all()]


@router.get("/templates/system")
async def list_system_templates(db: AsyncSession = Depends(get_db)):
    """List pre-built system templates (no auth required)."""
    result = await db.execute(text(
        "SELECT * FROM story_templates WHERE is_system = TRUE ORDER BY position"
    ))
    return [dict(r) for r in result.mappings().all()]


# ── Story Collaborators (per-story sharing) ──────

class CollaboratorAdd(BaseModel):
    user_id: int
    role: str = "viewer"  # 'editor' or 'viewer'


@router.get("/{story_id}/collaborators")
async def list_collaborators(
    story_id: int,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    """List collaborators for a story. Only owner/admin or existing collaborators can see."""
    access = await _check_story_access(db, system_db, story_id, user)
    if not access:
        raise HTTPException(status_code=403, detail="Non autorizzato")
    # Get collaborators with user info from system DB
    collabs = await db.execute(text(
        "SELECT id, story_id, user_id, role, created_at FROM story_collaborators WHERE story_id = :sid ORDER BY created_at"
    ), {"sid": story_id})
    collab_list = [dict(c) for c in collabs.mappings().all()]
    # Enrich with user info
    if collab_list:
        user_ids = [c["user_id"] for c in collab_list]
        users_r = await system_db.execute(text(
            "SELECT id, username, display_name, email, avatar FROM users WHERE id = ANY(:ids)"
        ), {"ids": user_ids})
        users_map = {u["id"]: dict(u) for u in users_r.mappings().all()}
        for c in collab_list:
            u = users_map.get(c["user_id"], {})
            c["username"] = u.get("username", "?")
            c["display_name"] = u.get("display_name", "")
            c["email"] = u.get("email", "")
            c["avatar"] = u.get("avatar", "")
    return collab_list


@router.post("/{story_id}/collaborators")
async def add_collaborator(
    story_id: int,
    req: CollaboratorAdd,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    """Add a collaborator to a story. Only owner/admin can add."""
    access = await _check_story_access(db, system_db, story_id, user, require_role="editor")
    if access not in ("owner",):
        raise HTTPException(status_code=403, detail="Solo il proprietario può gestire i collaboratori")
    if req.role not in ("editor", "viewer"):
        raise HTTPException(status_code=400, detail="Ruolo non valido (editor o viewer)")
    # Verify user exists
    target = await system_db.execute(text("SELECT id, username, role FROM users WHERE id = :id AND active = TRUE"), {"id": req.user_id})
    target_row = target.fetchone()
    if not target_row:
        raise HTTPException(status_code=404, detail="Utente non trovato")
    # Every write endpoint also asks for the account-level editor role, so a
    # reader-only account made "editor" of a story was shown as one and then
    # refused on its first save. Say so here instead.
    if req.role == "editor" and target_row[2] not in ("admin", "editor"):
        raise HTTPException(
            status_code=400,
            detail="Questo utente ha un account di sola lettura: può essere aggiunto come lettore, oppure un amministratore deve prima renderlo editor",
        )
    # Check not adding self
    owner_r = await db.execute(text("SELECT author_id FROM stories WHERE id = :id"), {"id": story_id})
    owner = owner_r.fetchone()
    if owner and owner[0] == req.user_id:
        raise HTTPException(status_code=400, detail="Non puoi aggiungere il proprietario come collaboratore")
    try:
        await db.execute(text(
            "INSERT INTO story_collaborators (story_id, user_id, role, created_by) VALUES (:sid, :uid, :role, :by)"
        ), {"sid": story_id, "uid": req.user_id, "role": req.role, "by": user["id"]})
        await db.commit()
    except Exception:
        await db.rollback()
        raise HTTPException(status_code=409, detail="Utente già collaboratore")
    return {"detail": "Collaboratore aggiunto", "user_id": req.user_id, "role": req.role}


@router.put("/{story_id}/collaborators/{collab_user_id}")
async def update_collaborator(
    story_id: int,
    collab_user_id: int,
    body: dict,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    """Update a collaborator's role. Only owner/admin can update."""
    access = await _check_story_access(db, system_db, story_id, user, require_role="editor")
    if access not in ("owner",):
        raise HTTPException(status_code=403, detail="Solo il proprietario può gestire i collaboratori")
    new_role = body.get("role", "viewer")
    if new_role not in ("editor", "viewer"):
        raise HTTPException(status_code=400, detail="Ruolo non valido")
    result = await db.execute(text(
        "UPDATE story_collaborators SET role = :role WHERE story_id = :sid AND user_id = :uid RETURNING id"
    ), {"role": new_role, "sid": story_id, "uid": collab_user_id})
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Collaboratore non trovato")
    await db.commit()
    return {"detail": "Ruolo aggiornato", "role": new_role}


@router.delete("/{story_id}/collaborators/{collab_user_id}")
async def remove_collaborator(
    story_id: int,
    collab_user_id: int,
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    """Remove a collaborator. Owner/admin can remove anyone; collaborators can remove themselves."""
    access = await _check_story_access(db, system_db, story_id, user, require_role="editor")
    is_owner = access == "owner"
    is_self = collab_user_id == user["id"]
    if not is_owner and not is_self:
        raise HTTPException(status_code=403, detail="Non autorizzato")
    result = await db.execute(text(
        "DELETE FROM story_collaborators WHERE story_id = :sid AND user_id = :uid RETURNING id"
    ), {"sid": story_id, "uid": collab_user_id})
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Collaboratore non trovato")
    await db.commit()
    return {"detail": "Collaboratore rimosso"}
