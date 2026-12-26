"""
CKAN Data Import – fetch datasets from CKAN open data portals.
Inspired by https://github.com/ondata/ckan-mcp-server
Allows users to search and import tabular/geographic data from CKAN instances.
"""
import json
from urllib.parse import urlparse
from fastapi import APIRouter, Depends, HTTPException, Query
import httpx
from core.security import get_current_user, require_editor
from core.safe_http import fetch_validated, is_public_http_url

router = APIRouter()


def _is_safe_url(url: str) -> bool:
    """Block SSRF: only http(s) URLs whose host is on the public internet."""
    return is_public_http_url(url)


# How much of a remote resource is read into memory before giving up
MAX_RESOURCE_BYTES = 60 * 1024 * 1024


def _check_size(resp) -> None:
    if len(resp.content) > MAX_RESOURCE_BYTES:
        raise HTTPException(status_code=502, detail="La risorsa è troppo grande per essere importata")


# Well-known CKAN portals. Each URL is the CKAN root, i.e. the prefix that answers
# /api/3/action/package_search — dati.gov.it serves its catalogue under /opendata,
# not at the domain root, and pointing at the root only returns the HTML site.
KNOWN_PORTALS = {
    "dati.gov.it": "https://dati.gov.it/opendata",
    "dati.toscana.it": "https://dati.toscana.it",
    "dati.emilia-romagna.it": "https://dati.emilia-romagna.it",
    "dati.trentino.it": "https://dati.trentino.it",
}


def _reproject_geojson(geojson: dict) -> dict:
    """Bring a FeatureCollection to EPSG:4326 if it declares another CRS.

    Italian portals routinely publish in EPSG:3003 or 32632. MapLibre expects
    lon/lat, so importing one of those without transforming produced a layer whose
    features sat far outside the world and rendered nowhere — with nothing to say
    why. Shapefile upload already reprojects; this brings CKAN import in line.
    """
    crs = geojson.get("crs")
    if not isinstance(crs, dict):
        return geojson  # no declaration means WGS84 per the GeoJSON spec

    name = str(crs.get("properties", {}).get("name", ""))
    if not name or "4326" in name or "CRS84" in name.upper():
        return geojson

    try:
        from fiona.transform import transform_geom
    except ImportError:  # pragma: no cover - dependency is declared
        return geojson

    # "urn:ogc:def:crs:EPSG::3003" -> "EPSG:3003"
    code = name.rsplit(":", 1)[-1]
    if not code.isdigit():
        return geojson
    src_crs = f"EPSG:{code}"

    reprojected = []
    for feature in geojson.get("features", []):
        geom = feature.get("geometry")
        if not geom:
            continue
        try:
            feature = {**feature, "geometry": dict(transform_geom(src_crs, "EPSG:4326", geom))}
        except Exception:
            continue  # drop what cannot be placed rather than putting it in the sea
        reprojected.append(feature)

    if not reprojected:
        raise HTTPException(
            status_code=502,
            detail=f"Nessuna geometria convertibile da {src_crs} a WGS84.",
        )

    out = {k: v for k, v in geojson.items() if k != "crs"}
    out["features"] = reprojected
    return out


def _parse_ckan_response(resp, portal_url: str) -> dict:
    """Turn a CKAN reply into a dict, or explain why it is not one.

    Anything that is not a working CKAN endpoint — a redirect to an HTML site, a
    404 page, a maintenance notice — used to reach resp.json() and raise, which the
    caller surfaced as a bare 500 with nothing for the user to act on.
    """
    if resp.status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=f"Il portale ha risposto {resp.status_code}. Verifica che l'URL sia la radice CKAN (quella che espone /api/3/action).",
        )
    try:
        data = resp.json()
    except ValueError:
        content_type = resp.headers.get("content-type", "sconosciuto")
        raise HTTPException(
            status_code=502,
            detail=f"{portal_url} non ha risposto in JSON ({content_type}): non sembra un portale CKAN.",
        )
    if not isinstance(data, dict):
        raise HTTPException(status_code=502, detail="Risposta inattesa dal portale CKAN")
    return data


@router.get("/portals")
async def list_portals():
    """List known CKAN portals."""
    return [{"id": k, "url": v} for k, v in KNOWN_PORTALS.items()]


@router.get("/search")
async def search_datasets(
    portal_url: str = Query(..., description="Base URL del portale CKAN"),
    q: str = Query("", description="Query di ricerca"),
    rows: int = Query(20, ge=1, le=100),
    start: int = Query(0, ge=0),
    format_filter: str | None = Query(None, description="Filtra per formato (csv, geojson, json, shp)"),
    user: dict = Depends(get_current_user),
):
    """Search datasets on a CKAN portal."""
    if not _is_safe_url(portal_url):
        raise HTTPException(status_code=400, detail="URL non consentito (indirizzo privato o non valido)")
    api_url = f"{portal_url.rstrip('/')}/api/3/action/package_search"
    params = {"q": q, "rows": rows, "start": start}
    if format_filter:
        params["fq"] = f"res_format:{format_filter.upper()}"

    try:
        async with httpx.AsyncClient(timeout=15, follow_redirects=False) as client:
            resp = await fetch_validated(client, api_url, _is_safe_url, params=params)
            data = _parse_ckan_response(resp, portal_url)
            if not data.get("success"):
                raise HTTPException(status_code=502, detail="Il portale ha rifiutato la ricerca")
            result = data.get("result", {})
            return {
                "count": result.get("count", 0),
                "datasets": [
                    {
                        "id": ds.get("id"),
                        "title": ds.get("title"),
                        "notes": ds.get("notes", "")[:200],
                        "organization": ds.get("organization", {}).get("title", ""),
                        "resources": [
                            {
                                "id": r.get("id"),
                                "name": r.get("name"),
                                "format": r.get("format", "").upper(),
                                "url": r.get("url"),
                                "size": r.get("size"),
                                "last_modified": r.get("last_modified"),
                            }
                            for r in ds.get("resources", [])
                            if r.get("format", "").upper() in ("CSV", "GEOJSON", "JSON", "SHP", "KML", "XLSX", "ODS", "WMS", "WFS")
                        ],
                    }
                    for ds in result.get("results", [])
                ],
            }
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Errore connessione al portale: {str(e)}")


@router.get("/resource")
async def get_resource(
    url: str = Query(..., description="URL della risorsa CKAN"),
    user: dict = Depends(get_current_user),
):
    """Fetch a CKAN resource (CSV, GeoJSON) and return its content."""
    if not _is_safe_url(url):
        raise HTTPException(status_code=400, detail="URL non consentito (indirizzo privato o non valido)")
    try:
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(client, url, _is_safe_url)
            _check_size(resp)
            if resp.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail=f"La risorsa ha risposto {resp.status_code}. Il link del portale potrebbe essere scaduto.",
                )
            content_type = resp.headers.get("content-type", "")

            # GeoJSON. Portals are unreliable about content-type, so try to parse
            # anything that is not obviously CSV and fall back on the raw text.
            looks_json = "json" in content_type or url.endswith((".geojson", ".json"))
            looks_csv = "csv" in content_type or url.endswith(".csv")
            if looks_json or not looks_csv:
                try:
                    return resp.json()
                except ValueError:
                    if looks_json:
                        raise HTTPException(
                            status_code=502,
                            detail=f"La risorsa si dichiara JSON ({content_type}) ma non lo è.",
                        )

            # CSV - parse to JSON
            if "csv" in content_type or url.endswith(".csv"):
                text = resp.text
                lines = text.strip().split("\n")
                if not lines:
                    return {"columns": [], "rows": []}

                # Detect separator
                sep = ";" if lines[0].count(";") > lines[0].count(",") else ","
                headers = [h.strip().strip('"') for h in lines[0].split(sep)]
                rows = []
                for line in lines[1:]:
                    vals = [v.strip().strip('"') for v in line.split(sep)]
                    if len(vals) == len(headers):
                        rows.append(dict(zip(headers, vals)))

                return {
                    "columns": headers,
                    "rows": rows[:5000],  # Limit for safety
                    "total": len(rows),
                }

            # Other - return raw text
            return {"content": resp.text[:100000], "content_type": content_type}

    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Errore fetch risorsa: {str(e)}")


async def _resolve_ogc_service(url: str, fmt: str, requested: str) -> tuple[str, str]:
    """Turn a WMS/WFS resource URL into (service base URL, layer or feature type).

    The layer comes, in order, from what the caller asked for, from the URL's own
    layers / typeName parameter, or from the first entry of the capabilities.
    """
    from urllib.parse import parse_qsl, urlencode
    from routers.wfs_proxy import _parse_capabilities

    parsed = urlparse(url)
    pairs = parse_qsl(parsed.query, keep_blank_values=True)
    lowered = {k.lower(): v for k, v in pairs}
    # Keep only the parameters that are part of the address (a MapServer "map=",
    # say); the request itself is rebuilt by whoever uses the layer
    ogc_params = {"service", "request", "version", "layers", "typename", "typenames", "styles", "format",
                  "outputformat", "srs", "crs", "srsname", "bbox", "width", "height", "transparent", "count",
                  "maxfeatures"}
    kept = [(k, v) for k, v in pairs if k.lower() not in ogc_params]
    base_url = parsed._replace(query=urlencode(kept), fragment="").geturl()

    layer = (requested or "").strip()
    if not layer:
        layer = (lowered.get("typenames") or lowered.get("typename") or "") if fmt == "WFS" else lowered.get("layers", "")
        layer = layer.split(",")[0].strip()
    if layer:
        return base_url, layer

    caps = {"SERVICE": fmt, "REQUEST": "GetCapabilities"}
    caps_url = base_url + ("&" if "?" in base_url else "?") + urlencode(caps)
    try:
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(client, caps_url, _is_safe_url)
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Il servizio {fmt} non risponde: {e}")
    if resp.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Il servizio {fmt} ha risposto {resp.status_code}")
    available = _parse_capabilities(resp.text, fmt)
    if not available:
        raise HTTPException(status_code=422, detail=f"Il servizio {fmt} non elenca nessun layer")
    return base_url, available[0]["name"]


@router.post("/import-as-layer")
async def import_as_layer(
    body: dict,
    # Creating a layer is an editor's action here as everywhere else; this one
    # route let a read-only account do it
    user: dict = Depends(require_editor),
):
    """
    Import a CKAN resource directly as a TalkingMaps layer.
    Body: { url, name, format }
    For GeoJSON: creates a geojson layer
    For CSV with lat/lon: creates a geojson layer from tabular data
    For WMS: creates a wms layer
    """
    from sqlalchemy import text as sql_text
    from core.database import AsyncSessionLocal

    url = body.get("url")
    name = body.get("name", "CKAN Import")
    fmt = body.get("format", "").upper()
    lat_field = body.get("lat_field")
    lon_field = body.get("lon_field")

    if not url:
        raise HTTPException(status_code=400, detail="URL risorsa mancante")
    if not _is_safe_url(url):
        raise HTTPException(status_code=400, detail="URL non consentito (indirizzo privato o non valido)")

    async with AsyncSessionLocal() as db:
        if fmt in ("WMS", "WFS"):
            # A portal lists an OGC service by the address of its capabilities
            # document, query string and all, and says nothing about which layer
            # to draw. Both used to be stored as they came, as a WMS layer with no
            # layer name — and a WFS as a WMS too — so neither could ever render.
            base_url, layer_name = await _resolve_ogc_service(url, fmt, body.get("layers") or "")
            if fmt == "WFS":
                layer_type = "wfs"
                source = {"url": base_url, "typeName": layer_name, "maxFeatures": 2000}
                style = {"type": "circle", "paint": {"circle-radius": 5, "circle-color": "#4f6df5",
                                                    "circle-stroke-width": 1, "circle-stroke-color": "#ffffff"}}
            else:
                layer_type = "wms"
                source = {"url": base_url, "layers": layer_name}
                style = {}
            result = await db.execute(sql_text(
                """INSERT INTO layers (name, layer_type, source_config, style_config, owner_id, public)
                   VALUES (:name, :lt, CAST(:src AS jsonb), CAST(:style AS jsonb), :owner, FALSE) RETURNING id"""
            ), {"name": name, "lt": layer_type, "src": json.dumps(source), "style": json.dumps(style), "owner": user["id"]})
            layer_id = result.fetchone()[0]
            await db.commit()
            return {"id": layer_id, "type": layer_type, "layer": layer_name}

        # Fetch the data
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(client, url, _is_safe_url)
            _check_size(resp)
            if resp.status_code >= 400:
                raise HTTPException(
                    status_code=502,
                    detail=f"La risorsa ha risposto {resp.status_code}. Il link del portale potrebbe essere scaduto.",
                )
            content = resp.text

        if fmt == "GEOJSON" or "geojson" in url.lower():
            try:
                geojson = json.loads(content)
            except ValueError:
                raise HTTPException(status_code=502, detail="La risorsa non contiene GeoJSON valido")
            if not isinstance(geojson, dict) or "features" not in geojson:
                raise HTTPException(
                    status_code=502,
                    detail="Il GeoJSON non contiene una FeatureCollection: non può diventare un layer.",
                )
            geojson = _reproject_geojson(geojson)
        elif fmt == "CSV" and lat_field and lon_field:
            # Convert CSV to GeoJSON
            lines = content.strip().split("\n")
            sep = ";" if lines[0].count(";") > lines[0].count(",") else ","
            headers = [h.strip().strip('"') for h in lines[0].split(sep)]
            features = []
            for line in lines[1:]:
                vals = [v.strip().strip('"') for v in line.split(sep)]
                if len(vals) != len(headers):
                    continue
                row = dict(zip(headers, vals))
                try:
                    lat = float(row.get(lat_field, 0))
                    lon = float(row.get(lon_field, 0))
                    if lat and lon:
                        features.append({
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [lon, lat]},
                            "properties": {k: v for k, v in row.items() if k not in (lat_field, lon_field)},
                        })
                except ValueError:
                    continue
            geojson = {"type": "FeatureCollection", "features": features}
        else:
            raise HTTPException(status_code=400, detail=f"Formato {fmt} non supportato per import diretto. Usa GeoJSON o CSV con coordinate.")

        # Save GeoJSON to filesystem and create layer
        import uuid, os, aiofiles
        from core.config import settings

        filename = f"{uuid.uuid4().hex}.geojson"
        filepath = os.path.join(settings.UPLOAD_DIR, "layers", filename)
        os.makedirs(os.path.dirname(filepath), exist_ok=True)
        geojson_text = json.dumps(geojson)
        from core.database import AsyncSessionSystem
        from core.quota import check_quota, add_usage
        async with AsyncSessionSystem() as system_db:
            size = len(geojson_text.encode("utf-8"))
            await check_quota(system_db, user["id"], size)
            async with aiofiles.open(filepath, "w", encoding="utf-8") as f:
                await f.write(geojson_text)
            await add_usage(system_db, user["id"], size)

        # Detect geometry type
        geom_type = "point"
        if geojson.get("features"):
            first = next((f.get("geometry") for f in geojson["features"] if isinstance(f, dict) and f.get("geometry")), None) or {}
            gt = str(first.get("type") or "").lower()
            if "polygon" in gt:
                geom_type = "polygon"
            elif "line" in gt:
                geom_type = "line"

        result = await db.execute(sql_text(
            """INSERT INTO layers (name, layer_type, source_config, style_config, owner_id, public)
               VALUES (:name, 'geojson', CAST(:src AS jsonb), CAST(:style AS jsonb), :owner, FALSE) RETURNING id"""
        ), {
            "name": name,
            "src": json.dumps({"url": f"/uploads/layers/{filename}", "type": "geojson"}),
            "style": json.dumps(_default_style(geom_type)),
            "owner": user["id"],
        })
        layer_id = result.fetchone()[0]
        await db.commit()
        return {"id": layer_id, "type": "geojson", "features": len(geojson.get("features", []))}


def _default_style(geom_type: str) -> dict:
    styles = {
        "point": {"type": "circle", "paint": {"circle-radius": 6, "circle-color": "#3388ff", "circle-stroke-width": 2, "circle-stroke-color": "#fff"}},
        "line": {"paint": {"line-color": "#3388ff", "line-width": 3}},
        "polygon": {"paint": {"fill-color": "#3388ff", "fill-opacity": 0.4, "fill-outline-color": "#2266cc"}},
    }
    return styles.get(geom_type, styles["point"])
