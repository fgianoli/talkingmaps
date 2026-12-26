"""Rules about accounts that more than one router has to agree on.

Registration with a password, sign-in through Google and sign-in through
Microsoft or GitHub all create accounts, and each used to decide by itself who
may have one and which existing account a login belongs to. They are decided here.
"""

import re
import uuid

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
MIN_PASSWORD_LENGTH = 8
VALID_ROLES = ("admin", "editor", "viewer")


def validate_password(password: str) -> None:
    if len(password or "") < MIN_PASSWORD_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=f"La password deve avere almeno {MIN_PASSWORD_LENGTH} caratteri",
        )
    if len(password.encode()) > 72:
        # bcrypt reads 72 bytes and ignores the rest without saying so
        raise HTTPException(status_code=400, detail="La password è troppo lunga (massimo 72 byte)")


def validate_email(email: str) -> str:
    email = (email or "").strip()
    if len(email) > 255 or not EMAIL_RE.match(email):
        raise HTTPException(status_code=400, detail="Email non valida")
    return email


async def registration_policy(db: AsyncSession) -> dict:
    """How self-registration is set up on this installation.

    mode: "open", "invite" (a code is required) or "closed".
    role: what a new account may do, "editor" or "viewer".
    """
    policy = {"mode": "open", "invite_code": "", "role": "editor"}
    try:
        rows = await db.execute(text(
            "SELECT key, value FROM system_settings WHERE key IN "
            "('registration_mode', 'registration_invite_code', 'registration_default_role')"
        ))
        values = {r[0]: (r[1] or "").strip() for r in rows.fetchall()}
    except Exception:
        await db.rollback()
        values = {}
    mode = values.get("registration_mode", "open").lower()
    if mode in ("open", "invite", "closed"):
        policy["mode"] = mode
    elif mode:
        # A value nobody recognises must not mean "open to everyone"
        policy["mode"] = "closed"
    policy["invite_code"] = values.get("registration_invite_code", "")
    role = values.get("registration_default_role", "editor").lower()
    policy["role"] = role if role in ("editor", "viewer") else "viewer"
    return policy


async def require_registration_allowed(db: AsyncSession, invite_code: str | None = None) -> str:
    """Raise unless a new account may be created now. Returns the role it gets."""
    import hmac

    policy = await registration_policy(db)
    if policy["mode"] == "closed":
        raise HTTPException(
            status_code=403,
            detail="La registrazione è chiusa: chiedi un account all'amministratore",
        )
    if policy["mode"] == "invite":
        expected = policy["invite_code"]
        given = (invite_code or "").strip()
        if not expected or not given or not hmac.compare_digest(expected.encode(), given.encode()):
            raise HTTPException(status_code=403, detail="Codice di invito mancante o non valido")
    return policy["role"]


async def find_or_create_oauth_user(
    db: AsyncSession, email: str, display_name: str, provider: str, email_verified: bool
) -> dict:
    """The account an external sign-in belongs to, created if there is none.

    An email address is only as good as whoever vouches for it. Matching an
    existing account on the bare address let two things happen: someone could
    register with a password under another person's address and wait for them
    to sign in with Google into an account whose password the attacker knew; and
    a provider that does not verify the address (Microsoft's "mail" field is
    whatever the tenant's administrator typed) opened any account, the
    administrator's included. So an existing account is joined only when

      * it was created through this same provider, or
      * it has no password of its own and the provider says the address is verified.

    Anything else is refused, and the person is told to use their password.
    """
    email = validate_email(email)
    result = await db.execute(
        text(
            "SELECT id, username, role, display_name, active, auth_provider, "
            "(password_hash IS NOT NULL AND password_hash <> '') AS has_password "
            "FROM users WHERE lower(email) = lower(:e) ORDER BY id LIMIT 1"
        ),
        {"e": email},
    )
    user = result.mappings().fetchone()

    if user:
        if not user["active"]:
            raise HTTPException(status_code=403, detail="Account disabled")
        same_provider = (user["auth_provider"] or "") == provider
        passwordless = not user["has_password"]
        if not (same_provider or (passwordless and email_verified)):
            raise HTTPException(
                status_code=409,
                detail="Esiste già un account con questa email: accedi con username e password",
            )
        if not same_provider:
            await db.execute(
                text("UPDATE users SET auth_provider = :p, updated_at = NOW() WHERE id = :id"),
                {"p": provider, "id": user["id"]},
            )
            await db.commit()
        return {k: user[k] for k in ("id", "username", "role", "display_name")}

    if not email_verified:
        raise HTTPException(
            status_code=403,
            detail="Il provider non conferma che questa email ti appartiene: registrati con una password",
        )
    role = await require_registration_allowed(db)

    username = re.sub(r"[^a-zA-Z0-9_]", "_", email.split("@")[0])[:40] or "user"
    existing = await db.execute(text("SELECT id FROM users WHERE username = :u"), {"u": username})
    if existing.fetchone():
        username = f"{username}_{uuid.uuid4().hex[:6]}"

    display_name = (display_name or username)[:255]
    new_user = await db.execute(
        text(
            """INSERT INTO users (username, password_hash, display_name, email, role, auth_provider)
               VALUES (:u, '', :d, :e, :r, :p) RETURNING id"""
        ),
        {"u": username, "d": display_name, "e": email, "r": role, "p": provider},
    )
    user_id = new_user.fetchone()[0]
    await db.commit()
    return {"id": user_id, "username": username, "role": role, "display_name": display_name}
