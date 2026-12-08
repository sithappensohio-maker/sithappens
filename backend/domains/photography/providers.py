"""Where a customer's gallery lives.

The studio's galleries are on ShootProof. Galleries delivered before the
move are on Pixieset, and stay there: each gallery and each recorded order
remembers which site it belongs to, so an old one is never relabelled.

Today the only thing this app holds is the gallery's web address, pasted in
by staff. Nothing here signs in to a gallery site, reads its pages or stores
its password. (Pixieset publishes no API. ShootProof has one; connecting it
is separate work, and this is the seam for it: a provider that can list
galleries or read orders, with nothing that calls `get()` having to change.)

Which site a link belongs to is read from the link itself (`for_link`), so
staff never have to say.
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

    def __init__(self, key: str, label: str, domains: Iterable[str] = ()):
        self.key, self.label, self.domains = key, label, tuple(domains)

    def owns(self, host: str) -> bool:
        """Whether a web address on `host` is one of this site's."""
        host = str(host or "").lower().rstrip(".")
        return any(host == d or host.endswith("." + d) for d in self.domains)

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


SHOOTPROOF = LinkProvider("shootproof", "ShootProof", ("shootproof.com",))
PIXIESET = LinkProvider("pixieset", "Pixieset", ("pixieset.com",))
_PROVIDERS = {SHOOTPROOF.key: SHOOTPROOF, PIXIESET.key: PIXIESET}
DEFAULT = SHOOTPROOF.key          # what a new gallery or a newly recorded order is, unless it says otherwise
LEGACY = PIXIESET.key             # what a row saved before providers were recorded is
# Gallery links on these sites are always accepted, whatever the owner's own list says.
BUILT_IN_DOMAINS = SHOOTPROOF.domains


def get(key: str = DEFAULT) -> LinkProvider:
    provider = _PROVIDERS.get(key or DEFAULT)
    if provider is None:
        raise _refuse("Unknown gallery provider.")
    return provider


def for_link(url: str) -> LinkProvider:
    """The site a gallery link is on. A link on the owner's own address
    (gallery.yourstudio.com) is the studio's current site."""
    try:
        host = (urlsplit(str(url or "")).hostname or "").lower()
    except ValueError:
        host = ""
    return next((p for p in _PROVIDERS.values() if p.owns(host)), _PROVIDERS[DEFAULT])


def label(key: str) -> str:
    """The site's name for a screen. A row saved before providers were recorded is a Pixieset one."""
    return _PROVIDERS.get(key or LEGACY, _PROVIDERS[LEGACY]).label


def options() -> list:
    """The sites an order can be recorded against, the current one first."""
    return [{"key": p.key, "label": p.label} for p in _PROVIDERS.values()]
