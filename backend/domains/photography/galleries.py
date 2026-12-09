"""A customer's private gallery: a link to a gallery on the studio's gallery site (ShootProof; older ones on Pixieset).

The photos, proofing, favourites, downloads and product sales all happen on
Pixieset. This app holds the link, says which customer may open it, and shows
it to that customer once staff publish it.

Rules:
  - A gallery belongs to one session and one customer of that session. The one
    exception is a gallery added for a customer directly (`add_for_client`):
    photos taken before this app, or with no booking here. It has no session
    (`standalone`), so it moves no session's status; everything else about it
    (draft, publish, the email, the expiry reminder, the portal) is the same.
  - Only a published gallery reaches a customer, and only its own customer:
    `client_list` is the one read a client's screen uses, and it filters on
    the signed-in client's id.
  - The link is checked when it is saved (providers.clean_link) and is never
    logged. Staff send it as `gallery_link`, which the Audit Log blanks
    (operations/audit_redact); the gallery's PIN is blanked by the same rule.
  - Publishing moves the session to "Gallery delivered"; adding a link moves
    it to "Gallery uploaded". Taking a gallery away steps the session back.
  - The "your gallery is ready" email goes once per gallery (`notify`), only
    for a published gallery. For a customer with a portal login its button
    opens their portal, where they sign in, and the gallery's link and PIN
    stay out of the email. For a customer with NO portal login (most people
    photographed at the studio without an account, owner's choice 2026-12)
    the button is the gallery's own link and the email carries its PIN, as
    the event emails do: a sign-in they don't have would stop them. Whether it went is
    read from the email log and the email queue (`notifications`), never
    assumed. Staff can send it again on purpose (`resend`).
  - One reminder goes before a published gallery's expiry date
    (`run_expiry_reminders`), once per gallery and date.
"""
from __future__ import annotations

import io
import uuid
from datetime import date, timedelta
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.photography import providers, sessions, studio_settings
from domains.shop import media as shop_media

MAX_PER_SESSION = 10
MAX_STANDALONE_PER_CLIENT = 50
MAX_COVER_BYTES = 700 * 1024
READY = "photo_gallery_ready"          # the email's template, and the `kind` on its log row
EXPIRING = "photo_gallery_expiring"


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def expired(gallery: dict, today: str) -> bool:
    return bool(gallery.get("expires_on")) and str(gallery["expires_on"]) < today


def _clean_cover(raw: Any) -> Optional[str]:
    """A small picture as a data URL, or None. It rides inside the gallery
    row, so it is kept small; the screen shrinks it before sending."""
    if not raw:
        return None
    _mime, blob = shop_media.decode_data_url(raw)
    if len(blob) > MAX_COVER_BYTES:
        raise HTTPException(status_code=400, detail="That cover picture is too large. Please choose a smaller one.")
    try:
        from PIL import Image
        Image.open(io.BytesIO(blob)).verify()
    except Exception:
        raise HTTPException(status_code=400, detail="That file is not a picture we can read. Use a JPEG, PNG or WEBP.")
    return raw


def _clean_expiry(raw: Any) -> Optional[str]:
    if not str(raw or "").strip():
        return None
    try:
        return date.fromisoformat(str(raw)[:10]).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="The expiry date must be a date like 2026-12-31.")


def standalone(gallery: dict) -> bool:
    """Added for a customer directly, with no session in this app."""
    return not gallery.get("booking_id")


def _clean_day(raw: Any) -> Optional[str]:
    if not str(raw or "").strip():
        return None
    try:
        return date.fromisoformat(str(raw)[:10]).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="The date the photos were taken must be a date like 2026-12-31.")


def staff_view(gallery: dict, *, today: str, with_link: bool) -> dict:
    out = {k: gallery.get(k) for k in (
        "id", "session_key", "booking_id", "client_id", "title", "provider", "status", "expires_on",
        "published_at", "published_by", "delivered_at", "unpublished_at", "created_at", "created_by", "updated_at")}
    out["standalone"] = standalone(gallery)
    out["pet_names"] = gallery.get("pet_names") or ""
    out["taken_on"] = gallery.get("taken_on")
    out["expired"] = expired(gallery, today)
    out["cover_image"] = gallery.get("cover_image")
    out["provider_label"] = providers.label(gallery.get("provider"))   # the gallery site's name: "ShootProof", "Pixieset"
    made = gallery.get("shootproof") if isinstance(gallery.get("shootproof"), dict) else None
    # Made in ShootProof by this app (not pasted): whether it is switched on there yet, and what it sells from.
    out["shootproof"] = ({"status": made.get("status") or "", "price_sheet_name": made.get("price_sheet_name") or "",
                          "for_sale": bool(made.get("price_sheet_id")),
                          **({"admin_url": made.get("admin_url") or ""} if with_link else {})} if made else None)
    if with_link:
        out["url"] = gallery.get("url")
        out["gallery_pin"] = gallery.get("gallery_pin") or ""
    return out


async def _get(g: dict, gallery_id: str) -> dict:
    db = g["db"]
    gallery = await db.photo_galleries.find_one({"id": gallery_id}, {"_id": 0})
    if not gallery:
        raise HTTPException(status_code=404, detail="Gallery not found.")
    return gallery


async def _session_of(g: dict, gallery: dict) -> List[dict]:
    """The gallery's session. Empty for one added for a customer with no session."""
    if standalone(gallery):
        return []
    return await sessions.session_bookings(g, gallery["booking_id"])


async def notifications(g: dict, rows: List[dict]) -> Dict[str, dict]:
    """For each gallery, whether its customer was told it is ready:

      sent      the email provider accepted it (a row in the email log);
      queued    waiting in the email queue (Quiet Hours, or a failed try that
                is being retried). It wins over an older send: that is the
                one staff are waiting on;
      not_sent  nothing went and nothing is waiting;
      no_email  the customer has no email address, so nothing can go.
    """
    db = g["db"]
    ids = [r["id"] for r in rows]
    if not ids:
        return {}
    sent: Dict[str, List[str]] = {}
    for row in await db.notification_log.find(
            {"gallery_id": {"$in": ids}, "kind": READY}, {"_id": 0, "gallery_id": 1, "sent_at": 1}).to_list(2000):
        sent.setdefault(row["gallery_id"], []).append(row.get("sent_at") or "")
    waiting: Dict[str, dict] = {}
    for row in await db.email_outbox.find(
            {"status": {"$in": ["pending", "delivered_pending_stamp"]}, "on_success.meta.kind": READY,
             "on_success.meta.gallery_id": {"$in": ids}},
            {"_id": 0, "on_success": 1, "last_error": 1, "status": 1, "delivered_at": 1}).to_list(500):
        gid = row["on_success"]["meta"]["gallery_id"]
        if row.get("status") == "pending":
            waiting[gid] = row
        else:   # it went; only its log row is still to be written
            sent.setdefault(gid, []).append(row.get("delivered_at") or "")
    owner_ids = list({r.get("client_id") for r in rows if r.get("client_id")})
    reachable = {c["id"] for c in await db.clients.find(
        {"id": {"$in": owner_ids}}, {"_id": 0, "id": 1, "email": 1}).to_list(len(owner_ids) or 1)
        if (c.get("email") or "").strip()}
    out = {}
    for r in rows:
        times = sorted(sent.get(r["id"]) or [])
        if r["id"] in waiting:
            state = "queued"
        elif times:
            state = "sent"
        else:
            state = "not_sent" if r.get("client_id") in reachable else "no_email"
        out[r["id"]] = {
            "state": state, "sent_at": times[-1] if times else None, "times_sent": len(times),
            "held_for_quiet_hours": state == "queued" and (waiting[r["id"]].get("last_error") or "") == "Quiet hours active",
        }
    return out


async def _staff_views(g: dict, rows: List[dict], *, with_link: bool) -> List[dict]:
    today = g["business_today"]().isoformat()
    told = await notifications(g, rows)
    return [{**staff_view(r, today=today, with_link=with_link), "notification": told.get(r["id"])} for r in rows]


async def _staff_one(g: dict, gallery: dict) -> dict:
    return (await _staff_views(g, [gallery], with_link=True))[0]


async def for_session(g: dict, booking_id: str, *, with_link: bool) -> List[dict]:
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    rows = await db.photo_galleries.find({"session_key": sessions.key_of(bookings[0])}, {"_id": 0}).sort("created_at", 1).to_list(MAX_PER_SESSION * 2)
    return await _staff_views(g, rows, with_link=with_link)


async def check_can_attach(g: dict, bookings: List[dict]) -> None:
    """Whether this session can be given another gallery. Raises the reason when it can't."""
    db = g["db"]
    cfg = await studio_settings.live_config(g)
    key = sessions.key_of(bookings[0])
    row = await db.photo_sessions.find_one({"session_key": key}, {"_id": 0, "stage": 1})
    status = sessions.status_of(bookings, row, cfg["tracking_since"])
    if status in sessions.CLOSED:
        raise HTTPException(status_code=409, detail="This session was cancelled or missed, so it can't have a gallery.")
    if status == "pending_confirmation":
        raise HTTPException(status_code=409, detail="This booking is still waiting to be confirmed. Confirm it first.")
    if await db.photo_galleries.count_documents({"session_key": key}) >= MAX_PER_SESSION:
        raise HTTPException(status_code=409, detail=f"A session can have up to {MAX_PER_SESSION} galleries.")


def _clean_link(cfg: dict, body: dict, trusted_url: Optional[str]):
    """The gallery's checked link and the site it is on (read from the link, providers.for_link).
    `trusted_url` is a link ShootProof's own answer gave: still https and a plain address, but
    not held to the owner's list of gallery sites."""
    if trusted_url:
        own = (urlsplit(trusted_url).hostname or "").lower()
        return providers.get().clean_link(trusted_url, [own]), providers.SHOOTPROOF
    url = providers.get().clean_link(body.get("gallery_link"), cfg["gallery_domains"])
    return url, providers.for_link(url)


async def attach(g: dict, booking_id: str, body: dict, user: dict, *, trusted_url: Optional[str] = None,
                 advance: bool = True, extra: Optional[dict] = None) -> dict:
    """Add a gallery's link to a session. It stays a draft, unseen by the
    customer, until it is published.

    The three keyword arguments are for a gallery the app made in ShootProof
    itself (shootproof_galleries.py), never for anything a screen sends:
    `trusted_url` is the link ShootProof's own answer gave (so it is not held
    to the owner's list of gallery sites, which a custom gallery address
    might not be on); `advance=False` because the photos are not in it yet;
    `extra` is what ties it to its ShootProof gallery."""
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    cfg = await studio_settings.live_config(g)
    key = sessions.key_of(bookings[0])
    await check_can_attach(g, bookings)
    lead = sessions.lead_of(bookings)
    session_clients = [b.get("client_id") for b in bookings if b.get("client_id")]
    client_id = str(body.get("client_id") or "").strip() or lead.get("client_id")
    if not client_id or client_id not in session_clients:
        raise HTTPException(status_code=400, detail="Choose a customer who is part of this session.")
    url, provider = _clean_link(cfg, body, trusted_url)
    now = g["now_iso"]()
    dogs = ", ".join(b.get("dog_name") or "" for b in bookings if b.get("client_id") == client_id and b.get("dog_name"))
    gallery = {
        "id": str(uuid.uuid4()), "session_key": key, "booking_id": lead["id"], "client_id": client_id,
        "title": str(body.get("title") or "").strip()[:160] or (f"{dogs}'s photos" if dogs else "Your photos"),
        "provider": provider.key,
        "url": url,
        "gallery_pin": str(body.get("gallery_pin") or "").strip()[:60],
        "cover_image": _clean_cover(body.get("cover_image")),
        "expires_on": _clean_expiry(body.get("expires_on")),
        "status": "draft", "published_at": None, "published_by": None, "delivered_at": None, "unpublished_at": None,
        "created_at": now, "created_by": _who(user), "updated_at": now,
        **(extra or {}),
    }
    await db.photo_galleries.insert_one(dict(gallery))
    if advance:
        await sessions.move_forward(g, bookings, "gallery_uploaded", user, "gallery_attached",
                                    {"gallery_id": gallery["id"], "title": gallery["title"]})
    else:   # made empty in ShootProof: noted on the session, but its photos are not uploaded yet
        await sessions.note(g, bookings, user, "gallery_attached", {"gallery_id": gallery["id"], "title": gallery["title"]})
    return await _staff_one(g, gallery)


async def check_can_add_for_client(g: dict, client_id: str) -> dict:
    """The customer a session-less gallery is for. Raises when there is no such customer, or they have too many."""
    db = g["db"]
    client = await db.clients.find_one({"id": str(client_id or "").strip(), "deleted_at": {"$in": [None, ""]}},
                                       {"_id": 0, "id": 1, "name": 1, "email": 1}) if str(client_id or "").strip() else None
    if not client:
        raise HTTPException(status_code=400, detail="Choose the customer this gallery is for.")
    if await db.photo_galleries.count_documents({"client_id": client["id"], "standalone": True}) >= MAX_STANDALONE_PER_CLIENT:
        raise HTTPException(status_code=409, detail=f"A customer can have up to {MAX_STANDALONE_PER_CLIENT} galleries added this way.")
    return client


async def add_for_client(g: dict, body: dict, user: dict, *, trusted_url: Optional[str] = None,
                         extra: Optional[dict] = None) -> dict:
    """Add a gallery for a customer who has no session in this app: photos
    taken before the app, or with no booking. A draft until it is published,
    like any other. `body`: client_id, gallery_link, and optionally title,
    pet_names (free text: the pets may not be on file), taken_on, gallery_pin,
    cover_image, expires_on. The keyword arguments are as for `attach`."""
    db = g["db"]
    client = await check_can_add_for_client(g, body.get("client_id"))
    cfg = await studio_settings.live_config(g)
    url, provider = _clean_link(cfg, body, trusted_url)
    pets = " ".join(str(body.get("pet_names") or "").split())[:120]
    now = g["now_iso"]()
    gallery = {
        "id": str(uuid.uuid4()), "session_key": "", "booking_id": "", "standalone": True, "client_id": client["id"],
        "title": str(body.get("title") or "").strip()[:160] or (f"{pets}'s photos" if pets else "Your photos"),
        "pet_names": pets, "taken_on": _clean_day(body.get("taken_on")),
        "provider": provider.key,
        "url": url,
        "gallery_pin": str(body.get("gallery_pin") or "").strip()[:60],
        "cover_image": _clean_cover(body.get("cover_image")),
        "expires_on": _clean_expiry(body.get("expires_on")),
        "status": "draft", "published_at": None, "published_by": None, "delivered_at": None, "unpublished_at": None,
        "created_at": now, "created_by": _who(user), "updated_at": now,
        **(extra or {}),
    }
    await db.photo_galleries.insert_one(dict(gallery))
    return {**(await _staff_one(g, gallery)), "client_name": client.get("name") or ""}


async def standalone_list(g: dict, *, with_link: bool) -> List[dict]:
    """Every gallery added for a customer with no session, newest first, with the customer's name."""
    db = g["db"]
    rows = await db.photo_galleries.find({"standalone": True}, {"_id": 0}).sort("created_at", -1).to_list(500)
    ids = list({r.get("client_id") for r in rows if r.get("client_id")})
    names = {c["id"]: c.get("name") or "" async for c in db.clients.find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "name": 1})} if ids else {}
    return [{**v, "client_name": names.get(v.get("client_id") or "") or "A customer no longer on file"}
            for v in await _staff_views(g, rows, with_link=with_link)]


async def update(g: dict, gallery_id: str, body: dict, user: dict) -> dict:
    """Change the fields that were sent; the rest stay as they are."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    changes: Dict[str, Any] = {}
    if "title" in body:
        title = str(body.get("title") or "").strip()[:160]
        if not title:
            raise HTTPException(status_code=400, detail="Give the gallery a title.")
        changes["title"] = title
    if "gallery_link" in body:
        cfg = await studio_settings.live_config(g)
        changes["url"] = providers.get().clean_link(body.get("gallery_link"), cfg["gallery_domains"])
        changes["provider"] = providers.for_link(changes["url"]).key   # a gallery moved to the other site says so
    if "gallery_pin" in body:
        changes["gallery_pin"] = str(body.get("gallery_pin") or "").strip()[:60]
    if "cover_image" in body:
        changes["cover_image"] = _clean_cover(body.get("cover_image"))
        changes["cover_source"] = "staff" if changes["cover_image"] else None   # staff's own choice: delivery won't replace it
    if "expires_on" in body:
        changes["expires_on"] = _clean_expiry(body.get("expires_on"))
    if "client_id" in body and standalone(gallery) and str(body.get("client_id") or "").strip() != gallery.get("client_id"):
        raise HTTPException(status_code=400, detail="This gallery was added for one customer. To give it to someone else, remove it and add it for them.")
    if "client_id" in body and not standalone(gallery):
        bookings = await _session_of(g, gallery)
        client_id = str(body.get("client_id") or "").strip()
        if client_id not in [b.get("client_id") for b in bookings]:
            raise HTTPException(status_code=400, detail="Choose a customer who is part of this session.")
        if client_id != gallery.get("client_id") and gallery.get("status") == "published":
            raise HTTPException(status_code=409, detail="Unpublish this gallery before giving it to a different customer.")
        changes["client_id"] = client_id
    if changes:
        changes["updated_at"] = g["now_iso"]()
        await db.photo_galleries.update_one({"id": gallery_id}, {"$set": changes})
    return await _staff_one(g, {**gallery, **changes})


async def publish(g: dict, gallery_id: str, user: dict) -> dict:
    """Make a gallery visible to its customer. The first time is its delivery."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    today = g["business_today"]().isoformat()
    if gallery.get("status") != "published":
        if expired(gallery, today):
            raise HTTPException(status_code=409, detail="This gallery's expiry date has passed. Change the date before publishing it.")
        bookings = await _session_of(g, gallery)   # none for a gallery added without a session
        if bookings and not sessions.live_of(bookings):
            raise HTTPException(status_code=409, detail="This session was cancelled or missed, so its gallery can't be published.")
        # A gallery the app made in ShootProof is switched off until now. It is switched on first:
        # if that can't be done, the customer is not shown (or emailed) a gallery they can't open.
        from domains.photography import shootproof_galleries   # late: it imports this module
        await shootproof_galleries.switch_on(g, gallery)
        now = g["now_iso"]()
        changes = {"status": "published", "published_at": now, "published_by": _who(user),
                   "delivered_at": gallery.get("delivered_at") or now, "unpublished_at": None, "updated_at": now}
        # Only the save that actually flips it records the delivery (two clicks, one event).
        res = await db.photo_galleries.update_one({"id": gallery_id, "status": {"$ne": "published"}}, {"$set": changes})
        if res.modified_count and bookings:
            await sessions.move_forward(g, bookings, "gallery_delivered", user, "gallery_published",
                                        {"gallery_id": gallery_id, "title": gallery.get("title")})
        gallery = await _get(g, gallery_id)
    return await _staff_one(g, gallery)


async def unpublish(g: dict, gallery_id: str, user: dict) -> dict:
    """Take a gallery back out of the customer's portal."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    if gallery.get("status") == "published":
        now = g["now_iso"]()
        res = await db.photo_galleries.update_one(
            {"id": gallery_id, "status": "published"},
            {"$set": {"status": "draft", "unpublished_at": now, "updated_at": now}})
        if res.modified_count and not standalone(gallery):
            await sessions.gallery_taken_away(g, await _session_of(g, gallery), user, "gallery_unpublished",
                                              {"gallery_id": gallery_id, "title": gallery.get("title")})
        gallery = await _get(g, gallery_id)
    return await _staff_one(g, gallery)


async def _session_words(g: dict, bookings: List[dict], owner_id: str, gallery: Optional[dict] = None) -> dict:
    """What an email says about a gallery's session: only this customer's own pets.
    A gallery added without a session says what was typed when it was added."""
    db = g["db"]
    if gallery and standalone(gallery):
        return {"service_name": "Photography", "date": gallery.get("taken_on") or "", "pets": gallery.get("pet_names") or ""}
    mine = [b for b in bookings if b.get("client_id") == owner_id]
    lead = (mine or bookings or [{}])[0]
    service = await db.services.find_one({"id": lead.get("service_id")}, {"_id": 0, "name": 1}) if lead.get("service_id") else None
    names = [b.get("dog_name") for b in mine if b.get("dog_name")]
    pets = names[0] if len(names) == 1 else (", ".join(names[:-1]) + " and " + names[-1] if names else "")
    return {"service_name": (service or {}).get("name") or lead.get("service_name") or "Photography session",
            "date": lead.get("date") or "", "pets": pets}


async def has_portal_login(g: dict, client_id: Optional[str]) -> bool:
    """Whether the customer can sign in to the portal: a client login linked to them
    (the same link "View as client" uses)."""
    if not client_id:
        return False
    return await g["db"].users.find_one({"client_id": client_id, "role": "client", "active": {"$ne": False}}, {"_id": 1}) is not None


async def _customer(g: dict, gallery: dict) -> Optional[dict]:
    """The gallery's customer, when they are still on file and have an email address."""
    db = g["db"]
    row = await db.clients.find_one({"id": gallery.get("client_id"), "deleted_at": {"$in": [None, ""]}},
                                    {"_id": 0, "id": 1, "name": 1, "email": 1})
    return row if row and (row.get("email") or "").strip() else None


async def notify(g: dict, gallery_id: str, user: Optional[dict], *, resend: bool = False) -> dict:
    """Email the customer that their gallery is ready.

    Once per gallery: pressing it again, or publishing a second time, sends
    nothing more. `resend` is staff asking for another on purpose; whatever
    was still waiting is dropped first so two can never go.
    Refused for a gallery the customer can't open (a draft, or expired).
    """
    db, mail = g["db"], g["email_service"]
    gallery = await _get(g, gallery_id)
    if gallery.get("status") != "published":
        raise HTTPException(status_code=409, detail="Publish this gallery first. A customer is only told about a gallery they can open.")
    if expired(gallery, g["business_today"]().isoformat()):
        raise HTTPException(status_code=409, detail="This gallery's expiry date has passed. Change the date before telling the customer.")
    customer = await _customer(g, gallery)
    if not customer:
        raise HTTPException(status_code=409, detail=(
            "This customer has no email address on file, so they can't be emailed. "
            "The gallery is in their portal; let them know another way, or add an email to their profile."))
    state = (await notifications(g, [gallery]))[gallery_id]["state"]
    if not resend and state in ("sent", "queued"):
        return await _staff_one(g, gallery)          # already told, or about to be
    key = f"{READY}:{gallery_id}"
    if resend:
        await db.email_outbox.delete_many(
            {"status": "pending", "on_success.meta.kind": READY, "on_success.meta.gallery_id": gallery_id})
        key = f"{key}:resend:{uuid.uuid4().hex[:12]}"
    bookings = await _session_of(g, gallery)
    await mail.send_photo_gallery_ready(customer, gallery, await _session_words(g, bookings, customer["id"], gallery), delivery_key=key,
                                        direct=not await has_portal_login(g, customer["id"]))
    after = (await notifications(g, [gallery]))[gallery_id]
    went = await db.notification_log.find_one({"key": key}, {"_id": 1}) is not None
    if not went and after["state"] != "queued":
        # Neither sent nor safely waiting: say so rather than leave staff guessing.
        why = getattr(mail, "last_send_error", None)
        # 424, not 502: Cloudflare replaces a 502's body with its own page, so this sentence would never be read.
        raise HTTPException(status_code=424, detail=(
            "The email could not be sent or saved to send later" + (f" ({why})" if why else "")
            + ". The gallery is still published. Try again in a moment."))
    if bookings:
        await sessions.move_forward(g, bookings, "gallery_delivered", user, "gallery_notified",
                                    {"gallery_id": gallery_id, "title": gallery.get("title"), "again": bool(resend),
                                     "waiting": not went})
    return await _staff_one(g, gallery)


async def deliver(g: dict, gallery_id: str, user: Optional[dict]) -> dict:
    """Publish and tell the customer, in one press. Publishing stands even if
    the customer has no email address; the answer then says so (`no_email`)."""
    out = await publish(g, gallery_id, user)
    if (out.get("notification") or {}).get("state") == "no_email":
        return out
    return await notify(g, gallery_id, user)


async def run_expiry_reminders(g: dict) -> dict:
    """Daily: one "closing soon" email for each published gallery whose
    expiry date is within the studio's reminder window. Once per gallery and
    date (move the date and it can remind again); never for one published
    today, whose "ready" email already carries the date."""
    db, mail = g["db"], g["email_service"]
    cfg = await studio_settings.live_config(g)
    days = int(cfg.get("expiry_reminder_days") or 0)
    if days <= 0:
        return {"sent": 0}
    today = g["business_today"]()
    rows = await db.photo_galleries.find(
        {"status": "published", "expires_on": {"$gte": today.isoformat(), "$lte": (today + timedelta(days=days)).isoformat()}},
        {"_id": 0}).to_list(500)
    done = 0
    for gallery in rows:
        try:
            if str(gallery.get("published_at") or "")[:10] >= today.isoformat():
                continue
            key = f"{EXPIRING}:{gallery['id']}:{gallery['expires_on']}"
            if await db.notification_log.find_one({"key": key}, {"_id": 1}) or \
                    await db.email_outbox.find_one({"key": key}, {"_id": 1}):
                continue
            customer = await _customer(g, gallery)
            if not customer:
                continue
            by_key = await sessions.bookings_by_key(g, [gallery["session_key"]])
            words = await _session_words(g, by_key.get(gallery["session_key"]) or [], customer["id"], gallery)
            await mail.send_photo_gallery_expiring(customer, gallery, words, delivery_key=key,
                                                   direct=not await has_portal_login(g, customer["id"]))
            done += 1
        except Exception as exc:   # one bad row never stops the rest
            g["logger"].warning("photo gallery expiry reminder failed for %s: %s", gallery.get("id"), exc)
    return {"sent": done}


async def remove(g: dict, gallery_id: str, user: dict) -> dict:
    """Remove the link from this app. The gallery itself, on its gallery site, is untouched."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    bookings = await _session_of(g, gallery)
    if await deletion_log.delete_one(db, "photo_galleries", {"id": gallery_id}) and bookings:
        await sessions.gallery_taken_away(g, bookings, user, "gallery_removed",
                                          {"gallery_id": gallery_id, "title": gallery.get("title")})
    return {"ok": True}


async def client_list(g: dict, client_id: str) -> List[dict]:
    """A client's own published galleries, newest first. The link (and PIN)
    are left out of one whose expiry date has passed."""
    db = g["db"]
    if not client_id:
        return []
    rows = await db.photo_galleries.find(
        {"client_id": client_id, "status": "published"}, {"_id": 0}).sort("delivered_at", -1).to_list(200)
    if not rows:
        return []
    today = g["business_today"]().isoformat()
    by_key = await sessions.bookings_by_key(g, [r["session_key"] for r in rows])
    service_ids = list({b.get("service_id") for group in by_key.values() for b in group if b.get("service_id")})
    services = {s["id"]: s.get("name") for s in await db.services.find(
        {"id": {"$in": service_ids}}, {"_id": 0, "id": 1, "name": 1}).to_list(len(service_ids) or 1)}
    out = []
    for r in rows:
        bookings = by_key.get(r["session_key"]) or []
        mine = [b for b in bookings if b.get("client_id") == client_id]   # never another family's dogs
        lead = (mine or bookings or [{}])[0]
        gone = expired(r, today)
        alone = standalone(r)   # no session: what was typed when it was added
        out.append({
            "id": r["id"], "title": r.get("title") or "Your photos",
            "session_name": "Photography" if alone else services.get(lead.get("service_id")) or lead.get("service_name") or "Photography session",
            "session_date": r.get("taken_on") if alone else lead.get("date"),
            "pets": ([r["pet_names"]] if r.get("pet_names") else []) if alone else [b.get("dog_name") or "" for b in mine if b.get("dog_name")],
            "status": "expired" if gone else "ready",
            "expires_on": r.get("expires_on"), "delivered_at": r.get("delivered_at"),
            "cover_image": r.get("cover_image"),
            "url": None if gone else r.get("url"),
            "gallery_pin": "" if gone else (r.get("gallery_pin") or ""),
            # The gallery site's name, so the button can say where it opens.
            "provider_label": providers.label(r.get("provider")),
        })
    return out
