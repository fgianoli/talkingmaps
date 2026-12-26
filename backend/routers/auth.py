import os
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from pydantic import BaseModel
from typing import Optional
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db, get_system_db
from core.config import settings
from core.security import (
    verify_password, hash_password, create_token, revoke_token, get_current_user,
    invalidate_user_tokens, get_redis,
)
from core.accounts import (
    validate_password, validate_email, registration_policy, require_registration_allowed,
    find_or_create_oauth_user,
)

router = APIRouter()


class LoginRequest(BaseModel):
    username: str
    password: str


class RegisterRequest(BaseModel):
    username: str
    email: str
    password: str
    display_name: Optional[str] = None
    invite_code: Optional[str] = None


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class ProfileUpdateRequest(BaseModel):
    display_name: Optional[str] = None
    email: Optional[str] = None


class GoogleLoginRequest(BaseModel):
    credential: str


# Failed sign-ins allowed for one username before it has to wait. nginx limits
# attempts per address, but an address is only as trustworthy as the proxy in
# front that reports it; this limit does not depend on it.
MAX_LOGIN_FAILURES = 15
LOGIN_WINDOW_SECONDS = 15 * 60
_login_failures: dict[str, tuple[int, float]] = {}  # fallback when Redis is away


async def _login_failures_get(username: str) -> int:
    import time
    key = f"loginfail:{username.lower()}"
    r = await get_redis()
    if r:
        try:
            return int(await r.get(key) or 0)
        except Exception:
            pass
    count, until = _login_failures.get(key, (0, 0.0))
    return count if until > time.monotonic() else 0


async def _login_failures_add(username: str) -> None:
    import time
    key = f"loginfail:{username.lower()}"
    r = await get_redis()
    if r:
        try:
            if await r.incr(key) == 1:
                await r.expire(key, LOGIN_WINDOW_SECONDS)
            return
        except Exception:
            pass
    count, until = _login_failures.get(key, (0, 0.0))
    now = time.monotonic()
    _login_failures[key] = (count + 1, until) if until > now else (1, now + LOGIN_WINDOW_SECONDS)


async def _login_failures_clear(username: str) -> None:
    key = f"loginfail:{username.lower()}"
    _login_failures.pop(key, None)
    r = await get_redis()
    if r:
        try:
            await r.delete(key)
        except Exception:
            pass


@router.post("/login")
async def login(req: LoginRequest, db: AsyncSession = Depends(get_system_db)):
    if await _login_failures_get(req.username[:100]) >= MAX_LOGIN_FAILURES:
        raise HTTPException(status_code=429, detail="Troppi tentativi falliti: riprova tra qualche minuto")
    result = await db.execute(
        text("SELECT id, username, password_hash, role, display_name, active FROM users WHERE username = :u"),
        {"u": req.username},
    )
    user = result.mappings().fetchone()
    if not user or not user["password_hash"] or not verify_password(req.password, user["password_hash"]):
        await _login_failures_add(req.username[:100])
        raise HTTPException(status_code=401, detail="Invalid credentials")
    if not user["active"]:
        raise HTTPException(status_code=403, detail="Account disabled")
    await _login_failures_clear(req.username[:100])

    token = create_token(user["id"], user["username"], user["role"])
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user["id"],
            "username": user["username"],
            "display_name": user["display_name"],
            "role": user["role"],
        },
    }


@router.get("/registration")
async def registration_info(db: AsyncSession = Depends(get_system_db)):
    """Whether the login screen should offer registration, and how. Public."""
    policy = await registration_policy(db)
    return {"mode": policy["mode"]}


@router.post("/register")
async def register(req: RegisterRequest, db: AsyncSession = Depends(get_system_db)):
    """Self-registration for new users."""
    import re
    role = await require_registration_allowed(db, req.invite_code)
    # Validate username
    if not re.match(r'^[a-zA-Z0-9_]{3,50}$', req.username):
        raise HTTPException(status_code=400, detail="Username: solo lettere, numeri e underscore (3-50 caratteri)")
    req.email = validate_email(req.email)
    validate_password(req.password)

    # Check uniqueness
    existing = await db.execute(
        text("SELECT id FROM users WHERE username = :u OR lower(email) = lower(:e)"),
        {"u": req.username, "e": req.email},
    )
    if existing.fetchone():
        raise HTTPException(status_code=409, detail="Username o email già in uso")

    display_name = (req.display_name or req.username)[:255]
    pw_hash = hash_password(req.password)

    result = await db.execute(
        text("""INSERT INTO users (username, password_hash, display_name, email, role)
                VALUES (:u, :p, :d, :e, :r) RETURNING id"""),
        {"u": req.username, "p": pw_hash, "d": display_name, "e": req.email, "r": role},
    )
    user_id = result.fetchone()[0]
    await db.commit()

    token = create_token(user_id, req.username, role)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user_id,
            "username": req.username,
            "display_name": display_name,
            "role": role,
        },
    }


@router.post("/google")
async def google_login(req: GoogleLoginRequest, db: AsyncSession = Depends(get_system_db)):
    """Login/register via Google ID token."""
    if not settings.GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=501, detail="Google Sign-In not configured")

    try:
        from google.oauth2 import id_token
        from google.auth.transport import requests as google_requests

        idinfo = id_token.verify_oauth2_token(
            req.credential,
            google_requests.Request(),
            settings.GOOGLE_CLIENT_ID,
        )
    except Exception as e:
        raise HTTPException(status_code=401, detail=f"Invalid Google token: {e}")

    email = idinfo.get("email")
    name = idinfo.get("name", "")
    if not email:
        raise HTTPException(status_code=400, detail="Google account has no email")

    user = await find_or_create_oauth_user(
        db, email, name, "google", email_verified=bool(idinfo.get("email_verified"))
    )
    token = create_token(user["id"], user["username"], user["role"])
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user["id"],
            "username": user["username"],
            "display_name": user["display_name"],
            "role": user["role"],
        },
    }


@router.get("/google/url")
async def google_auth_url():
    """Return Google OAuth URL for redirect-based flow."""
    if not settings.GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=501, detail="Google Sign-In not configured")
    return {"url": "", "client_id": settings.GOOGLE_CLIENT_ID}


@router.post("/logout")
async def logout(user: dict = Depends(get_current_user)):
    await revoke_token(user["token"])
    return {"detail": "Logged out"}


@router.get("/me")
async def me(user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    result = await db.execute(
        text("SELECT id, username, display_name, email, avatar, role, created_at, storage_used_mb, storage_limit_mb FROM users WHERE id = :id"),
        {"id": user["id"]},
    )
    row = result.mappings().fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="User not found")
    profile = dict(row)
    # The limit that actually applies, which for most accounts is the default
    from routers.upload3d import effective_storage_limit_mb
    profile["storage_limit_mb"] = await effective_storage_limit_mb(db, profile.get("storage_limit_mb"))
    return profile


@router.put("/change-password")
async def change_password(req: ChangePasswordRequest, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    result = await db.execute(text("SELECT password_hash FROM users WHERE id = :id"), {"id": user["id"]})
    row = result.fetchone()
    if not row or not row[0]:
        # Accounts created through OAuth have no password to compare against
        raise HTTPException(
            status_code=400,
            detail="Questo account accede tramite provider esterno e non ha una password",
        )
    if not verify_password(req.current_password, row[0]):
        raise HTTPException(status_code=400, detail="Current password is incorrect")
    validate_password(req.new_password)
    new_hash = hash_password(req.new_password)
    await db.execute(text("UPDATE users SET password_hash = :p, updated_at = NOW() WHERE id = :id"), {"p": new_hash, "id": user["id"]})
    # Whoever else holds a session of this account loses it; the caller gets a
    # fresh token in the answer so that they stay signed in.
    await invalidate_user_tokens(db, user["id"])
    await db.commit()
    await revoke_token(user["token"])
    return {
        "detail": "Password updated",
        "access_token": create_token(user["id"], user["username"], user["role"]),
        "token_type": "bearer",
    }


@router.put("/profile")
async def update_profile(req: ProfileUpdateRequest, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    updates = []
    params = {"id": user["id"]}
    if req.display_name is not None:
        updates.append("display_name = :display_name")
        params["display_name"] = req.display_name.strip()[:255]
    if req.email is not None:
        # External sign-in finds the account by this address, so it has to be a
        # real address and nobody else's: an unchecked one let a user claim the
        # address of the account they wanted to be confused with.
        email = validate_email(req.email)
        taken = await db.execute(
            text("SELECT 1 FROM users WHERE lower(email) = lower(:e) AND id <> :id"),
            {"e": email, "id": user["id"]},
        )
        if taken.fetchone():
            raise HTTPException(status_code=409, detail="Email già in uso")
        updates.append("email = :email")
        params["email"] = email
    if not updates:
        raise HTTPException(status_code=400, detail="No fields to update")
    updates.append("updated_at = NOW()")
    query = f"UPDATE users SET {', '.join(updates)} WHERE id = :id"
    await db.execute(text(query), params)
    await db.commit()
    return {"detail": "Profile updated"}


@router.post("/avatar")
async def upload_avatar(file: UploadFile = File(...), user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="File must be an image")

    content = await file.read()
    if len(content) > 5 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="Image too large (max 5MB)")

    try:
        from PIL import Image
        import io
        img = Image.open(io.BytesIO(content))
        img = img.convert("RGB")
        img.thumbnail((200, 200), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85)
        buf.seek(0)
        processed = buf.read()
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid image: {e}")

    avatar_dir = os.path.join(settings.UPLOAD_DIR, "avatars")
    os.makedirs(avatar_dir, exist_ok=True)
    filename = f"{user['id']}.jpg"
    filepath = os.path.join(avatar_dir, filename)
    with open(filepath, "wb") as f:
        f.write(processed)

    avatar_url = f"/uploads/avatars/{filename}"
    await db.execute(
        text("UPDATE users SET avatar = :avatar, updated_at = NOW() WHERE id = :id"),
        {"avatar": avatar_url, "id": user["id"]},
    )
    await db.commit()
    return {"avatar": avatar_url}
