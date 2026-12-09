"""May Sit Happens use this customer's dog photos in its marketing and on
social media? Asked at events, Photo Specials and their photo orders. (Studio
sessions ask the same in their questionnaire, domains/photography/questionnaire.)

Always optional and never assumed. A customer's form only records a yes when
the box was ticked; staff can record a yes or a no (someone changes their
mind). Every answer keeps who gave it, when, and the exact words agreed to,
so a later change to the wording never rewrites what someone said yes to.

The words are also in frontend/src/lib/photoUse.js; a test keeps them the same.
"""
from typing import Any, Optional

EVENT_TEXT = "Sit Happens may use photos of my dog(s) from this event in its marketing and on social media."
SPECIAL_TEXT = "Sit Happens may use photos of my dog(s) from this photo session in its marketing and on social media."
TEXTS = {"event": EVENT_TEXT, "special": SPECIAL_TEXT}


def record(given: bool, *, kind: str, by_role: str, by_name: str, at: str) -> dict:
    """One answer, as stored on a registration, reservation or photo order.
    `by_role` is "customer" (their own form) or "staff"."""
    return {"given": bool(given), "at": at, "by_role": by_role, "by_name": (by_name or "").strip()[:120],
            "text": TEXTS[kind]}


def given(raw: Any) -> bool:
    """Did they say yes? Anything but a recorded yes is a no."""
    return isinstance(raw, dict) and raw.get("given") is True


def staff_name(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("name") or u.get("display_name") or u.get("email") or ""
