"""Where a customer's gallery lives.

Pixieset publishes no API, no sign-in for other apps and no notifications
(checked 2026-12-06), so the only thing this app holds is the gallery's web
address, pasted in by staff. Nothing here signs in to Pixieset, reads its
pages or stores its password.

A provider is the seam for that to change: if Pixieset releases an API, a
second provider can list collections or read orders, and nothing that calls
`get()` has to change.
"""
from __future__ import annotations

import re
from typing import Iterable
from urllib.parse import urlsplit, urlunsplit

from fastapi import HTTPException

MAX_LINK = 600
_HOST = re.compile(r"^[a-z0-9.-]+$")


def _refuse(detail: str) -> HTTPException:
    return HTTPException(status_code=400, detail=detail)


class LinkProvider:
    """A gallery we only know by its link."""

    # What the provider can do for us. A link can only be opened.
    can_list_galleries = False
    can_read_orders = False

    def __init__(self, key: str, label: str):
        self.key, self.label = key, label

    def clean_link(self, raw, allowed_domains: Iterable[str]) -> str:
        """The gallery's address, checked: https, no sign-in details, and on
        one of the owner's gallery sites (or a part of one). Anything else is
        refused with a sentence staff can act on."""
        url = str(raw or "").strip()
        if not url:
            raise _refuse("Paste the gallery's link.")
        if len(url) > MAX_LINK or re.search(r"[\s\\\x00-\x1f\x7f]", url):
            raise _refuse("That doesn't look like a gallery link. Copy it from your browser's address bar and paste it again.")
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            raise _refuse("That doesn't look like a gallery link. Copy it from your browser's address bar and paste it again.")
        if parts.scheme.lower() != "https":
            raise _refuse("The gallery link must start with https://")
        host = (parts.hostname or "").lower().rstrip(".")
        if "@" in parts.netloc or not host or not _HOST.match(host) or port not in (None, 443):
            raise _refuse("That doesn't look like a gallery link. Copy it from your browser's address bar and paste it again.")
        allowed = [d for d in allowed_domains if d]
        if not any(host == d or host.endswith("." + d) for d in allowed):
            raise _refuse(
                f"That link is not on one of your gallery sites ({', '.join(allowed) or 'none set'}). "
                "If your galleries moved to a new address, add it in Photography settings first.")
        # The port and the #fragment are dropped: neither is part of where the gallery is.
        return urlunsplit(("https", host, parts.path or "/", parts.query, ""))


PIXIESET = LinkProvider("pixieset", "Pixieset")
_PROVIDERS = {PIXIESET.key: PIXIESET}
DEFAULT = PIXIESET.key


def get(key: str = DEFAULT) -> LinkProvider:
    provider = _PROVIDERS.get(key or DEFAULT)
    if provider is None:
        raise _refuse("Unknown gallery provider.")
    return provider
