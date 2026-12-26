"""Demo storymaps.

A fresh installation shows an empty dashboard, which says nothing about what the
tool can do. These seeds create a handful of published, public stories that
exercise the features worth showing: cinematic camera moves between stops, the
animated key figures and before/after comparison, temporal playback of a layer, the
3D globe, an image explored as a map, narrative text that drives the map, and a
story built on a real open dataset imported from a CKAN portal.

The stories live as JSON under ``backend/demo`` so they can be edited without
touching Python, and each carries a ``demo_slug`` that makes seeding idempotent: a
story whose slug is already present is left alone, so a restart never duplicates
it and an administrator who deleted or reworked a demo keeps their decision.

Seeding is opt-in via ``SEED_DEMO_STORIES`` because an organisation deploying
TalkingMaps for its own work does not necessarily want sample content in the
dashboard.

Leaving existing demos alone has a cost: an installation seeded once never sees a
demo that was improved afterwards. ``SEED_DEMO_STORIES=refresh`` is the way to ask
for that. Each seed file carries a ``demo_version``; in refresh mode a demo whose
stored version is older than the file's is deleted and created again. Demos that
are already current are not touched, so the setting can stay on across restarts
without churning ids — but it does overwrite local edits to an outdated demo,
which is why it is a separate, explicit choice.
"""

import json
import logging
import os

from sqlalchemy import text

logger = logging.getLogger("talkingmaps.seed")

DEMO_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "demo")


def _demo_files() -> list[str]:
    if not os.path.isdir(DEMO_DIR):
        return []
    return sorted(f for f in os.listdir(DEMO_DIR) if f.endswith(".json"))


def _resolve_layer_refs(value, key_to_id: dict):
    """Swap the ``layer_key`` placeholders in a seed file for real layer ids.

    A seed file cannot know the ids the database will assign, so it refers to its
    own layers by key. This rewrites ``layer_visibility`` keys and the timeline's
    ``layer_key`` once the layers have been inserted.
    """
    if not key_to_id:
        return value
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k == "layer_key" and isinstance(v, str) and v in key_to_id:
                out["layer_id"] = key_to_id[v]
                continue
            new_key = str(key_to_id[k]) if k in key_to_id else k
            out[new_key] = _resolve_layer_refs(v, key_to_id)
        return out
    if isinstance(value, list):
        return [_resolve_layer_refs(v, key_to_id) for v in value]
    return value


async def _basemap_ids(system_engine) -> dict:
    """Basemap ids by name. A seed names the basemap it wants ("Satellite (ESRI)"):
    like layer ids, basemap ids belong to the installation, not to the file.
    Basemaps live in the system database, the stories in the data one."""
    if system_engine is None:
        return {}
    try:
        async with system_engine.connect() as conn:
            rows = await conn.execute(text("SELECT name, id FROM basemaps"))
            return {name: basemap_id for name, basemap_id in rows.fetchall()}
    except Exception:  # noqa: BLE001 - a missing basemap only means the default one
        return {}


def _resolve_basemaps(slide: dict, basemaps: dict) -> tuple[int | None, dict]:
    """The slide's own basemap id and its style_overrides with the comparison
    basemap resolved. A name the installation does not have is dropped, so the
    slide falls back to the default basemap instead of failing."""
    basemap_id = basemaps.get(slide.get("basemap")) if slide.get("basemap") else None
    overrides = dict(slide.get("style_overrides") or {})
    compare = overrides.get("compare")
    if isinstance(compare, dict) and "basemap" in compare:
        compare = dict(compare)
        other = basemaps.get(compare.pop("basemap"))
        if other is not None:
            overrides["compare"] = {**compare, "basemap_id": other}
        else:
            overrides.pop("compare")
    return basemap_id, overrides


def _stored_version(settings) -> int:
    if isinstance(settings, str):
        try:
            settings = json.loads(settings)
        except ValueError:
            settings = {}
    try:
        return int((settings or {}).get("demo_version", 1))
    except (TypeError, ValueError):
        return 1


async def _seed_one(conn, data: dict, author_id: int, refresh: bool = False,
                    basemaps: dict | None = None) -> str | None:
    """Insert one demo story. Returns its slug, or None if it was left as it is."""
    slug = data.get("demo_slug")
    if not slug:
        return None
    version = int(data.get("demo_version", 1))

    existing = await conn.execute(text("SELECT id, settings FROM stories WHERE slug = :s"), {"s": slug})
    row = existing.fetchone()
    if row:
        if not refresh or _stored_version(row[1]) >= version:
            return None
        # Replace an outdated demo. Its layers were created for it and belong to
        # nothing else, so they go too — unless some other story has picked one up.
        old_layers = await conn.execute(
            text("SELECT layer_id FROM story_layers WHERE story_id = :sid"), {"sid": row[0]}
        )
        layer_ids = [r[0] for r in old_layers.fetchall()]
        await conn.execute(text("DELETE FROM stories WHERE id = :id"), {"id": row[0]})
        for layer_id in layer_ids:
            await conn.execute(
                text(
                    """DELETE FROM layers WHERE id = :id
                       AND NOT EXISTS (SELECT 1 FROM story_layers WHERE layer_id = :id)"""
                ),
                {"id": layer_id},
            )

    # Layers first: the slides refer to them by the ids assigned here
    key_to_id: dict[str, int] = {}
    for layer in data.get("layers", []):
        res = await conn.execute(
            text(
                """INSERT INTO layers (name, description, layer_type, source_config, style_config, owner_id, public)
                   VALUES (:name, :desc, :lt, CAST(:src AS jsonb), CAST(:style AS jsonb), :owner, :public)
                   RETURNING id"""
            ),
            {
                "name": layer["name"],
                "desc": layer.get("description", ""),
                "lt": layer["layer_type"],
                "src": json.dumps(layer.get("source_config", {})),
                "style": json.dumps(layer.get("style_config", {})),
                "owner": author_id,
                "public": bool(layer.get("public", True)),
            },
        )
        key_to_id[layer["key"]] = res.fetchone()[0]

    story = data.get("story", {})
    story_settings = {**story.get("settings", {}), "demo_version": version}
    # A demo of the password protection has to be protected. The password is
    # written in the seed file and in the story's own description: it guards
    # nothing, it shows the prompt.
    if story.get("password"):
        from core.security import hash_password
        story_settings["password_hash"] = hash_password(str(story["password"]))
    basemaps = basemaps or {}
    res = await conn.execute(
        text(
            """INSERT INTO stories (slug, title, description, cover_image, author_id, status, visibility, theme, settings)
               VALUES (:slug, :title, :desc, :cover, :author, 'published', 'public',
                       CAST(:theme AS jsonb), CAST(:settings AS jsonb))
               RETURNING id"""
        ),
        {
            "slug": slug,
            "title": story.get("title", slug),
            "desc": story.get("description", ""),
            "cover": story.get("cover_image"),
            "author": author_id,
            "theme": json.dumps(story.get("theme", {})),
            "settings": json.dumps(story_settings),
        },
    )
    story_id = res.fetchone()[0]

    # A story with many layers shows a few per slide. One that starts hidden
    # ("visible": false in the seed) is not fetched until a slide asks for it;
    # without that, every layer of the story loaded at once on the cover.
    layer_defaults = {layer["key"]: layer for layer in data.get("layers", [])}
    for position, (key, layer_id) in enumerate(key_to_id.items()):
        seed_layer = layer_defaults.get(key, {})
        await conn.execute(
            text(
                """INSERT INTO story_layers (story_id, layer_id, position, visible, opacity)
                   VALUES (:sid, :lid, :pos, :visible, :opacity) ON CONFLICT DO NOTHING"""
            ),
            {
                "sid": story_id,
                "lid": layer_id,
                "pos": position,
                "visible": bool(seed_layer.get("visible", True)),
                "opacity": float(seed_layer.get("opacity", 1.0)),
            },
        )

    # Two passes over the slides: the narrative can link to a marker, but the marker
    # ids only exist once the markers are inserted, so the text is patched afterwards.
    marker_key_to_id: dict[str, int] = {}
    narrative_fixups: list[tuple[int, str]] = []

    for index, slide in enumerate(data.get("slides", [])):
        markers = slide.get("markers", [])
        basemap_id, overrides = _resolve_basemaps(slide, basemaps)
        # A comparison can name the layers of its right-hand side: by key here,
        # by id once stored, like the slide's own layer_visibility
        compare = overrides.get("compare")
        if isinstance(compare, dict) and isinstance(compare.get("layer_visibility"), dict):
            overrides["compare"] = {
                **compare,
                "layer_visibility": _resolve_layer_refs(compare["layer_visibility"], key_to_id),
            }
        res = await conn.execute(
            text(
                """INSERT INTO slides (story_id, title, narrative, position, layout, map_center, map_zoom,
                                       map_bearing, map_pitch, map_animation, layer_visibility, map_config,
                                       style_overrides, basemap_id, background_media, background_opacity)
                   VALUES (:sid, :title, :narr, :pos, :layout, CAST(:center AS jsonb), :zoom,
                           :bearing, :pitch, :anim, CAST(:lv AS jsonb), CAST(:mc AS jsonb),
                           CAST(:style AS jsonb), :basemap, :bg, :bg_opacity)
                   RETURNING id"""
            ),
            {
                "sid": story_id,
                "title": slide.get("title", ""),
                "narr": slide.get("narrative", ""),
                "pos": slide.get("position", index),
                "layout": slide.get("layout", "side-left"),
                "center": json.dumps(slide["map_center"]) if slide.get("map_center") else None,
                "zoom": slide.get("map_zoom"),
                "bearing": slide.get("map_bearing", 0),
                "pitch": slide.get("map_pitch", 0),
                "anim": slide.get("map_animation", "flyTo"),
                "lv": json.dumps(_resolve_layer_refs(slide.get("layer_visibility", {}), key_to_id)),
                "mc": json.dumps(_resolve_layer_refs(slide.get("map_config", {}), key_to_id)),
                "style": json.dumps(overrides),
                "basemap": basemap_id,
                "bg": slide.get("background_media"),
                "bg_opacity": slide.get("background_opacity"),
            },
        )
        slide_id = res.fetchone()[0]

        for marker in markers:
            res = await conn.execute(
                text(
                    """INSERT INTO markers (slide_id, geom, title, popup_content, icon, color)
                       VALUES (:sid, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326), :title, :popup, :icon, :color)
                       RETURNING id"""
                ),
                {
                    "sid": slide_id,
                    "lng": marker["lng"],
                    "lat": marker["lat"],
                    "title": marker.get("title", ""),
                    "popup": marker.get("popup_content", ""),
                    "icon": marker.get("icon", "geo-alt-fill|medium|circle"),
                    "color": marker.get("color", "#4f6df5"),
                },
            )
            if marker.get("key"):
                marker_key_to_id[marker["key"]] = res.fetchone()[0]

        if "{{" in (slide.get("narrative") or ""):
            narrative_fixups.append((slide_id, slide["narrative"]))

    # Resolve the {{key}} placeholders now that the marker ids are known. A seed
    # writes data-tm-link="marker:{{foro}}" because it cannot know the id in advance.
    for slide_id, narrative in narrative_fixups:
        resolved = narrative
        for key, marker_id in marker_key_to_id.items():
            resolved = resolved.replace("{{" + key + "}}", str(marker_id))
        await conn.execute(
            text("UPDATE slides SET narrative = :n WHERE id = :id"),
            {"n": resolved, "id": slide_id},
        )

    # A participatory demo with no contributions is an empty map and a button, which
    # shows nothing about how the feature reads. These arrive already approved, and
    # carry no author_id: they stand for the public, not for the account that seeded
    # them, so the viewer shows the name written here.
    for contribution in data.get("contributions", []):
        await conn.execute(
            text(
                """INSERT INTO contributions
                   (story_id, author_id, author_name, geom, title, description,
                    category, status)
                   VALUES (:sid, NULL, :author, ST_SetSRID(ST_MakePoint(:lng, :lat), 4326),
                           :title, :desc, :category, 'approved')"""
            ),
            {
                "sid": story_id,
                "author": contribution.get("author_name", ""),
                "lng": contribution["lng"],
                "lat": contribution["lat"],
                "title": contribution.get("title", ""),
                "desc": contribution.get("description", ""),
                "category": contribution.get("category"),
            },
        )

    return slug


async def seed_demo_stories(engine, author_id: int, refresh: bool = False, system_engine=None) -> dict:
    """Create any demo story whose slug is not in the database yet.

    With ``refresh``, also replace the ones whose seed file has a newer version.
    """
    created: list[str] = []
    skipped: list[str] = []
    failed: list[tuple[str, str]] = []
    basemaps = await _basemap_ids(system_engine)

    for filename in _demo_files():
        path = os.path.join(DEMO_DIR, filename)
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception as exc:  # noqa: BLE001
            failed.append((filename, f"file non leggibile: {exc}"))
            continue

        try:
            async with engine.begin() as conn:
                slug = await _seed_one(conn, data, author_id, refresh=refresh, basemaps=basemaps)
            if slug:
                created.append(slug)
                logger.info("Demo story created: %s", slug)
            else:
                skipped.append(filename)
        except Exception as exc:  # noqa: BLE001 - reported, never fatal at boot
            failed.append((filename, str(exc)))
            logger.error("Demo seed FAILED: %s — %s", filename, exc)

    return {"created": created, "skipped": skipped, "failed": failed}
