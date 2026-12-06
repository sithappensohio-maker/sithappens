"""A customer's private gallery: a link to a Pixieset collection.

The photos, proofing, favourites, downloads and product sales all happen on
Pixieset. This app holds the link, says which customer may open it, and shows
it to that customer once staff publish it.

Rules:
  - A gallery belongs to one session and one customer of that session.
  - Only a published gallery reaches a customer, and only its own customer:
    `client_list` is the one read a client's screen uses, and it filters on
    the signed-in client's id.
  - The link is checked when it is saved (providers.clean_link) and is never
    logged. Staff send it as `gallery_link`, which the Audit Log blanks
    (operations/audit_redact); the gallery's PIN is blanked by the same rule.
  - Publishing moves the session to "Gallery delivered"; adding a link moves
    it to "Gallery uploaded". Taking a gallery away steps the session back.
"""
from __future__ import annotations

import io
import uuid
from datetime import date
from typing import Any, Dict, List, Optional

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.photography import providers, sessions, studio_settings
from domains.shop import media as shop_media

MAX_PER_SESSION = 10
MAX_COVER_BYTES = 700 * 1024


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


def staff_view(gallery: dict, *, today: str, with_link: bool) -> dict:
    out = {k: gallery.get(k) for k in (
        "id", "session_key", "booking_id", "client_id", "title", "provider", "status", "expires_on",
        "published_at", "published_by", "delivered_at", "unpublished_at", "created_at", "created_by", "updated_at")}
    out["expired"] = expired(gallery, today)
    out["cover_image"] = gallery.get("cover_image")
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
    return await sessions.session_bookings(g, gallery["booking_id"])


async def for_session(g: dict, booking_id: str, *, with_link: bool) -> List[dict]:
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    rows = await db.photo_galleries.find({"session_key": sessions.key_of(bookings[0])}, {"_id": 0}).sort("created_at", 1).to_list(MAX_PER_SESSION * 2)
    today = g["business_today"]().isoformat()
    return [staff_view(r, today=today, with_link=with_link) for r in rows]


async def attach(g: dict, booking_id: str, body: dict, user: dict) -> dict:
    """Add a gallery's link to a session. It stays a draft, unseen by the
    customer, until it is published."""
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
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
    lead = sessions.lead_of(bookings)
    session_clients = [b.get("client_id") for b in bookings if b.get("client_id")]
    client_id = str(body.get("client_id") or "").strip() or lead.get("client_id")
    if not client_id or client_id not in session_clients:
        raise HTTPException(status_code=400, detail="Choose a customer who is part of this session.")
    provider = providers.get(body.get("provider") or providers.DEFAULT)
    now = g["now_iso"]()
    dogs = ", ".join(b.get("dog_name") or "" for b in bookings if b.get("client_id") == client_id and b.get("dog_name"))
    gallery = {
        "id": str(uuid.uuid4()), "session_key": key, "booking_id": lead["id"], "client_id": client_id,
        "title": str(body.get("title") or "").strip()[:160] or (f"{dogs}'s photos" if dogs else "Your photos"),
        "provider": provider.key,
        "url": provider.clean_link(body.get("gallery_link"), cfg["gallery_domains"]),
        "gallery_pin": str(body.get("gallery_pin") or "").strip()[:60],
        "cover_image": _clean_cover(body.get("cover_image")),
        "expires_on": _clean_expiry(body.get("expires_on")),
        "status": "draft", "published_at": None, "published_by": None, "delivered_at": None, "unpublished_at": None,
        "created_at": now, "created_by": _who(user), "updated_at": now,
    }
    await db.photo_galleries.insert_one(dict(gallery))
    await sessions.move_forward(g, bookings, "gallery_uploaded", user, "gallery_attached",
                                {"gallery_id": gallery["id"], "title": gallery["title"]})
    return staff_view(gallery, today=g["business_today"]().isoformat(), with_link=True)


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
        changes["url"] = providers.get(gallery.get("provider")).clean_link(body.get("gallery_link"), cfg["gallery_domains"])
    if "gallery_pin" in body:
        changes["gallery_pin"] = str(body.get("gallery_pin") or "").strip()[:60]
    if "cover_image" in body:
        changes["cover_image"] = _clean_cover(body.get("cover_image"))
    if "expires_on" in body:
        changes["expires_on"] = _clean_expiry(body.get("expires_on"))
    if "client_id" in body:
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
    return staff_view({**gallery, **changes}, today=g["business_today"]().isoformat(), with_link=True)


async def publish(g: dict, gallery_id: str, user: dict) -> dict:
    """Make a gallery visible to its customer. The first time is its delivery."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    today = g["business_today"]().isoformat()
    if gallery.get("status") != "published":
        if expired(gallery, today):
            raise HTTPException(status_code=409, detail="This gallery's expiry date has passed. Change the date before publishing it.")
        bookings = await _session_of(g, gallery)
        if not sessions.live_of(bookings):
            raise HTTPException(status_code=409, detail="This session was cancelled or missed, so its gallery can't be published.")
        now = g["now_iso"]()
        changes = {"status": "published", "published_at": now, "published_by": _who(user),
                   "delivered_at": gallery.get("delivered_at") or now, "unpublished_at": None, "updated_at": now}
        # Only the save that actually flips it records the delivery (two clicks, one event).
        res = await db.photo_galleries.update_one({"id": gallery_id, "status": {"$ne": "published"}}, {"$set": changes})
        if res.modified_count:
            await sessions.move_forward(g, bookings, "gallery_delivered", user, "gallery_published",
                                        {"gallery_id": gallery_id, "title": gallery.get("title")})
        gallery = await _get(g, gallery_id)
    return staff_view(gallery, today=today, with_link=True)


async def unpublish(g: dict, gallery_id: str, user: dict) -> dict:
    """Take a gallery back out of the customer's portal."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    if gallery.get("status") == "published":
        now = g["now_iso"]()
        res = await db.photo_galleries.update_one(
            {"id": gallery_id, "status": "published"},
            {"$set": {"status": "draft", "unpublished_at": now, "updated_at": now}})
        if res.modified_count:
            await sessions.gallery_taken_away(g, await _session_of(g, gallery), user, "gallery_unpublished",
                                              {"gallery_id": gallery_id, "title": gallery.get("title")})
        gallery = await _get(g, gallery_id)
    return staff_view(gallery, today=g["business_today"]().isoformat(), with_link=True)


async def remove(g: dict, gallery_id: str, user: dict) -> dict:
    """Remove the link from this app. The gallery itself on Pixieset is untouched."""
    db = g["db"]
    gallery = await _get(g, gallery_id)
    bookings = await _session_of(g, gallery)
    if await deletion_log.delete_one(db, "photo_galleries", {"id": gallery_id}):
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
        out.append({
            "id": r["id"], "title": r.get("title") or "Your photos",
            "session_name": services.get(lead.get("service_id")) or lead.get("service_name") or "Photography session",
            "session_date": lead.get("date"),
            "pets": [b.get("dog_name") or "" for b in mine if b.get("dog_name")],
            "status": "expired" if gone else "ready",
            "expires_on": r.get("expires_on"), "delivered_at": r.get("delivered_at"),
            "cover_image": r.get("cover_image"),
            "url": None if gone else r.get("url"),
            "gallery_pin": "" if gone else (r.get("gallery_pin") or ""),
        })
    return out
