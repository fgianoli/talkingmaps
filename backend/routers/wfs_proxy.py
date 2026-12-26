"""
WFS/WMS Capabilities & Feature Proxy
Extends the WMS proxy with capabilities parsing and WFS support.
"""
from urllib.parse import urlparse, urlencode
from fastapi import APIRouter, HTTPException, Query, Depends
from core.safe_http import fetch_validated, is_public_host, proxied_data_type, PROXY_HEADERS, MAX_PROXY_BYTES
from fastapi.responses import Response
import httpx
import xml.etree.ElementTree as ET
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession
from core.database import get_db
from core.security import get_current_user, get_current_user_optional

router = APIRouter()


import ipaddress
import socket

# Private/internal IP ranges that should never be proxied (SSRF protection)
_BLOCKED_NETWORKS = [
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),  # link-local / cloud metadata
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
]


def _is_private_host(hostname: str) -> bool:
    """Whether a hostname must not be proxied (see core.safe_http.is_public_host).

    The list of private ranges that used to live here missed the unspecified
    address: "0.0.0.0" passed, and connecting to it reaches this very container.
    A name that does not resolve counts as private too.
    """
    return not is_public_host(hostname)


async def _is_host_allowed(url: str, db: AsyncSession = None, user_id: int = None, registered_layers: bool = False) -> bool:
    """Check against static whitelist + user's service catalog. Block private IPs."""
    from routers.wms_proxy import ALLOWED_HOSTS
    try:
        parsed = urlparse(url)
        host = parsed.hostname
        if not host or parsed.scheme not in ("http", "https"):
            return False
        # Block private/internal IPs (SSRF protection)
        if _is_private_host(host):
            return False
        if host in ALLOWED_HOSTS:
            return True
        # Check user's service catalog
        if db and user_id:
            result = await db.execute(
                text("SELECT id FROM service_catalog WHERE owner_id = :uid AND url LIKE :pattern"),
                {"uid": user_id, "pattern": f"%{host}%"}
            )
            if result.fetchone():
                return True
        # A host some author has already registered a WFS layer on. This is what
        # lets a story's readers load that layer: the map fetches it without a
        # token, and most readers have no account to begin with.
        if db and registered_layers:
            result = await db.execute(
                text("""SELECT 1 FROM layers
                        WHERE layer_type = 'wfs' AND source_config->>'url' LIKE :pattern LIMIT 1"""),
                {"pattern": f"%://{host}%"}
            )
            if result.fetchone():
                return True
        return False
    except Exception:
        return False


@router.get("/capabilities")
async def get_capabilities(
    url: str = Query(..., description="Base URL of WMS/WFS service"),
    service: str = Query("WMS", description="Service type: WMS or WFS"),
    user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Fetch GetCapabilities and return parsed layer list as JSON."""
    if not await _is_host_allowed(url, db, user["id"]):
        raise HTTPException(status_code=403, detail="Host non consentito")

    params = {
        "SERVICE": service.upper(),
        "REQUEST": "GetCapabilities",
    }
    if service.upper() == "WFS":
        params["VERSION"] = "2.0.0"

    full_url = f"{url}?{urlencode(params)}" if "?" not in url else f"{url}&{urlencode(params)}"

    try:
        # Redirects are followed by hand so the SSRF guard is re-checked on each hop
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            resp = await fetch_validated(
                client, full_url, lambda u: _is_host_allowed(u, db, user["id"])
            )
            if resp.status_code != 200:
                raise HTTPException(status_code=resp.status_code, detail="Error from service")

            xml_text = resp.text
            layers = _parse_capabilities(xml_text, service.upper())
            return {"service": service.upper(), "url": url, "layers": layers}

    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Timeout from service")
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Connection error: {str(e)}")


def _parse_capabilities(xml_text: str, service_type: str) -> list:
    """Parse WMS or WFS GetCapabilities XML into a list of layer dicts."""
    layers = []
    try:
        root = ET.fromstring(xml_text)
        # Handle namespaces
        ns = {}
        for attr, value in root.attrib.items():
            if attr.startswith('{'):
                continue
        # Extract default namespace
        tag = root.tag
        if tag.startswith('{'):
            default_ns = tag[1:tag.index('}')]
            ns['ns'] = default_ns

        if service_type == "WMS":
            # Find all Layer elements with a Name child
            for layer_el in root.iter():
                if layer_el.tag.endswith('}Layer') or layer_el.tag == 'Layer':
                    name_el = None
                    title_el = None
                    abstract_el = None
                    for child in layer_el:
                        tag_local = child.tag.split('}')[-1] if '}' in child.tag else child.tag
                        if tag_local == 'Name':
                            name_el = child
                        elif tag_local == 'Title':
                            title_el = child
                        elif tag_local == 'Abstract':
                            abstract_el = child
                    if name_el is not None and name_el.text:
                        layers.append({
                            "name": name_el.text,
                            "title": title_el.text if title_el is not None else name_el.text,
                            "abstract": abstract_el.text if abstract_el is not None else "",
                        })
        elif service_type == "WFS":
            for ft_el in root.iter():
                tag_local = ft_el.tag.split('}')[-1] if '}' in ft_el.tag else ft_el.tag
                if tag_local == 'FeatureType':
                    name_el = None
                    title_el = None
                    abstract_el = None
                    for child in ft_el:
                        child_tag = child.tag.split('}')[-1] if '}' in child.tag else child.tag
                        if child_tag == 'Name':
                            name_el = child
                        elif child_tag == 'Title':
                            title_el = child
                        elif child_tag == 'Abstract':
                            abstract_el = child
                    if name_el is not None and name_el.text:
                        layers.append({
                            "name": name_el.text,
                            "title": title_el.text if title_el is not None else name_el.text,
                            "abstract": abstract_el.text if abstract_el is not None else "",
                        })
    except ET.ParseError:
        pass
    return layers


@router.get("/features")
async def get_features(
    url: str = Query(..., description="Base URL of WFS service"),
    type_name: str = Query(..., description="Feature type name"),
    max_features: int = Query(1000, description="Max features to return"),
    srs: str = Query("EPSG:4326", description="Output SRS"),
    user: dict | None = Depends(get_current_user_optional),
    db: AsyncSession = Depends(get_db),
):
    """Proxy WFS GetFeature, return GeoJSON.

    No login required: MapLibre fetches a layer's source by URL and sends no
    Authorization header, so with a mandatory login a WFS layer never loaded — not
    in the editor and not for readers. The host check is what guards this route.
    """
    user_id = user["id"] if user else None
    max_features = max(1, min(max_features, 10000))
    if not await _is_host_allowed(url, db, user_id, registered_layers=True):
        raise HTTPException(status_code=403, detail="Host non consentito")

    params = {
        "SERVICE": "WFS",
        "REQUEST": "GetFeature",
        "VERSION": "2.0.0",
        "TYPENAMES": type_name,
        "COUNT": str(max_features),
        "SRSNAME": srs,
        "OUTPUTFORMAT": "application/json",
    }

    full_url = f"{url}?{urlencode(params)}" if "?" not in url else f"{url}&{urlencode(params)}"

    try:
        async with httpx.AsyncClient(timeout=60, follow_redirects=False) as client:
            resp = await fetch_validated(
                client, full_url, lambda u: _is_host_allowed(u, db, user_id, registered_layers=True)
            )
            if len(resp.content) > MAX_PROXY_BYTES:
                raise HTTPException(status_code=502, detail="Risposta del servizio remoto troppo grande")
            # Never the remote server's own content type: see proxied_data_type
            return Response(
                content=resp.content,
                media_type=proxied_data_type(resp.headers.get("content-type")),
                headers={"Cache-Control": "public, max-age=3600", **PROXY_HEADERS},
            )
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="Timeout from WFS service")
    except httpx.RequestError as e:
        raise HTTPException(status_code=502, detail=f"Connection error: {str(e)}")
