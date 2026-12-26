import json
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db, get_system_db
from core.security import get_current_user, get_current_user_optional, require_editor
from core.quota import check_quota, add_usage, remove_upload
from core.config import settings
from core.safe_files import safe_extract
from core.authz import require_story_access
import aiofiles
import os
import uuid

router = APIRouter()


class LayerCreate(BaseModel):
    name: str
    description: str | None = None
    layer_type: str  # geojson, wms, wmts, xyz, vector-tiles, cog
    source_config: dict
    style_config: dict = {}
    legend_config: dict = {}
    public: bool = False


class LayerUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    source_config: dict | None = None
    style_config: dict | None = None
    legend_config: dict | None = None
    public: bool | None = None


@router.get("/")
async def list_layers(
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    # Only an administrator sees everything. An editor used to as well, which,
    # with registration open, showed every private layer to anyone who signed up.
    if user["role"] == "admin":
        result = await db.execute(text("SELECT l.* FROM layers l ORDER BY l.name"))
    else:
        result = await db.execute(text(
            "SELECT l.* FROM layers l WHERE l.public = TRUE OR l.owner_id = :uid ORDER BY l.name"
        ), {"uid": user["id"]})
    layers = [dict(r) for r in result.mappings().all()]

    # Accounts live in the system database. The owner's name used to come from a
    # JOIN on a users table in this one, which is empty where it exists at all,
    # so it was always null.
    owner_ids = list({l["owner_id"] for l in layers if l.get("owner_id")})
    names: dict = {}
    if owner_ids:
        try:
            rows = await system_db.execute(
                text("SELECT id, display_name, username FROM users WHERE id = ANY(:ids)"), {"ids": owner_ids}
            )
            names = {r[0]: (r[1] or r[2]) for r in rows.fetchall()}
        except Exception:
            names = {}
    for layer in layers:
        layer["owner_name"] = names.get(layer.get("owner_id"))
    return layers


async def _can_use_layer(db: AsyncSession, layer: dict, user: dict | None, story_id: int | None = None) -> bool:
    """Whether a caller may read a layer, or attach it to a story.

    Public layers are for everyone. A private one is for its owner, for an
    administrator, and for whoever can already see it at work: readers of a
    published story that uses it, and the people working on such a story.
    """
    if layer.get("public"):
        return True
    if user and (user["role"] == "admin" or layer.get("owner_id") == user["id"]):
        return True
    rows = await db.execute(text(
        """SELECT s.id, s.author_id, s.status, s.visibility
           FROM story_layers sl JOIN stories s ON s.id = sl.story_id
           WHERE sl.layer_id = :lid"""
    ), {"lid": layer["id"]})
    for sid, author_id, status, visibility in rows.fetchall():
        if story_id is not None and sid == story_id:
            return True
        if status == "published" and visibility in ("public", "unlisted"):
            return True
        if user:
            if author_id == user["id"]:
                return True
            collab = await db.execute(
                text("SELECT 1 FROM story_collaborators WHERE story_id = :sid AND user_id = :uid"),
                {"sid": sid, "uid": user["id"]},
            )
            if collab.fetchone():
                return True
    return False


@router.get("/{layer_id}")
async def get_layer(
    layer_id: int,
    db: AsyncSession = Depends(get_db),
    user: dict | None = Depends(get_current_user_optional),
):
    result = await db.execute(text("SELECT * FROM layers WHERE id = :id"), {"id": layer_id})
    layer = result.mappings().fetchone()
    # Same answer for "does not exist" and "not yours", so ids cannot be probed
    if not layer or not await _can_use_layer(db, dict(layer), user):
        raise HTTPException(status_code=404, detail="Layer non trovato")
    return dict(layer)


@router.post("/")
async def create_layer(req: LayerCreate, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    result = await db.execute(text(
        """INSERT INTO layers (name, description, layer_type, source_config, style_config, legend_config, public, owner_id)
           VALUES (:name, :desc, :type, CAST(:source AS jsonb), CAST(:style AS jsonb), CAST(:legend AS jsonb), :pub, :owner)
           RETURNING id"""
    ), {
        "name": req.name, "desc": req.description, "type": req.layer_type,
        "source": json.dumps(req.source_config), "style": json.dumps(req.style_config),
        "legend": json.dumps(req.legend_config), "pub": req.public, "owner": user["id"],
    })
    layer_id = result.fetchone()[0]
    await db.commit()
    return {"id": layer_id, "name": req.name}


@router.put("/{layer_id}")
async def update_layer(layer_id: int, req: LayerUpdate, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    # Ownership check
    if user["role"] != "admin":
        owner_check = await db.execute(text("SELECT owner_id FROM layers WHERE id = :id"), {"id": layer_id})
        owner_row = owner_check.fetchone()
        if not owner_row or owner_row[0] != user["id"]:
            raise HTTPException(status_code=403, detail="Non autorizzato a modificare questo layer")
    sets = []
    params = {"id": layer_id}
    if req.name is not None:
        sets.append("name = :name")
        params["name"] = req.name
    if req.description is not None:
        sets.append("description = :desc")
        params["desc"] = req.description
    if req.source_config is not None:
        sets.append("source_config = CAST(:source AS jsonb)")
        params["source"] = json.dumps(req.source_config)
    if req.style_config is not None:
        sets.append("style_config = CAST(:style AS jsonb)")
        params["style"] = json.dumps(req.style_config)
    if req.legend_config is not None:
        sets.append("legend_config = CAST(:legend AS jsonb)")
        params["legend"] = json.dumps(req.legend_config)
    if req.public is not None:
        sets.append("public = :pub")
        params["pub"] = req.public
    if not sets:
        raise HTTPException(status_code=400, detail="Nessun campo da aggiornare")
    sets.append("updated_at = NOW()")
    result = await db.execute(text(f"UPDATE layers SET {', '.join(sets)} WHERE id = :id RETURNING id"), params)
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Layer non trovato")
    await db.commit()
    return {"detail": "Layer aggiornato"}


@router.delete("/{layer_id}")
async def delete_layer(
    layer_id: int,
    user: dict = Depends(require_editor),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    # Ownership check
    returning = "RETURNING id, owner_id, source_config->>'url'"
    if user["role"] != "admin":
        result = await db.execute(text(f"DELETE FROM layers WHERE id = :id AND owner_id = :uid {returning}"), {"id": layer_id, "uid": user["id"]})
    else:
        result = await db.execute(text(f"DELETE FROM layers WHERE id = :id {returning}"), {"id": layer_id})
    row = result.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Layer non trovato o non autorizzato")
    await db.commit()
    # The file behind an uploaded layer used to stay on disk for ever. It goes with
    # the layer, unless another layer (an imported copy) still points at it.
    url = row[2] or ""
    if url.startswith("/uploads/layers/"):
        others = await db.execute(text("SELECT 1 FROM layers WHERE source_config->>'url' = :u LIMIT 1"), {"u": url})
        if not others.fetchone():
            await add_usage(system_db, row[1], -remove_upload(url))
    return {"detail": "Layer eliminato"}


@router.post("/upload-geojson")
async def upload_geojson(
    file: UploadFile = File(...),
    user: dict = Depends(require_editor),
    db: AsyncSession = Depends(get_db),
    system_db: AsyncSession = Depends(get_system_db),
):
    """Upload a GeoJSON, Shapefile (zip), or GeoPackage and create a layer."""
    fname = (file.filename or "").lower()
    supported = (".geojson", ".json", ".zip", ".shp", ".gpkg")
    if not any(fname.endswith(ext) for ext in supported):
        raise HTTPException(status_code=400, detail="Formati supportati: GeoJSON, Shapefile (.zip), GeoPackage (.gpkg)")

    content = await file.read()
    if len(content) > settings.MAX_UPLOAD_SIZE_MB * 1024 * 1024:
        raise HTTPException(status_code=400, detail=f"File troppo grande (max {settings.MAX_UPLOAD_SIZE_MB}MB)")

    # Determine if conversion needed
    is_geojson = fname.endswith((".geojson", ".json"))
    geojson_data = None

    if is_geojson:
        try:
            geojson_data = json.loads(content)
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="File GeoJSON non valido")
    else:
        # Convert SHP/GPKG to GeoJSON using fiona
        geojson_data = await _convert_to_geojson(content, fname)

    # Any JSON used to be accepted and stored; a list or a bare number then failed
    # a few lines below with a server error, after the file had been written.
    if not isinstance(geojson_data, dict) or geojson_data.get("type") not in ("FeatureCollection", "Feature"):
        raise HTTPException(status_code=400, detail="Il file non è un GeoJSON (FeatureCollection o Feature)")
    if geojson_data["type"] == "Feature":
        geojson_data = {"type": "FeatureCollection", "features": [geojson_data]}
    if not isinstance(geojson_data.get("features"), list):
        raise HTTPException(status_code=400, detail="GeoJSON non valido: manca l'elenco delle feature")

    # Save as GeoJSON
    out_filename = f"{uuid.uuid4().hex}.geojson"
    filepath = os.path.join(settings.UPLOAD_DIR, "layers", out_filename)
    geojson_bytes = json.dumps(geojson_data).encode("utf-8")
    await check_quota(system_db, user["id"], len(geojson_bytes))
    async with aiofiles.open(filepath, "wb") as f:
        await f.write(geojson_bytes)

    # Detect geometry type
    geom_type = "point"
    features = geojson_data.get("features", [])
    if features:
        # The first feature with a geometry: a feature may legitimately have none,
        # and .get("geometry", {}) returns None for an explicit null, not {}
        first = next((f.get("geometry") for f in features if isinstance(f, dict) and f.get("geometry")), None) or {}
        gt = str(first.get("type") or "").lower()
        if "polygon" in gt:
            geom_type = "polygon"
        elif "line" in gt:
            geom_type = "line"

    # Create layer record
    name = (file.filename or "layer").rsplit(".", 1)[0][:255]
    result = await db.execute(text(
        """INSERT INTO layers (name, layer_type, source_config, style_config, owner_id, public)
           VALUES (:name, 'geojson', CAST(:source AS jsonb), CAST(:style AS jsonb), :owner, FALSE)
           RETURNING id"""
    ), {
        "name": name,
        "source": json.dumps({"url": f"/uploads/layers/{out_filename}", "type": "geojson"}),
        "style": json.dumps(_default_style(geom_type)),
        "owner": user["id"],
    })
    layer_id = result.fetchone()[0]
    await db.commit()
    await add_usage(system_db, user["id"], len(geojson_bytes))
    return {"id": layer_id, "name": name, "geometry_type": geom_type}


async def _convert_to_geojson(content: bytes, filename: str) -> dict:
    """Convert SHP (zip) or GPKG to GeoJSON using fiona."""
    import tempfile
    import zipfile

    try:
        import fiona
        from fiona.transform import transform_geom
    except ImportError:
        raise HTTPException(status_code=500, detail="Fiona non installato. Solo GeoJSON supportato.")

    with tempfile.TemporaryDirectory() as tmpdir:
        if filename.endswith(".zip") or filename.endswith(".shp"):
            # Save and extract zip
            zip_path = os.path.join(tmpdir, "upload.zip")
            with open(zip_path, "wb") as f:
                f.write(content)
            if zipfile.is_zipfile(zip_path):
                with zipfile.ZipFile(zip_path, "r") as zf:
                    safe_extract(zf, tmpdir)
            # Find .shp
            shp_files = [os.path.join(tmpdir, f) for f in os.listdir(tmpdir) if f.endswith(".shp")]
            if not shp_files:
                raise HTTPException(status_code=400, detail="Nessun file .shp trovato nell'archivio")
            src_path = shp_files[0]
        elif filename.endswith(".gpkg"):
            src_path = os.path.join(tmpdir, "upload.gpkg")
            with open(src_path, "wb") as f:
                f.write(content)
        else:
            raise HTTPException(status_code=400, detail="Formato non supportato")

        features = []
        with fiona.open(src_path) as src:
            src_crs = src.crs
            for feat in src:
                geom = feat.get("geometry")
                props = dict(feat.get("properties", {}))
                # Reproject to EPSG:4326 if needed
                if src_crs and str(src_crs).upper() != "EPSG:4326":
                    try:
                        geom = transform_geom(src_crs, "EPSG:4326", geom)
                    except Exception:
                        pass
                features.append({"type": "Feature", "geometry": dict(geom), "properties": props})

        if not features:
            raise HTTPException(status_code=400, detail="Nessuna feature trovata nel file")

        return {"type": "FeatureCollection", "features": features}


# ── Story-Layer association ──────────────────────────

class StoryLayerAdd(BaseModel):
    layer_id: int
    position: int = 0
    visible: bool = True
    opacity: float = 1.0


@router.post("/story/{story_id}")
async def add_layer_to_story(story_id: int, req: StoryLayerAdd, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    await require_story_access(db, story_id, user, require_role="editor")
    # A layer deleted in another tab is a 404 for this request, not a server error.
    # So is somebody else's private layer: attaching it was a way to read it.
    found = await db.execute(text("SELECT * FROM layers WHERE id = :id"), {"id": req.layer_id})
    layer = found.mappings().fetchone()
    if not layer or not await _can_use_layer(db, dict(layer), user, story_id=story_id):
        raise HTTPException(status_code=404, detail="Layer non trovato")
    result = await db.execute(text(
        """INSERT INTO story_layers (story_id, layer_id, position, visible, opacity)
           VALUES (:sid, :lid, :pos, :vis, :opa)
           ON CONFLICT (story_id, layer_id) DO UPDATE SET position = :pos, visible = :vis, opacity = :opa
           RETURNING id"""
    ), {"sid": story_id, "lid": req.layer_id, "pos": req.position, "vis": req.visible, "opa": req.opacity})
    sl_id = result.fetchone()[0]
    await db.commit()
    return {"id": sl_id}


class StoryLayerUpdate(BaseModel):
    custom_style: dict | None = None
    visible: bool | None = None
    opacity: float | None = None


@router.put("/story/{story_id}/{layer_id}")
async def update_story_layer(
    story_id: int, layer_id: int, req: StoryLayerUpdate,
    user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db),
):
    """Change how one story shows a layer, without touching the layer itself.

    story_layers.custom_style has been read by the editor and the viewer all
    along, but nothing could write it: a filter set on a layer lived in the
    editor's memory and was gone on reload. This is where it is saved. An empty
    custom_style clears it, and the layer goes back to its own style.
    """
    await require_story_access(db, story_id, user, require_role="editor")
    sets = []
    params = {"sid": story_id, "lid": layer_id}
    sent = req.model_fields_set
    if "custom_style" in sent:
        sets.append("custom_style = CAST(:cs AS jsonb)")
        params["cs"] = json.dumps(req.custom_style or {})
    if "visible" in sent and req.visible is not None:
        sets.append("visible = :vis")
        params["vis"] = req.visible
    if "opacity" in sent and req.opacity is not None:
        sets.append("opacity = :opa")
        params["opa"] = max(0.0, min(1.0, req.opacity))
    if not sets:
        raise HTTPException(status_code=400, detail="Nessun campo da aggiornare")
    result = await db.execute(
        text(f"UPDATE story_layers SET {', '.join(sets)} WHERE story_id = :sid AND layer_id = :lid RETURNING id"),
        params,
    )
    if not result.fetchone():
        raise HTTPException(status_code=404, detail="Layer non presente in questa storia")
    await db.execute(text("UPDATE stories SET updated_at = NOW() WHERE id = :sid"), {"sid": story_id})
    await db.commit()
    return {"detail": "Layer della storia aggiornato"}


@router.delete("/story/{story_id}/{layer_id}")
async def remove_layer_from_story(story_id: int, layer_id: int, user: dict = Depends(require_editor), db: AsyncSession = Depends(get_db)):
    await require_story_access(db, story_id, user, require_role="editor")
    await db.execute(text("DELETE FROM story_layers WHERE story_id = :sid AND layer_id = :lid"), {"sid": story_id, "lid": layer_id})
    await db.commit()
    return {"detail": "Layer rimosso dalla storia"}


def _default_style(geom_type: str) -> dict:
    styles = {
        "point": {"type": "circle", "paint": {"circle-radius": 6, "circle-color": "#3388ff", "circle-stroke-width": 2, "circle-stroke-color": "#fff"}},
        "line": {"paint": {"line-color": "#3388ff", "line-width": 3}},
        "polygon": {"paint": {"fill-color": "#3388ff", "fill-opacity": 0.4, "fill-outline-color": "#2266cc"}},
    }
    return styles.get(geom_type, styles["point"])
