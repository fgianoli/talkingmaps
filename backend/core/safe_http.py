"""Redirect-aware fetching for the service proxies.

httpx's ``follow_redirects=True`` re-issues the request against the new target
without asking anyone whether *that* target is allowed. An allow-listed host can
therefore answer ``302 Location: http://169.254.169.254/...`` and walk the proxy
straight past the SSRF guard that was checked once, up front.

``fetch_validated`` follows redirects itself and re-runs the caller's validator
on every hop, so the guard applies to the URL actually requested.
"""

import ipaddress
import re
import socket
from urllib.parse import urlparse

import httpx
from fastapi import HTTPException

# Carrier-grade NAT space: not "private" for the ipaddress module, but internal
_EXTRA_BLOCKED = [ipaddress.ip_network("100.64.0.0/10")]


def is_public_address(value: str) -> bool:
    """Whether an IP address is one a proxy may talk to.

    Everything that is not plainly on the public internet is refused: private and
    loopback ranges, link-local (cloud metadata lives there), reserved and
    multicast space, and the unspecified address — "0.0.0.0" is not private, yet
    connecting to it reaches the local machine.
    """
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return False
    # An IPv4 address written as IPv6 is judged as the IPv4 address it is
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved
            or ip.is_multicast or ip.is_unspecified):
        return False
    return not any(ip in net for net in _EXTRA_BLOCKED)


def is_public_host(hostname: str | None) -> bool:
    """Whether every address a hostname resolves to is public.

    A name that does not resolve is refused too: there is nothing to fetch, and
    answering "allowed" for it only moves the failure further down.
    """
    if not hostname:
        return False
    try:
        infos = socket.getaddrinfo(hostname, None, socket.AF_UNSPEC, socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, ValueError):
        return False
    return bool(infos) and all(is_public_address(info[4][0]) for info in infos)


def is_public_http_url(url: str) -> bool:
    """http(s) URL whose host is public. The guard for user-supplied addresses."""
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and is_public_host(parsed.hostname)


_LANG_CODE = re.compile(r"[a-z]{2,3}(-[a-z]{2,8})?")


def is_language_code(value: str | None) -> bool:
    """A bare language code. Wikipedia's becomes part of a hostname, so anything
    else there is a way to send the request to another host."""
    return bool(value) and _LANG_CODE.fullmatch(value) is not None

MAX_REDIRECTS = 3

# A proxied answer is served from this site's own address. Whatever the remote
# server says it is, the browser must never treat it as one of our pages.
PROXY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Access-Control-Allow-Origin": "*",
}
MAX_PROXY_BYTES = 30 * 1024 * 1024


def proxied_image_type(content_type: str | None) -> str | None:
    """The type to answer with for a proxied map image, or None if it is not one.

    SVG is left out on purpose: it is a document that can carry script.
    """
    kind = (content_type or "").split(";")[0].strip().lower()
    if kind in ("image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/tiff", "image/avif"):
        return kind
    return None


def proxied_data_type(content_type: str | None) -> str:
    """The type to answer with for proxied feature data.

    JSON stays JSON. Anything else — GML, an XML error report, an HTML error page
    — goes out as plain text: still readable by a client that asked for it, and
    not something a browser renders or runs.
    """
    kind = (content_type or "").split(";")[0].strip().lower()
    if "json" in kind:
        return "application/json"
    return "text/plain; charset=utf-8"
_REDIRECT_STATUSES = (301, 302, 303, 307, 308)


async def fetch_validated(client: httpx.AsyncClient, url: str, validator, **kwargs):
    """GET ``url``, following redirects only to targets ``validator`` accepts.

    The client must be built with ``follow_redirects=False``; this walks the chain.
    ``validator`` takes a URL and returns a bool, or an awaitable of one.
    """
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        allowed = validator(current)
        if hasattr(allowed, "__await__"):
            allowed = await allowed
        if not allowed:
            raise HTTPException(status_code=403, detail="Host non consentito")

        resp = await client.get(current, **kwargs)
        if resp.status_code not in _REDIRECT_STATUSES:
            return resp

        location = resp.headers.get("location")
        if not location:
            return resp
        # Resolve relative redirects against the URL we actually requested
        current = str(httpx.URL(current).join(location))

    raise HTTPException(status_code=502, detail="Troppi redirect dal servizio remoto")
