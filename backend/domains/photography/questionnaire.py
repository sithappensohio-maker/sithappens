"""The photography questionnaire and the marketing consent that goes with it.

Saved on the session (`photo_sessions.questionnaire`), not as an Intake Form:
an Intake Form can't belong to a booking, and one waiting to be filled in
locks the client out of booking anything (setup-status `booking_locked`),
which is the opposite of what a form filled in WHILE booking should do.

The questions are the studio's own fixed list: what the photographer needs to
know to work safely with the dog and to take the pictures the owner wants.

Marketing consent is a separate answer with its own record of who gave it and
when. It is never required: a booking is made, and a questionnaire saved, with
it left unticked. Leaving it out of a later save does not withdraw it; only
sending `false` does.
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import HTTPException
from pydantic import BaseModel, Field

from domains.photography import sessions, studio_settings

# (key, question, kind). The wizard and the session page draw from this list,
# so a question is added in one place.
QUESTIONS = (
    ("temperament", "How would you describe your pet's temperament?", "text"),
    ("anxiety", "Any fears or anxiety we should know about (new places, flashes, noises, being handled)?", "text"),
    ("reactivity", "Is your pet reactive to other dogs, people or anything else?", "text"),
    ("accommodations", "Any special accommodations (mobility, medical, treats they can't have)?", "text"),
    ("portrait_style", "What style of portrait do you like?", "text"),
    ("requested_shots", "Any specific photographs you'd like us to take?", "text"),
    ("owner_in_photos", "Would you like to be in some of the photographs?", "yes_no"),
    ("notes", "Anything else?", "text"),
)
TEXT_KEYS = tuple(k for k, _q, kind in QUESTIONS if kind == "text")
CONSENT_TEXT = ("Sit Happens may use photographs from this session in its marketing and on social media. "
                "This is optional and does not affect your booking.")


class PhotoQuestionnaireIn(BaseModel):
    temperament: str = Field(default="", max_length=600)
    anxiety: str = Field(default="", max_length=600)
    reactivity: str = Field(default="", max_length=600)
    accommodations: str = Field(default="", max_length=600)
    portrait_style: str = Field(default="", max_length=600)
    requested_shots: str = Field(default="", max_length=1500)
    owner_in_photos: Optional[bool] = None
    notes: str = Field(default="", max_length=1500)
    # None = say nothing about consent in this save (it stays as it was).
    marketing_consent: Optional[bool] = None


def questions() -> List[dict]:
    return [{"key": k, "label": q, "kind": kind} for k, q, kind in QUESTIONS]


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def view(row: Optional[dict]) -> dict:
    """A session's answers and consent as a screen shows them."""
    row = row or {}
    answers = row.get("questionnaire") if isinstance(row.get("questionnaire"), dict) else {}
    consent = row.get("marketing_consent") if isinstance(row.get("marketing_consent"), dict) else {}
    return {
        "answered": bool(answers.get("saved_at")),
        "answers": {**{k: str(answers.get(k) or "") for k in TEXT_KEYS}, "owner_in_photos": answers.get("owner_in_photos")},
        "saved_at": answers.get("saved_at"), "saved_by_role": answers.get("saved_by_role") or "",
        "saved_by_name": answers.get("saved_by_name") or "",
        "marketing_consent": {"given": bool(consent.get("given")), "at": consent.get("at"),
                              "by_role": consent.get("by_role") or "", "by_name": consent.get("by_name") or ""},
        "consent_text": CONSENT_TEXT,
    }


async def save(g: dict, booking_id: str, body: dict, user: dict) -> dict:
    """Save the answers for the session `booking_id` belongs to. A client may
    only save their own session's; staff reach this through a staff route."""
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    role = user.get("role")
    if role == "client":
        if not user.get("client_id") or user["client_id"] not in [b.get("client_id") for b in bookings]:
            raise HTTPException(status_code=404, detail="Photography session not found.")   # never confirms someone else's exists
    cfg = await studio_settings.live_config(g)
    row = await db.photo_sessions.find_one({"session_key": sessions.key_of(bookings[0])}, {"_id": 0, "stage": 1})
    if sessions.status_of(bookings, row, cfg["tracking_since"]) in sessions.CLOSED:
        raise HTTPException(status_code=409, detail="This session was cancelled, so there is nothing to fill in.")
    now, by_role = g["now_iso"](), "client" if role == "client" else "staff"
    answers = {k: str(body.get(k) or "").strip() for k in TEXT_KEYS}
    answers.update({"owner_in_photos": body.get("owner_in_photos") if isinstance(body.get("owner_in_photos"), bool) else None,
                    "saved_at": now, "saved_by_role": by_role, "saved_by_name": _who(user)})
    changes = {"questionnaire": answers}
    consent = body.get("marketing_consent")
    if isinstance(consent, bool):
        changes["marketing_consent"] = {"given": consent, "at": now, "by_role": by_role, "by_name": _who(user),
                                        "text": CONSENT_TEXT}
    await sessions._write(g, bookings, changes, sessions._event(g, user, "questionnaire", {"by": by_role}), cfg)
    return view(await db.photo_sessions.find_one({"session_key": sessions.key_of(bookings[0])}, {"_id": 0}))


async def read(g: dict, booking_id: str, user: dict) -> dict:
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    if user.get("role") == "client" and user.get("client_id") not in [b.get("client_id") for b in bookings]:
        raise HTTPException(status_code=404, detail="Photography session not found.")
    return view(await db.photo_sessions.find_one({"session_key": sessions.key_of(bookings[0])}, {"_id": 0}))
