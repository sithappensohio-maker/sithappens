"""Settings -> photography_studio: the studio's own switches.

(The Photography *page* headline and the portfolio pictures are older and
live under `photography_page` and `photography_gallery`; they are untouched.)
"""
from __future__ import annotations

import re
from datetime import date, datetime
from typing import Any, List, Optional
from zoneinfo import ZoneInfo

from fastapi import HTTPException

from domains.photography import providers

KEY = "photography_studio"
DEFAULT_DELIVERY_DAYS = 14
DEFAULT_EXPIRY_REMINDER_DAYS = 7      # 0 = no reminder
# ShootProof is where the studio's galleries are. Pixieset stays in the starting list so the
# links to galleries delivered before the move can still be edited.
DEFAULT_DOMAINS = ("shootproof.com", "pixieset.com")
DEFAULT_DASHBOARD_URL = "https://studio.shootproof.com/"
_OLD_DASHBOARD_URL = "https://galleries.pixieset.com/"          # the shortcut every studio started with
_OLD_GALLERY_STEP = "Gallery made and checked in Pixieset"      # ...and the checklist step
_GALLERY_STEP = "Gallery made and checked in ShootProof"
DEFAULT_CHECKLIST = (
    "Read the questionnaire",
    "Backdrop and lights set up",
    "Photos copied off the card and backed up",
    "Favourites picked and edited",
    _GALLERY_STEP,
)
MAX_DOMAINS = 10
MAX_CHECKLIST = 20
_DOMAIN = re.compile(r"^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$")


def _ohio_today() -> str:
    return datetime.now(ZoneInfo("America/New_York")).date().isoformat()


def default_settings() -> dict:
    """Saved once, the first time settings are read after this feature
    arrives. `tracking_since` is that day: sessions photographed before it
    were finished the old way, so they never show up as "awaiting editing"
    (see sessions.status_of)."""
    return {
        "dashboard_url": DEFAULT_DASHBOARD_URL,
        "gallery_domains": list(DEFAULT_DOMAINS),
        "default_delivery_days": DEFAULT_DELIVERY_DAYS,
        "checklist": list(DEFAULT_CHECKLIST),
        "expiry_reminder_days": DEFAULT_EXPIRY_REMINDER_DAYS,
        "tracking_since": _ohio_today(),
    }


def _date_or_blank(raw: Any) -> str:
    try:
        return date.fromisoformat(str(raw or "")[:10]).isoformat()
    except ValueError:
        return ""


def _int(value, default: int, low: int, high: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, n))


def clean_domain(raw: Any) -> str:
    """`https://Gallery.Example.com/abc` -> `gallery.example.com`; refused when
    it is not a site name."""
    text = str(raw or "").strip().lower()
    text = re.sub(r"^[a-z]+://", "", text).split("/")[0].split("?")[0].split("#")[0].rstrip(".")
    if not _DOMAIN.match(text):
        raise HTTPException(status_code=400, detail=(
            f"\"{str(raw or '').strip()[:80]}\" is not a website address. Enter just the site, "
            "for example shootproof.com or gallery.yourstudio.com."))
    return text


def clean_domains(raw: Any) -> List[str]:
    out: List[str] = []
    for item in (raw if isinstance(raw, list) else []):
        if not str(item or "").strip():
            continue
        d = clean_domain(item)
        if d not in out:
            out.append(d)
    if len(out) > MAX_DOMAINS:
        raise HTTPException(status_code=400, detail=f"You can list up to {MAX_DOMAINS} gallery sites.")
    out = out or list(DEFAULT_DOMAINS)
    return out + [d for d in providers.BUILT_IN_DOMAINS if d not in out]   # ShootProof is always accepted


def clean_dashboard_url(raw: Any) -> str:
    """The shortcut staff use to open their gallery site: empty, or one https address."""
    url = str(raw or "").strip()
    if not url:
        return ""
    if len(url) > 500 or re.search(r"\s", url) or not url.lower().startswith("https://") or len(url) < 12:
        raise HTTPException(status_code=400, detail="The gallery site shortcut must be a web address that starts with https://")
    return url


def clean_checklist(raw: Any) -> List[str]:
    out: List[str] = []
    for item in (raw if isinstance(raw, list) else []):
        label = re.sub(r"\s+", " ", str(item or "")).strip()[:120]
        if label and label.lower() not in [x.lower() for x in out]:
            out.append(label)
    if len(out) > MAX_CHECKLIST:
        raise HTTPException(status_code=400, detail=f"The checklist can have up to {MAX_CHECKLIST} steps.")
    return out


def config(settings: Optional[dict]) -> dict:
    """The saved settings with every gap filled, safe to read anywhere."""
    saved = (settings or {}).get(KEY)
    saved = saved if isinstance(saved, dict) else {}
    domains = [str(d).strip().lower() for d in (saved.get("gallery_domains") or []) if _DOMAIN.match(str(d).strip().lower())]
    checklist = saved.get("checklist")
    # The studio moved its galleries from Pixieset to ShootProof. Only what the app itself put in
    # the settings is carried over, and only while it is still exactly that: the starting shortcut
    # and the starting checklist step. Anything the owner typed is left as typed.
    shortcut = str(saved.get("dashboard_url") if "dashboard_url" in saved else DEFAULT_DASHBOARD_URL).strip()
    if shortcut == _OLD_DASHBOARD_URL:
        shortcut = DEFAULT_DASHBOARD_URL
    # A ShootProof gallery link is always accepted (providers.BUILT_IN_DOMAINS): a studio whose saved
    # list predates the move would otherwise be refused its own new galleries.
    domains = (domains or list(DEFAULT_DOMAINS))
    domains = domains + [d for d in providers.BUILT_IN_DOMAINS if d not in domains]
    return {
        "dashboard_url": shortcut,
        "gallery_domains": domains,
        "default_delivery_days": _int(saved.get("default_delivery_days"), DEFAULT_DELIVERY_DAYS, 1, 120),
        "checklist": ([_GALLERY_STEP if str(x) == _OLD_GALLERY_STEP else str(x) for x in checklist]
                      if isinstance(checklist, list) else list(DEFAULT_CHECKLIST)),
        "expiry_reminder_days": _int(saved.get("expiry_reminder_days"), DEFAULT_EXPIRY_REMINDER_DAYS, 0, 60),
        "tracking_since": _date_or_blank(saved.get("tracking_since")),
    }


async def live_config(g: dict) -> dict:
    return config(await g["get_settings"]())


async def save(g: dict, body: dict) -> dict:
    """Validate and store. Returns the saved config. `tracking_since` is not
    a setting anyone edits: it keeps the value it was first given."""
    current = config(await g["get_settings"]())   # also makes sure the settings row exists
    cfg = {
        "dashboard_url": clean_dashboard_url(body.get("dashboard_url")),
        "gallery_domains": clean_domains(body.get("gallery_domains")),
        "default_delivery_days": _int(body.get("default_delivery_days"), DEFAULT_DELIVERY_DAYS, 1, 120),
        "checklist": clean_checklist(body.get("checklist")),
        # Not sent (an older screen) = left as it is.
        "expiry_reminder_days": _int(body.get("expiry_reminder_days"), current["expiry_reminder_days"], 0, 60),
        "tracking_since": current["tracking_since"] or _ohio_today(),
    }
    db = g["db"]
    await db.settings.update_one({"id": "global"}, {"$set": {KEY: cfg}})
    return cfg
