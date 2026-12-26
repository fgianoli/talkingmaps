"""Storage quota, for everything a user uploads.

The quota used to be checked for 3D assets only, while images, videos and layer
files — the uploads everybody makes — were counted nowhere: with registration
open, the disk was the only limit. Every upload path now asks here first and
reports what it wrote afterwards.
"""

import os

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from core.config import settings

_MB = 1024 * 1024


async def effective_limit_mb(system_db: AsyncSession, own_limit) -> float:
    """A user's own limit if an administrator set one, else the installation default."""
    if own_limit is not None and float(own_limit) > 0:
        return float(own_limit)
    try:
        row = await system_db.execute(
            text("SELECT value FROM system_settings WHERE key = 'default_storage_limit_mb'")
        )
        value = row.scalar()
        if value is not None and float(value) > 0:
            return float(value)
    except Exception:
        pass
    return float(settings.DEFAULT_STORAGE_LIMIT_MB)


async def check_quota(system_db: AsyncSession, user_id: int, new_bytes: int) -> None:
    """Raise 400 if storing new_bytes more would take the user over their quota."""
    result = await system_db.execute(
        text("SELECT storage_used_mb, storage_limit_mb FROM users WHERE id = :id"), {"id": user_id}
    )
    row = result.fetchone()
    if not row:
        return
    used_mb = float(row[0] or 0)
    limit_mb = await effective_limit_mb(system_db, row[1])
    new_mb = new_bytes / _MB
    if used_mb + new_mb > limit_mb:
        raise HTTPException(
            status_code=400,
            detail=f"Quota di spazio superata: {used_mb:.0f}/{limit_mb:.0f} MB usati. "
                   f"File: {new_mb:.1f} MB. Contatta l'amministratore per aumentare il limite.",
        )


async def add_usage(system_db: AsyncSession, user_id: int | None, delta_bytes: int) -> None:
    """Record bytes written (positive) or freed (negative). Never goes below zero."""
    if not user_id or not delta_bytes:
        return
    await system_db.execute(
        text("UPDATE users SET storage_used_mb = GREATEST(0, COALESCE(storage_used_mb, 0) + :mb) WHERE id = :id"),
        {"id": user_id, "mb": round(delta_bytes / _MB, 4)},
    )
    await system_db.commit()


def remove_upload(url_path: str | None) -> int:
    """Delete a file given as its /uploads/... address. Returns the bytes freed.

    Anything that does not resolve inside the upload folder is left alone.
    """
    if not url_path or not url_path.startswith("/uploads/"):
        return 0
    root = os.path.realpath(settings.UPLOAD_DIR)
    full = os.path.realpath(os.path.join(root, url_path[len("/uploads/"):]))
    if not full.startswith(root + os.sep) or not os.path.isfile(full):
        return 0
    size = os.path.getsize(full)
    os.remove(full)
    return size
