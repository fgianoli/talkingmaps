from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db, get_system_db
from core.security import hash_password, require_admin, get_current_user, invalidate_user_tokens
from core.accounts import validate_password, validate_email

router = APIRouter()


class UserCreate(BaseModel):
    username: str
    password: str
    display_name: str | None = None
    email: str | None = None
    role: str = "editor"


@router.get("/search")
async def search_users(
    q: str = Query(..., min_length=2, max_length=100),
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_system_db),
):
    """Search users to share a story with.

    Names match in part; an email address only matches when typed in full, and is
    never sent back. Any account can call this, so returning addresses turned it
    into a way to list everybody's email two letters at a time.
    """
    # The user's text is data, not a pattern: % and _ would otherwise match anything
    like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    result = await db.execute(text(
        "SELECT id, username, display_name, avatar FROM users "
        "WHERE active = TRUE AND id != :me AND "
        "(username ILIKE :q ESCAPE '\\' OR display_name ILIKE :q ESCAPE '\\' OR lower(email) = lower(:exact)) "
        "ORDER BY username LIMIT 10"
    ), {"q": like, "exact": q.strip(), "me": user["id"]})
    return [dict(r) for r in result.mappings().all()]


@router.get("/")
async def list_users(user: dict = Depends(require_admin), db: AsyncSession = Depends(get_system_db)):
    result = await db.execute(text(
        "SELECT id, username, display_name, email, role, active, created_at, storage_used_mb, storage_limit_mb FROM users ORDER BY id"
    ))
    users = [dict(r) for r in result.mappings().all()]
    from routers.upload3d import effective_storage_limit_mb
    default_limit = await effective_storage_limit_mb(db, None)
    for u in users:
        # storage_limit_mb stays null when the account follows the default
        u["storage_limit_effective_mb"] = float(u["storage_limit_mb"]) if u.get("storage_limit_mb") else default_limit
    return users


@router.post("/")
async def create_user(req: UserCreate, user: dict = Depends(require_admin), db: AsyncSession = Depends(get_system_db)):
    if req.role not in ("admin", "editor", "viewer"):
        raise HTTPException(status_code=400, detail="Ruolo non valido")
    import re
    if not re.match(r"^[a-zA-Z0-9_]{3,50}$", req.username or ""):
        raise HTTPException(status_code=400, detail="Username: solo lettere, numeri e underscore (3-50 caratteri)")
    validate_password(req.password)
    if req.email:
        req.email = validate_email(req.email)
        taken = await db.execute(text("SELECT 1 FROM users WHERE lower(email) = lower(:e)"), {"e": req.email})
        if taken.fetchone():
            raise HTTPException(status_code=409, detail="Email già in uso")
    else:
        req.email = None
    existing = await db.execute(text("SELECT id FROM users WHERE username = :u"), {"u": req.username})
    if existing.fetchone():
        raise HTTPException(status_code=409, detail="Username già in uso")
    pw = hash_password(req.password)
    result = await db.execute(
        text("INSERT INTO users (username, password_hash, display_name, email, role) VALUES (:u, :p, :d, :e, :r) RETURNING id"),
        {"u": req.username, "p": pw, "d": req.display_name, "e": req.email, "r": req.role},
    )
    await db.commit()
    new_id = result.fetchone()[0]
    return {"id": new_id, "username": req.username, "role": req.role}


@router.put("/{user_id}/toggle")
async def toggle_user(user_id: int, user: dict = Depends(require_admin), db: AsyncSession = Depends(get_system_db)):
    if user_id == user["id"]:
        raise HTTPException(status_code=400, detail="Non puoi disabilitare te stesso")
    result = await db.execute(text("UPDATE users SET active = NOT active, updated_at = NOW() WHERE id = :id RETURNING active"), {"id": user_id})
    row = result.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Utente non trovato")
    if not row[0]:
        # Disabled means out now, not when the token happens to expire
        await invalidate_user_tokens(db, user_id)
    await db.commit()
    return {"id": user_id, "active": row[0]}


@router.put("/{user_id}/storage-limit")
async def set_storage_limit(user_id: int, body: dict, user: dict = Depends(require_admin), db: AsyncSession = Depends(get_system_db)):
    """Give one account its own 3D storage quota, or put it back on the default.

    Body: {"limit_mb": 2048} for a personal limit, {"limit_mb": null} for the default.
    """
    raw = body.get("limit_mb")
    limit = None
    if raw not in (None, ""):
        try:
            limit = float(raw)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="Limite non valido")
        if limit <= 0 or limit > 1_000_000:
            raise HTTPException(status_code=400, detail="Il limite deve essere fra 1 e 1.000.000 MB")
    result = await db.execute(
        text("UPDATE users SET storage_limit_mb = :l, updated_at = NOW() WHERE id = :id RETURNING id"),
        {"l": limit, "id": user_id},
    )
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Utente non trovato")
    await db.commit()
    return {"id": user_id, "limit_mb": limit}


@router.put("/{user_id}/reset-password")
async def admin_reset_password(user_id: int, body: dict, user: dict = Depends(require_admin), db: AsyncSession = Depends(get_system_db)):
    new_password = body.get("password", "")
    if not isinstance(new_password, str):
        raise HTTPException(status_code=400, detail="Password non valida")
    validate_password(new_password)
    pw = hash_password(new_password)
    result = await db.execute(text("UPDATE users SET password_hash = :p, updated_at = NOW() WHERE id = :id RETURNING id"), {"p": pw, "id": user_id})
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Utente non trovato")
    await invalidate_user_tokens(db, user_id)
    await db.commit()
    return {"detail": "Password resettata"}
