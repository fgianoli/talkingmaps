"""Scheduled publishing.

A story can carry two moments in its settings: publish_at and unpublish_at (UTC,
ISO 8601). Once a minute this looks for the ones that have come and applies
them: the first makes a draft "published", the second takes a story back to
"draft". Each is removed once applied, so it happens once.

There is no queue behind it and none is needed: the worst a restart can do is
delay a publication by the time the server was down.
"""

import asyncio
import json
import logging
from datetime import datetime, timezone

from sqlalchemy import text

logger = logging.getLogger("talkingmaps.scheduler")

INTERVAL_SECONDS = 60


def _due(value, now: datetime) -> bool:
    try:
        moment = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        # Unreadable: treat as due so it is cleared instead of being retried for ever
        return True
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment <= now


async def apply_schedule(engine) -> list[tuple[int, str]]:
    """Apply every schedule that has come due. Returns [(story id, new status)]."""
    changed = []
    now = datetime.now(timezone.utc)
    async with engine.begin() as conn:
        rows = await conn.execute(text(
            "SELECT id, status, settings FROM stories "
            "WHERE settings ? 'publish_at' OR settings ? 'unpublish_at'"
        ))
        for story_id, status, settings in rows.fetchall():
            if isinstance(settings, str):
                settings = json.loads(settings)
            settings = dict(settings or {})
            new_status = status
            touched = False
            # Publication first: a story whose two moments have both passed while
            # the server was off ends up withdrawn, which is what was asked for
            if "publish_at" in settings and _due(settings["publish_at"], now):
                settings.pop("publish_at")
                new_status = "published"
                touched = True
            if "unpublish_at" in settings and _due(settings["unpublish_at"], now):
                settings.pop("unpublish_at")
                new_status = "draft"
                touched = True
            if not touched:
                continue
            await conn.execute(
                text("UPDATE stories SET status = :st, settings = CAST(:s AS jsonb), updated_at = NOW() WHERE id = :id"),
                {"st": new_status, "s": json.dumps(settings), "id": story_id},
            )
            changed.append((story_id, new_status))
    return changed


async def run_forever(engine) -> None:
    while True:
        try:
            for story_id, status in await apply_schedule(engine):
                logger.info("story %s is now %s (scheduled)", story_id, status)
                print(f"[SCHEDULER] story {story_id} -> {status}")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # the loop must survive a database hiccup
            logger.warning("schedule check failed: %s", exc)
        await asyncio.sleep(INTERVAL_SECONDS)
