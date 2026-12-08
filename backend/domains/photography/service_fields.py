"""What a photography service carries beyond an ordinary service.

Stored as `services.photo`. A service with no `photo` block behaves exactly
as it always has, so every existing photography service (and the Photo
Specials' Portrait Session) is unchanged until the owner fills one in.

The block is only written when a save sends it. The older Services screen
knows nothing about these fields, and saving a service from there must not
blank them (audit #3: a form that doesn't know a field must not overwrite it).
"""
from __future__ import annotations

from datetime import date
from typing import Literal, Optional, Tuple

from fastapi import HTTPException
from pydantic import BaseModel, Field

from domains.bookings.blocks import pretty_date

SessionKind = Literal["studio", "seasonal", "puppy", "birthday", "multi_pet", "mini", "outdoor", "event", "custom",
                      "action", "people", "senior", "graduation"]
PAY_ONLINE, PAY_AT_SESSION = "online", "at_session"
KIND_LABELS = {
    "studio": "Studio portraits", "seasonal": "Seasonal portraits", "puppy": "Puppy portraits",
    "birthday": "Birthday portraits", "multi_pet": "Multiple-pet portraits", "mini": "Holiday mini session",
    "outdoor": "Outdoor photography", "event": "Special photography event", "custom": "Custom session",
    "action": "Action portraits", "people": "People & pets", "senior": "Senior pets", "graduation": "Graduation portraits",
}

# The groups the Photography pages list session types under, in the order
# they are shown. A session type saved before categories existed (or saved
# with none) is placed by its kind, so nothing has to be edited to appear in
# the right group.
Category = Literal["studio", "outdoor_action", "special_memories"]
CATEGORIES = (("studio", "Studio Portraits"), ("outdoor_action", "Outdoor & Action"), ("special_memories", "Special Memories"))
_CATEGORY_KEYS = tuple(key for key, _label in CATEGORIES)
_CATEGORY_OF_KIND = {"outdoor": "outdoor_action", "action": "outdoor_action", "birthday": "special_memories",
                     "seasonal": "special_memories", "mini": "special_memories", "event": "special_memories",
                     "senior": "special_memories", "graduation": "special_memories"}

ANYONE, GRADUATES = "anyone", "training_graduates"
GRADUATES_NOTE = "For dogs who have completed a Sit Happens training program."


class PhotoServiceIn(BaseModel):
    session_kind: SessionKind = "studio"
    # How many pets the base price covers, the most one session takes, and
    # what each pet past the covered number adds.
    included_pets: int = Field(default=1, ge=1, le=10)
    max_pets: int = Field(default=1, ge=1, le=10)
    extra_pet_fee: float = Field(default=0.0, ge=0, le=10000)
    # Time kept clear around the session for setting up and cleaning up.
    buffer_before_minutes: int = Field(default=0, ge=0, le=120)
    buffer_after_minutes: int = Field(default=0, ge=0, le=120)
    location: str = Field(default="", max_length=160)
    # Days from the session to the gallery. Empty = the studio's usual number.
    gallery_delivery_days: Optional[int] = Field(default=None, ge=1, le=120)
    cancellation_policy: str = Field(default="", max_length=1500)
    prep_instructions: str = Field(default="", max_length=2000)
    # What this session's fee includes beyond the session itself (say, "3
    # digital images"). Empty = the standard notice: images and prints are
    # sold separately.
    fee_includes: str = Field(default="", max_length=300)
    # When the session fee is paid: "online" = a client pays to book (the time is
    # held for a few minutes while they do); "at_session" = taken when they arrive.
    pay_when: Literal["online", "at_session"] = "online"
    # "private" = staff can book it; clients are not offered it.
    visibility: Literal["public", "private"] = "public"
    # A seasonal session type: the first and last day a client can book a
    # session ON (either may be empty). Staff can still book outside them.
    available_from: Optional[str] = Field(default=None, max_length=10)
    available_until: Optional[str] = Field(default=None, max_length=10)
    # Changing a booked session (change_rules.py). The defaults are how every
    # session type behaved before these existed: a cancelled session's fee
    # comes back in full, and a client asks the studio to move one.
    #   change_notice_hours     how much notice a free change needs
    #   late_cancel_refund_pct  the share of the fee that comes back when it is cancelled with less notice
    #   client_moves_included   how many times a client may move the session online themselves
    change_notice_hours: int = Field(default=24, ge=1, le=720)
    late_cancel_refund_pct: int = Field(default=100, ge=0, le=100)
    client_moves_included: int = Field(default=0, ge=0, le=5)
    # Where the Photography pages list it: the group (None = placed by its
    # kind) and its place inside the group (lower first; ties go by price).
    category: Optional[Category] = None
    display_order: int = Field(default=0, ge=0, le=999)
    # Who may book it online. "training_graduates" = only for a dog that has
    # completed a training program (photography/eligibility.py). Staff can
    # always book it for anyone.
    eligibility: Literal["anyone", "training_graduates"] = "anyone"
    # Whether one photo session credit (from a prepaid photography pack) pays
    # for a session of this type (photography/session_credit.py). Off unless
    # the owner says so: a credit bought for a $50 session must not buy a $100 one.
    accepts_credit: bool = False


def clean(photo: Optional[dict], service_type: Optional[str]) -> Optional[dict]:
    """The block to store, or None to leave whatever is stored alone."""
    if not photo or service_type != "photography":
        return None
    out = dict(photo)
    for field in ("location", "cancellation_policy", "prep_instructions", "fee_includes"):
        out[field] = str(out.get(field) or "").strip()
    out["included_pets"] = min(int(out["included_pets"]), int(out["max_pets"]))
    out["extra_pet_fee"] = round(float(out.get("extra_pet_fee") or 0), 2)
    for field, what in (("available_from", "The first day it is offered"), ("available_until", "The last day it is offered")):
        raw = str(out.get(field) or "").strip()
        try:
            out[field] = date.fromisoformat(raw).isoformat() if raw else None
        except ValueError:
            raise HTTPException(status_code=422, detail=f"{what} must be a date like 2026-12-31.")
    if out["available_from"] and out["available_until"] and out["available_until"] < out["available_from"]:
        raise HTTPException(status_code=422, detail="The last day it is offered can't be before the first day.")
    return out


def of(service: Optional[dict]) -> dict:
    """A service's photo block ({} when it has none)."""
    photo = (service or {}).get("photo")
    return photo if isinstance(photo, dict) else {}


def _minutes(raw) -> int:
    try:
        return max(0, min(120, int(raw or 0)))
    except (TypeError, ValueError):
        return 0


def buffers(service: Optional[dict]) -> Tuple[int, int]:
    """(minutes kept clear before, minutes kept clear after) a session of this service."""
    photo = of(service)
    return _minutes(photo.get("buffer_before_minutes")), _minutes(photo.get("buffer_after_minutes"))


def pay_when(service: Optional[dict]) -> str:
    return PAY_AT_SESSION if of(service).get("pay_when") == PAY_AT_SESSION else PAY_ONLINE


def is_private(service: Optional[dict]) -> bool:
    """Staff book it; clients are never offered it and can't book it."""
    return of(service).get("visibility") == "private"


# Mongo: services a client may be offered (everything that is not a private session type).
NOT_PRIVATE = {"photo.visibility": {"$ne": "private"}}


def accepts_credit(service: Optional[dict]) -> bool:
    """A photo session credit pays for a session of this type."""
    return bool(of(service).get("accepts_credit"))


def credit_cover(service: Optional[dict]) -> float:
    """What one photo session credit pays of a session's fee: the session for the
    pets its price covers. Each pet past that still pays the extra-pet fee."""
    photo = of(service)
    try:
        included = max(1, int(photo.get("included_pets") or 1))
    except (TypeError, ValueError):
        included = 1
    return fee_for(service, included)


def graduates_only(service: Optional[dict]) -> bool:
    """Only a dog that has completed a training program can be booked into it online."""
    return of(service).get("eligibility") == GRADUATES


# ───────────────────────────────────────────── where the Photography pages list it

def category_of(service: Optional[dict]) -> str:
    """The group a session type is listed under: the one it was given, else the one its kind belongs to."""
    photo = of(service)
    chosen = photo.get("category")
    return chosen if chosen in _CATEGORY_KEYS else _CATEGORY_OF_KIND.get(photo.get("session_kind") or "", "studio")


def category_label(key: str) -> str:
    return dict(CATEGORIES).get(key, CATEGORIES[0][1])


def display_order(service: Optional[dict]) -> int:
    return _whole(of(service).get("display_order"), 0, 0, 999)


def listing_key(service: Optional[dict]) -> tuple:
    """Sort key for the Photography pages: group, then its place in the group, then price, then name."""
    s = service or {}
    return (_CATEGORY_KEYS.index(category_of(s)), display_order(s), float(s.get("base_price") or 0), str(s.get("name") or "").lower())


def _whole(raw, default: int, low: int, high: int) -> int:
    try:
        return max(low, min(high, int(raw)))
    except (TypeError, ValueError):
        return default


def change_terms(service: Optional[dict]) -> dict:
    """A session type's rules for changing a booked session. A type saved
    before these existed (or with no photo block) reads as the old behaviour:
    full refund whenever it is cancelled, and no online moves."""
    photo = of(service)
    return {"notice_hours": _whole(photo.get("change_notice_hours"), 24, 1, 720),
            "late_refund_pct": _whole(photo.get("late_cancel_refund_pct"), 100, 0, 100),
            "client_moves": _whole(photo.get("client_moves_included"), 0, 0, 5)}


def max_pets(service: Optional[dict]) -> Optional[int]:
    """The most pets one session of this service takes, or None when it sets no limit."""
    raw = of(service).get("max_pets")
    try:
        return max(1, int(raw)) if raw else None
    except (TypeError, ValueError):
        return None


def fee_for(service: Optional[dict], pets: int) -> float:
    """What a session of this service costs for this many pets: the base
    price covers `included_pets`, each pet past that adds `extra_pet_fee`."""
    photo = of(service)
    base = float((service or {}).get("base_price") or 0)
    try:
        included = max(1, int(photo.get("included_pets") or 1))
    except (TypeError, ValueError):
        included = 1
    extra = max(0, int(pets) - included) * float(photo.get("extra_pet_fee") or 0)
    return round(base + extra, 2)


# ───────────────────────────────────────────── a seasonal session type's dates

def window(service: Optional[dict]) -> Tuple[Optional[str], Optional[str]]:
    """(first day, last day) a client can book a session of this service on. Either may be None."""
    photo = of(service)
    return (str(photo.get("available_from") or "") or None, str(photo.get("available_until") or "") or None)


def window_words(service: Optional[dict]) -> str:
    """"Dec 1 to Dec 20", "from Dec 1", "until Dec 20", or "" when it is always offered."""
    first, last = window(service)
    if first and last:
        return pretty_date(first) if first == last else f"{pretty_date(first)} to {pretty_date(last)}"
    return f"from {pretty_date(first)}" if first else f"until {pretty_date(last)}" if last else ""


def window_refusal(service: Optional[dict], day: str) -> Optional[str]:
    """Why a client can't book this service on `day`, in a sentence; None when they can."""
    first, last = window(service)
    if (first and day < first) or (last and day > last):
        name = (service or {}).get("name") or "This session"
        return f"{name} is offered {window_words(service)}. Please pick a day in that time."
    return None


def season_over(service: Optional[dict], today: str) -> bool:
    """Its last day has gone: clients are no longer offered it."""
    last = window(service)[1]
    return bool(last) and last < today


def slot_step(service: Optional[dict], duration: int) -> int:
    """How far apart the start times offered for this service are. A short
    session type (a 15-minute mini) is offered every 15 minutes, so half the
    day is not left empty between them; everything else keeps the half hour."""
    return 15 if of(service) and 0 < int(duration or 0) <= 15 else 30
