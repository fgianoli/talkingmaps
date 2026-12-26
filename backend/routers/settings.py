from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_system_db
from core.security import get_current_user

router = APIRouter()

@router.get("/")
async def list_settings(user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    if user["role"] != "admin":
        raise HTTPException(403, "Solo admin")
    result = await db.execute(text("SELECT key, value, description FROM system_settings ORDER BY key"))
    return [dict(r) for r in result.mappings().all()]

@router.put("/{key}")
async def update_setting(key: str, body: dict, user: dict = Depends(get_current_user), db: AsyncSession = Depends(get_system_db)):
    if user["role"] != "admin":
        raise HTTPException(403, "Solo admin")
    value = body.get("value", "")
    if not isinstance(value, str):
        value = "" if value is None else str(value)
    value = value.strip()
    allowed = {
        "registration_mode": ("open", "invite", "closed"),
        "registration_default_role": ("editor", "viewer"),
    }
    if key in allowed and value.lower() not in allowed[key]:
        raise HTTPException(400, f"Valori ammessi: {', '.join(allowed[key])}")
    if key in allowed:
        value = value.lower()
    result = await db.execute(
        text("UPDATE system_settings SET value = :val, updated_at = NOW() WHERE key = :key RETURNING key"),
        {"key": key, "val": value},
    )
    if not result.fetchone():
        raise HTTPException(404, "Impostazione non trovata")
    await db.commit()
    return {"detail": "Impostazione aggiornata"}
