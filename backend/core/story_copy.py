"""Writing a story's slides and markers from a dictionary.

Duplicating a story, importing an export and restoring a version all do the same
thing: take slides described as plain data and insert them. Each of the three had
its own INSERT, written when the slides table was smaller, and each had fallen
behind it in the same way — a copy came out without its per-slide basemap, its
timeline, its bounds or its narration, and a duplicate without any marker at all.

One writer, so the next column added to slides is added in one place.
"""

import json
import re
from decimal import Decimal, InvalidOperation

from sqlalchemy import text


def _number(value):
    """A NUMERIC column value from whatever the source held: a Decimal read from the
    database, a float from JSON, or the string a snapshot serialised it to."""
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None


def _json(value, default=None):
    if value is None:
        value = default
    if value is None:
        return None
    if isinstance(value, str):
        # Already serialised (a JSONB column read back as text on some drivers)
        return value
    return json.dumps(value, default=str)


def _text(value, limit=None):
    if value is None:
        return None
    value = str(value)
    return value[:limit] if limit else value


async def insert_slide(db, story_id: int, slide: dict, position: int | None = None) -> int:
    """Insert one slide with every column the table has. Returns the new id."""
    result = await db.execute(
        text(
            """INSERT INTO slides (story_id, title, narrative, position, visible, layout,
                   map_center, map_zoom, map_bearing, map_pitch, map_bounds, map_animation,
                   layer_visibility, background_media, background_opacity, basemap_id,
                   map_config, audio_url, audio_autoplay, style_overrides)
               VALUES (:sid, :title, :narrative, :pos, :visible, :layout,
                   CAST(:center AS jsonb), :zoom, :bearing, :pitch, CAST(:bounds AS jsonb), :anim,
                   CAST(:lv AS jsonb), :bg, :bgo, :basemap,
                   CAST(:mc AS jsonb), :audio, :autoplay, CAST(:so AS jsonb))
               RETURNING id"""
        ),
        {
            "sid": story_id,
            "title": _text(slide.get("title"), 500),
            "narrative": slide.get("narrative") or "",
            "pos": position if position is not None else int(slide.get("position") or 0),
            "visible": slide.get("visible") is not False,
            "layout": slide.get("layout") or "side-left",
            "center": _json(slide.get("map_center")),
            "zoom": _number(slide.get("map_zoom")),
            "bearing": _number(slide.get("map_bearing")) or Decimal(0),
            "pitch": _number(slide.get("map_pitch")) or Decimal(0),
            "bounds": _json(slide.get("map_bounds")),
            "anim": slide.get("map_animation") or "flyTo",
            "lv": _json(slide.get("layer_visibility"), {}),
            "bg": slide.get("background_media") or None,
            "bgo": _number(slide.get("background_opacity")) if slide.get("background_opacity") is not None else Decimal(1),
            "basemap": slide.get("basemap_id"),
            "mc": _json(slide.get("map_config"), {}),
            "audio": slide.get("audio_url") or None,
            "autoplay": bool(slide.get("audio_autoplay")),
            "so": _json(slide.get("style_overrides"), {}),
        },
    )
    return result.fetchone()[0]


_ICON_PART = re.compile(r"[a-z0-9-]{1,60}")
_COLOR = re.compile(r"#[0-9a-fA-F]{3,8}")
MARKER_SIZES = ("small", "medium", "large")
MARKER_SHAPES = ("circle", "square", "diamond")


def clean_marker_icon(icon, size=None, shape=None) -> str:
    """The "icon|size|shape" value stored for a marker, from untrusted parts.

    The icon is a Bootstrap Icons name and ends up in a class attribute; the
    column accepted any text, so it was also a way to put markup on the map of
    whoever opened the story.
    """
    parts = str(icon or "").split("|")
    name = parts[0] if _ICON_PART.fullmatch(parts[0] or "") else "geo-alt-fill"
    size = size or (parts[1] if len(parts) > 1 else None)
    shape = shape or (parts[2] if len(parts) > 2 else None)
    return f"{name}|{size if size in MARKER_SIZES else 'medium'}|{shape if shape in MARKER_SHAPES else 'circle'}"


def clean_color(color, default: str = "#e74c3c") -> str:
    color = str(color or "")
    return color if _COLOR.fullmatch(color) else default


async def insert_markers(db, slide_id: int, markers: list) -> dict:
    """Insert a slide's markers. Returns {old id: new id} for those that carried one."""
    id_map = {}
    for marker in markers or []:
        if not isinstance(marker, dict) or marker.get("lng") is None or marker.get("lat") is None:
            continue
        result = await db.execute(
            text(
                """INSERT INTO markers (slide_id, geom, title, popup_content, icon, color)
                   VALUES (:sid, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326), :title, :popup, :icon, :color)
                   RETURNING id"""
            ),
            {
                "sid": slide_id,
                "lng": float(marker["lng"]),
                "lat": float(marker["lat"]),
                "title": marker.get("title") or "",
                "popup": marker.get("popup_content") or "",
                "icon": clean_marker_icon(marker.get("icon")),
                "color": clean_color(marker.get("color")),
            },
        )
        new_id = result.fetchone()[0]
        if marker.get("id") is not None:
            id_map[str(marker["id"])] = new_id
    return id_map


_MARKER_LINK = re.compile(r'(data-tm-link=["\']marker:)(\d+)')


async def relink_markers(db, story_id: int, id_map: dict) -> None:
    """Point the narrative's marker links at the copies.

    A word in the text can fly the map to a marker, and it names the marker by id.
    The copies have new ids, so without this every such link in a duplicated or
    imported story pointed at a marker of the original, or at nothing.
    """
    if not id_map:
        return
    rows = await db.execute(
        text("SELECT id, narrative FROM slides WHERE story_id = :sid AND narrative LIKE '%data-tm-link%'"),
        {"sid": story_id},
    )
    for slide_id, narrative in rows.fetchall():
        fixed = _MARKER_LINK.sub(
            lambda m: m.group(1) + str(id_map.get(m.group(2), m.group(2))), narrative or ""
        )
        if fixed != narrative:
            await db.execute(
                text("UPDATE slides SET narrative = :n WHERE id = :id"), {"n": fixed, "id": slide_id}
            )


def remap_layer_refs(value, id_map: dict):
    """Rewrite layer ids inside a slide's layer_visibility / map_config.

    layer_visibility is keyed by layer id and the timeline names its layer by id.
    An imported story gets new layers, so both have to follow.
    """
    if not id_map:
        return value
    if isinstance(value, dict):
        out = {}
        for key, item in value.items():
            if key == "layer_id" and str(item) in id_map:
                out[key] = id_map[str(item)]
                continue
            out[str(id_map[key]) if key in id_map else key] = remap_layer_refs(item, id_map)
        return out
    if isinstance(value, list):
        return [remap_layer_refs(item, id_map) for item in value]
    return value
