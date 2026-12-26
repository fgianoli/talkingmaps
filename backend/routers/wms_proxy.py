"""
WMS Proxy - ported from anncsu-tool wms_proxy.py.
Proxies WMS requests to whitelisted servers, handling CORS and reprojection.
"""
from urllib.parse import urlparse, urlencode, parse_qs
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db
from core.safe_http import (
    fetch_validated, is_public_host, proxied_image_type, PROXY_HEADERS, MAX_PROXY_BYTES,
)
from fastapi.responses import Response
import httpx

router = APIRouter()

# Whitelist of allowed WMS hosts
ALLOWED_HOSTS = [
    "wms.cartografia.agenziaentrate.gov.it",
    "www.pcn.minambiente.it",
    "geoserver.studiogis.eu",
    "idt2-geoserver.regione.veneto.it",
    "wms.qgiscloud.com",
    "tile.openstreetmap.org",
    "server.arcgisonline.com",
    "basemaps.cartocdn.com",
    "tiles.stadiamaps.com",
    "mt0.google.com",
    "mt1.google.com",
    "a.tile.opentopomap.org",
    "b.tile.opentopomap.org",
    "c.tile.opentopomap.org",
]


def _is_host_allowed(url: str) -> bool:
    try:
        parsed = urlparse(url)
        return parsed.hostname in ALLOWED_HOSTS
    except Exception:
        return False


async def _registered_wms_hosts(db: AsyncSession) -> set:
    """Hosts of the WMS layers and WMS basemaps authors have added.

    The fixed list above covers a handful of public servers. A WMS imported from
    an open-data portal, or typed in by an author, lives somewhere else: its
    layer was created and then every tile was refused here. Registering a layer
    needs an editor account, so this set is the servers editors have vouched for.
    """
    hosts = set()
    try:
        rows = await db.execute(text("SELECT source_config->>'url' FROM layers WHERE layer_type = 'wms'"))
        for (layer_url,) in rows.fetchall():
            host = urlparse(layer_url or "").hostname
            if host:
                hosts.add(host)
    except Exception:
        pass
    return hosts


def _image_response(resp) -> Response:
    """Pass a map image through, and nothing else.

    The remote content type used to be copied as it came. An editor could
    register a "WMS" on a server of their own, and this route then served that
    server's HTML — script included — from this site's address to anyone who
    followed a link, signed in or not.
    """
    media_type = proxied_image_type(resp.headers.get("content-type"))
    if media_type is None:
        raise HTTPException(status_code=502, detail="Il server remoto non ha restituito un'immagine")
    if len(resp.content) > MAX_PROXY_BYTES:
        raise HTTPException(status_code=502, detail="Risposta del server remoto troppo grande")
    return Response(
        content=resp.content,
        media_type=media_type,
        headers={"Cache-Control": "public, max-age=86400", **PROXY_HEADERS},
    )


@router.get("/tile")
async def proxy_tile(
    url: str = Query(..., description="URL del servizio WMS/tile"),
    db: AsyncSession = Depends(get_db),
):

    registered = None

    async def allowed(candidate: str) -> bool:
        nonlocal registered
        if _is_host_allowed(candidate):
            return True
        host = urlparse(candidate).hostname
        if not host or urlparse(candidate).scheme not in ("http", "https") or not is_public_host(host):
            return False
        if registered is None:
            registered = await _registered_wms_hosts(db)
        return host in registered

    if not await allowed(url):
        raise HTTPException(status_code=403, detail="Host non consentito")

    try:
        # Redirects are followed by hand so the allow-list is re-checked on each hop
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(client, url, allowed)
            if resp.status_code != 200:
                raise HTTPException(status_code=resp.status_code, detail="Errore dal server WMS")
            return _image_response(resp)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Timeout dal server WMS")
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Errore di connessione: {str(e)}")


@router.get("/wms")
async def proxy_wms(
    url: str = Query(..., description="Base URL del servizio WMS"),
    service: str = "WMS",
    request: str = "GetMap",
    layers: str = "",
    styles: str = "",
    format: str = "image/png",
    transparent: str = "true",
    version: str = "1.1.1",
    width: int = 256,
    height: int = 256,
    srs: str = "EPSG:3857",
    bbox: str = "",
):
    """Proxy WMS GetMap requests with parameter normalization."""
    if not _is_host_allowed(url):
        raise HTTPException(status_code=403, detail="Host non consentito")

    params = {
        "SERVICE": service,
        "REQUEST": request,
        "LAYERS": layers,
        "STYLES": styles,
        "FORMAT": format,
        "TRANSPARENT": transparent,
        "VERSION": version,
        "WIDTH": str(width),
        "HEIGHT": str(height),
    }

    # Handle SRS vs CRS based on WMS version
    if version >= "1.3.0":
        params["CRS"] = srs
    else:
        params["SRS"] = srs
    params["BBOX"] = bbox

    full_url = f"{url}?{urlencode(params)}"

    try:
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(client, full_url, _is_host_allowed)
            return _image_response(resp)
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Timeout dal server WMS")
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Errore di connessione: {str(e)}")
