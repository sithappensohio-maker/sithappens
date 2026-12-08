"""A client's own photography sessions, as their portal shows them.

One read (`mine`) for the "My Sessions" list: what is coming up, what was
photographed, whether the fee is paid, and how far the photos have got, in
words a customer uses. It writes nothing.

Rules:
  - Only sessions the signed-in client has a pet in (or pays for). Of a
    session shared with another family, only this client's own pets are named.
  - Never the staff's side of a session: no notes, no checklist, no history,
    no other customer's name.
  - The fee and the photos stay apart here too: `fee` is fee.view (payment
    only), `progress` is where the photos are.
  - A Photo Special / event booking is not a studio session and has its own
    screens; it is left out.
  - A session whose unpaid hold has run out no longer holds its time, so it
    is not shown (it is about to be deleted: fee.release_lapsed).
"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Dict, List, Optional

from domains.photography import (
    client_changes, fee as session_fee, questionnaire, service_fields, session_credit, sessions, studio_settings,
)

PAST_DAYS = 400          # how far back a client's finished sessions are listed
MAX_PAST = 24

# Where the photos are, for the customer. Staff stages collapse into three
# steps: nobody outside the studio needs "ready for upload".
STEPS = (("photographed", "Photographed"), ("editing", "Being edited"), ("gallery", "Gallery ready"))
_EDITING = ("editing", "ready_for_upload", "gallery_uploaded")


def _progress(status: str, gallery_ready: bool) -> Optional[dict]:
    """The three customer steps for a session that has been photographed, else None."""
    if status not in ("shoot_completed", "gallery_delivered", "completed") + _EDITING:
        return None
    if gallery_ready or status == "gallery_delivered":
        at = 2
    elif status in _EDITING:
        at = 1
    elif status == "completed":
        return None          # finished without a gallery in this app (an older session)
    else:
        at = 0
    return {"current": STEPS[at][0],
            "steps": [{"key": k, "label": label, "done": i < at or (i == at == 2), "current": i == at}
                      for i, (k, label) in enumerate(STEPS)]}


def _state(status: str, holding: bool, gallery_ready: bool, upcoming: bool) -> tuple:
    """(key, what the badge says, one sentence) for the customer."""
    if status == "canceled":
        return "canceled", "Cancelled", "This session was cancelled."
    if status == "no_show":
        return "no_show", "Missed", "This session was missed. Message us to book another time."
    if holding:
        return "holding", "Not booked yet", "Your time is being held while you pay. It isn't booked until the session fee is paid."
    if status == "pending_confirmation":
        return "pending", "Waiting for us to confirm", "We've got your request and will confirm it shortly."
    if gallery_ready:
        return "gallery_ready", "Gallery ready", "Your photos are ready. Open your gallery above to view them and order your favourites."
    if status in ("confirmed", "checked_in", "in_progress"):
        if not upcoming:      # its day went by and nobody finished it off: say only what is known
            return "date_passed", "Date passed", "This session's date has passed. Message us if that doesn't look right."
        if status == "confirmed":
            return "confirmed", "Booked", "You're booked. We'll see you then!"
        return "in_studio", "Session day", "Your session is under way."
    if status == "shoot_completed":
        return "photographed", "Photographed", "Your session is done. We'll start editing your photos next."
    if status in _EDITING:
        return "editing", "Being edited", "We're editing your photos. We'll email you when your gallery is ready."
    if status == "gallery_delivered":
        return "gallery_closed", "Gallery delivered", "Your gallery was delivered. Message us if you'd like it opened again."
    return "done", "Completed", "This session is finished."


def _view(bookings: List[dict], row: Optional[dict], service: Optional[dict], cfg: dict, *,
          client_id: str, today: str, gallery_ready: bool, clock: Optional[dict] = None, credits: int = 0) -> dict:
    row = row or {}
    mine = [b for b in bookings if client_id in (b.get("client_id"), b.get("bill_to_client_id"))]
    own_live = sessions.live_of([b for b in mine if b.get("client_id") == client_id]) or sessions.live_of(mine) or mine
    lead = own_live[0]
    # This client's part of it: a family that cancelled its own dog out of a
    # shared session sees "cancelled", whatever the other family did.
    status = sessions.status_of(mine, row, cfg.get("tracking_since") or "")
    fee_row = row.get("fee") if isinstance(row.get("fee"), dict) else {}
    holding = any(b.get(session_fee.HOLD) for b in mine) and not session_fee.settled(fee_row)
    upcoming = str(lead.get("date") or "") >= today and status in ("pending_confirmation", "confirmed", "checked_in", "in_progress")
    key, label, sentence = _state(status, holding, gallery_ready, upcoming)
    photo = service_fields.of(service)
    described = session_fee.describe(service) or {}
    due = sessions.deliver_by(bookings, row, service, cfg)
    waiting = key in ("photographed", "editing")
    answers = questionnaire.view(row)
    fee_view = session_fee.view(fee_row, mine, staff=False)
    # The card page takes a fee only for a confirmed session that hasn't happened
    # yet (fee_online.price_line refuses the rest), so only then is Pay offered.
    live = sessions.live_of(bookings)
    can_pay = bool(fee_view.get("pay") and fee_view["pay"]["amount"] > 0.005 and key in ("holding", "confirmed")
                   and live and all(b.get("status") == "approved" for b in live))
    return {
        "booking_id": lead["id"], "session_key": sessions.key_of(lead),
        "date": lead.get("date"), "time": lead.get("time") or "",
        "duration_minutes": int(lead.get("duration_minutes") or (service or {}).get("duration_minutes") or 0),
        "service_name": (service or {}).get("name") or lead.get("service_name") or "Photography session",
        "pets": [b.get("dog_name") or "" for b in own_live if b.get("dog_name") and b.get("client_id") == client_id]
                or [b.get("dog_name") or "" for b in own_live if b.get("dog_name")],
        "when": "upcoming" if upcoming or key == "holding" else "past",
        "state": key, "state_label": label, "state_detail": sentence,
        "progress": _progress(status, gallery_ready),
        # A date to look forward to, never a broken promise: once it has passed, say it is taking longer.
        "gallery_expected_by": due if waiting and due and due >= today else None,
        "gallery_running_late": bool(waiting and due and due < today),
        "gallery_ready": gallery_ready,
        "fee": {**fee_view, "can_pay_online": can_pay,
                # One of this client's own photo session credits could go on it now (session_credit.py).
                "use_credit": (session_credit.offer_for(service, fee_row, bookings, credits)
                               if key in ("holding", "confirmed") and session_fee.payer_of(bookings)["client_id"] == client_id else None)},
        "location": str(photo.get("location") or "").strip(),
        "prep_instructions": str(photo.get("prep_instructions") or "").strip() if upcoming or key == "holding" else "",
        "cancellation_policy": str(photo.get("cancellation_policy") or "").strip() if upcoming or key == "holding" else "",
        "fee_notice": described.get("notice") or "",
        "questionnaire": {"answered": answers["answered"],
                          "can_edit": key in ("holding", "pending", "confirmed", "in_studio")},
        # Cancelling it or moving it from here: whether each is possible now, and the money a cancel moves.
        "service_id": lead.get("service_id"),
        "change": client_changes.options(bookings, row, client_id=client_id,
                                         open_to_change=bool(clock) and upcoming and key in ("pending", "confirmed"),
                                         **(clock or {"now": None, "tz": None, "cutoff_hours": 24})),
    }


async def mine(g: dict, client_id: str) -> dict:
    """{"upcoming": [...soonest first], "past": [...newest first], "studio": {...}}"""
    db = g["db"]
    cfg = await studio_settings.live_config(g)
    studio = {"gallery_days": cfg["default_delivery_days"], "fee_notice": session_fee.STANDARD_NOTICE, "session_credits": 0}
    if not client_id:
        return {"upcoming": [], "past": [], "studio": studio}
    credits = await session_credit.balance(g, client_id)
    studio["session_credits"] = credits   # photo session credits left on the account
    today = g["business_today"]()
    own = await sessions._bookings(g, {
        "service_type": sessions.PHOTO, "photo_special_id": {"$in": [None, ""]},
        "date": {"$gte": (today - timedelta(days=PAST_DAYS)).isoformat()},
        "$or": [{"client_id": client_id}, {"bill_to_client_id": client_id}]}, 500)
    own = [b for b in own if not session_fee.hold_lapsed(b)]
    if not own:
        return {"upcoming": [], "past": [], "studio": studio}
    by_key = await sessions.bookings_by_key(g, [sessions.key_of(b) for b in own])
    keys = list(by_key)
    rows = {r["session_key"]: r for r in await db.photo_sessions.find(
        {"session_key": {"$in": keys}},
        {"_id": 0, "session_key": 1, "stage": 1, "fee": 1, "deliver_by": 1, "questionnaire.saved_at": 1,
         "client_moves": 1}).to_list(len(keys))}
    rules = (await g["get_settings"]()).get("booking_rules") or {}
    try:
        cutoff = max(0, int(rules.get("cancellation_cutoff_hours", 24)))
    except (TypeError, ValueError):
        cutoff = 24
    clock = {"now": datetime.now(g["BUSINESS_TZ"]), "tz": g["BUSINESS_TZ"], "cutoff_hours": cutoff}
    service_ids = list({b.get("service_id") for group in by_key.values() for b in group if b.get("service_id")})
    services = {s["id"]: s for s in await db.services.find({"id": {"$in": service_ids}}, {"_id": 0}).to_list(len(service_ids) or 1)}
    ready: Dict[str, bool] = {}
    async for gal in db.photo_galleries.find(
            {"session_key": {"$in": keys}, "client_id": client_id, "status": "published"},
            {"_id": 0, "session_key": 1, "expires_on": 1}):
        if not (gal.get("expires_on") and str(gal["expires_on"]) < today.isoformat()):
            ready[gal["session_key"]] = True
    views = []
    for key, group in by_key.items():
        group = [b for b in group if not session_fee.hold_lapsed(b)]
        if not any(client_id in (b.get("client_id"), b.get("bill_to_client_id")) for b in group):
            continue
        views.append(_view(group, rows.get(key), services.get(sessions.lead_of(group).get("service_id")), cfg,
                           client_id=client_id, today=today.isoformat(), gallery_ready=ready.get(key, False), clock=clock,
                           credits=credits))
    order = lambda v: (v["date"] or "", v["time"] or "", v["session_key"])   # noqa: E731
    upcoming = sorted([v for v in views if v["when"] == "upcoming"], key=order)
    past = sorted([v for v in views if v["when"] == "past"], key=order, reverse=True)[:MAX_PAST]
    return {"upcoming": upcoming, "past": past, "studio": studio}
