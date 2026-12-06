"""What a photography service carries beyond an ordinary service.

Stored as `services.photo`. A service with no `photo` block behaves exactly
as it always has, so every existing photography service (and the Photo
Specials' Portrait Session) is unchanged until the owner fills one in.

The block is only written when a save sends it. The older Services screen
knows nothing about these fields, and saving a service from there must not
blank them (audit #3: a form that doesn't know a field must not overwrite it).
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

SessionKind = Literal["studio", "seasonal", "puppy", "birthday", "multi_pet", "mini", "outdoor", "event", "custom"]
KIND_LABELS = {
    "studio": "Studio portraits", "seasonal": "Seasonal portraits", "puppy": "Puppy portraits",
    "birthday": "Birthday portraits", "multi_pet": "Multiple-pet portraits", "mini": "Holiday mini session",
    "outdoor": "Outdoor photography", "event": "Special photography event", "custom": "Custom session",
}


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
    # "private" = staff can book it; clients are not offered it.
    visibility: Literal["public", "private"] = "public"


def clean(photo: Optional[dict], service_type: Optional[str]) -> Optional[dict]:
    """The block to store, or None to leave whatever is stored alone."""
    if not photo or service_type != "photography":
        return None
    out = dict(photo)
    for field in ("location", "cancellation_policy", "prep_instructions", "fee_includes"):
        out[field] = str(out.get(field) or "").strip()
    out["included_pets"] = min(int(out["included_pets"]), int(out["max_pets"]))
    out["extra_pet_fee"] = round(float(out.get("extra_pet_fee") or 0), 2)
    return out


def of(service: Optional[dict]) -> dict:
    """A service's photo block ({} when it has none)."""
    photo = (service or {}).get("photo")
    return photo if isinstance(photo, dict) else {}
