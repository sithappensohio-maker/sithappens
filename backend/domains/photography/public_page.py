"""What the public Photography page (/photography) shows, and its pictures.

Everything here is read without signing in, so it only ever returns what a
stranger may see:

  - session types a client could be offered: active, not private, not the
    Photo Specials' own service (the same filter as GET /public/services),
    with how each is priced and paid (fee.describe) and its cover picture;
  - the owner's showcase photos: `photography_gallery` rows marked active.
    These are the samples the owner uploads for exactly this purpose. A
    customer's private gallery (photo_galleries) is never read here;
  - two numbers and a sentence the FAQ needs.

Pictures are served as real images (not base64 inside JSON) at a web size,
from paths with no file extension: production nginx serves image-looking
paths from disk before the API ever sees them.

A session type's cover picture is one small web-sized image kept in
`photo_service_covers` (one row per service); the service only holds its id
(`photo_cover_id`), outside the `photo` block so saving the service from any
screen never drops it.

The cards show that cover in a fixed wide shape, so part of a picture is
cut off. `photo_cover_focus` (beside `photo_cover_id`, for the same reason)
is the spot the owner wants kept in view: `{"x", "y"}`, each 0-100 across
and down the picture. Not set = the middle. It belongs to one picture: a new
cover starts from the middle again unless a spot is sent with it.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import uuid
from collections import OrderedDict
from typing import Optional, Tuple

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.bookings import guards as booking_guards
from domains.photography import fee as session_fee, service_fields, studio_settings
from domains.shop import media as image_pipeline

WEB_SIZE = "pdp"            # 900px on the long edge, WebP (the Shop's own pipeline)
MAX_SHOWCASE = 24
_SHOWN = {"active": True, "service_type": "photography", "is_addon": {"$ne": True},
          **booking_guards.NOT_PHOTO_SPECIAL_ONLY, **service_fields.NOT_PRIVATE}

# Web-sized copies of showcase photos, made on first request. Kept in memory
# only: the photo itself is never changed, so nothing needs to be written.
_web_cache: "OrderedDict[str, Tuple[bytes, str]]" = OrderedDict()
_WEB_CACHE_MAX = 48


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def _web_copy(blob: bytes) -> Tuple[bytes, str, int, int]:
    """(bytes, mime, width, height) of the web-sized copy. Refuses anything that is not really a picture."""
    made = image_pipeline.build_derivatives(blob)[WEB_SIZE]
    return bytes(made["data"]), made["mime"], made["w"], made["h"]


def cover_version(service: Optional[dict]) -> Optional[str]:
    """Changes with every new cover, so a browser's cached copy is replaced."""
    return str((service or {}).get("photo_cover_id") or "")[:8] or None


def _focus(x, y) -> Optional[dict]:
    """A spot as stored: whole numbers 0-100. None = the middle (nothing to store)."""
    try:
        spot = {"x": min(100, max(0, int(round(float(x))))), "y": min(100, max(0, int(round(float(y)))))}
    except (TypeError, ValueError):
        return None
    return None if spot == {"x": 50, "y": 50} else spot


def cover_focus(service: Optional[dict]) -> Optional[dict]:
    """The spot of its cover a session type's card keeps in view, or None for the middle."""
    s = service or {}
    raw = s.get("photo_cover_focus")
    if not s.get("photo_cover_id") or not isinstance(raw, dict):
        return None
    return _focus(raw.get("x"), raw.get("y"))


# ───────────────────────────────────────────── the page

async def page(g: dict) -> dict:
    db = g["db"]
    services = await db.services.find(_SHOWN, {"_id": 0}).to_list(100)
    services.sort(key=service_fields.listing_key)   # group, then its place in the group, then price, then name
    types, today = [], g["business_today"]().isoformat()
    for s in services:
        if service_fields.season_over(s, today):
            continue   # a seasonal session type whose last day has gone is no longer offered
        described = session_fee.describe(s)
        photo = service_fields.of(s)
        types.append({
            "id": s["id"], "name": s.get("name") or "", "description": s.get("description") or "",
            "base_price": round(float(s.get("base_price") or 0), 2),
            "duration_minutes": int(s.get("duration_minutes") or 0),
            "kind_label": service_fields.KIND_LABELS.get(photo.get("session_kind") or "", ""),
            # None for an older session type with no fee of its own: it is priced and paid at check-out.
            "session_fee": described,
            "cover_version": cover_version(s),
            "cover_focus": cover_focus(s),
            # The group the page lists it under, and who may book it ("" = anyone).
            "category": service_fields.category_of(s),
            "eligibility_note": service_fields.GRADUATES_NOTE if service_fields.graduates_only(s) else "",
        })
    photos = await db.photography_gallery.find(
        {"active": True}, {"_id": 0, "id": 1, "title": 1, "caption": 1, "featured": 1, "sort_order": 1}).to_list(500)
    photos.sort(key=lambda p: (not p.get("featured"), p.get("sort_order") or 0))
    cfg = await studio_settings.live_config(g)
    return {
        "session_types": types,
        # Every group in the order the page shows them (a group with no session types is simply not drawn).
        "categories": [{"key": key, "label": label} for key, label in service_fields.CATEGORIES],
        "photos": [{"id": p["id"], "title": p.get("title") or "", "caption": p.get("caption") or ""} for p in photos[:MAX_SHOWCASE]],
        "studio": {"gallery_days": cfg["default_delivery_days"], "fee_notice": session_fee.STANDARD_NOTICE},
    }


# ───────────────────────────────────────────── showcase photos

async def showcase_image(g: dict, photo_id: str) -> Tuple[bytes, str, str]:
    """(bytes, mime, etag) of one active showcase photo at web size."""
    db = g["db"]
    if photo_id in _web_cache:
        # Still has to be showing: a photo the owner switched off stops being served at once.
        if not await db.photography_gallery.find_one({"id": photo_id, "active": True}, {"_id": 1}):
            _web_cache.pop(photo_id, None)
            raise HTTPException(status_code=404, detail="Photo not found")
        _web_cache.move_to_end(photo_id)
        data, mime = _web_cache[photo_id]
        return data, mime, hashlib.sha256(data).hexdigest()[:32]
    row = await db.photography_gallery.find_one({"id": photo_id, "active": True}, {"_id": 0, "data": 1})
    if not row or not row.get("data"):
        raise HTTPException(status_code=404, detail="Photo not found")
    try:
        _mime, blob = image_pipeline.decode_data_url(row["data"])
        data, mime, _w, _h = await asyncio.to_thread(_web_copy, blob)
    except HTTPException:
        raise HTTPException(status_code=404, detail="Photo not found")
    _web_cache[photo_id] = (data, mime)
    while len(_web_cache) > _WEB_CACHE_MAX:
        _web_cache.popitem(last=False)
    return data, mime, hashlib.sha256(data).hexdigest()[:32]


# ───────────────────────────────────────────── session type covers

async def _service(g: dict, service_id: str) -> dict:
    db = g["db"]
    service = await db.services.find_one({"id": service_id, "service_type": "photography"}, {"_id": 0})
    if not service:
        raise HTTPException(status_code=404, detail="Session type not found.")
    return service


async def save_cover(g: dict, service_id: str, data_url: str, user: Optional[dict],
                     focus_x: Optional[float] = None, focus_y: Optional[float] = None) -> dict:
    """Give a session type its cover picture (replacing the one it had).

    The spot kept in view was chosen on the old picture, so it never carries
    over: the new one gets the spot sent with it, or the middle.
    """
    db = g["db"]
    await _service(g, service_id)
    _mime, blob = image_pipeline.decode_data_url(data_url)
    data, mime, w, h = await asyncio.to_thread(_web_copy, blob)
    cover_id, now = str(uuid.uuid4()), g["now_iso"]()
    await db.photo_service_covers.insert_one({
        "id": cover_id, "service_id": service_id, "mime": mime, "b64": base64.b64encode(data).decode("ascii"),
        "w": w, "h": h, "size_bytes": len(data), "created_at": now, "created_by": _who(user)})
    spot = _focus(focus_x, focus_y) if focus_x is not None and focus_y is not None else None
    change = {"$set": {"photo_cover_id": cover_id, **({"photo_cover_focus": spot} if spot else {})}}
    if not spot:
        change["$unset"] = {"photo_cover_focus": ""}
    await db.services.update_one({"id": service_id}, change)
    await deletion_log.delete_many(db, "photo_service_covers", {"service_id": service_id, "id": {"$ne": cover_id}})
    return {"ok": True, "cover_version": cover_id[:8], "cover_focus": spot}


async def set_cover_focus(g: dict, service_id: str, x: float, y: float) -> dict:
    """Choose which part of the cover the cards keep in view. The middle clears it."""
    db = g["db"]
    service = await _service(g, service_id)
    cover_id = service.get("photo_cover_id")
    if not cover_id:
        raise HTTPException(status_code=409, detail="Add a cover picture first, then choose the part to keep in view.")
    spot = _focus(x, y)
    change = {"$set": {"photo_cover_focus": spot}} if spot else {"$unset": {"photo_cover_focus": ""}}
    # Only for the picture the spot was chosen on: one swapped in meanwhile keeps its own.
    done = await db.services.update_one({"id": service_id, "photo_cover_id": cover_id}, change)
    if not done.matched_count:
        raise HTTPException(status_code=409, detail="The cover picture was changed a moment ago. Open the session type again and choose the spot on the new picture.")
    return {"ok": True, "cover_version": cover_id[:8], "cover_focus": spot}


async def remove_cover(g: dict, service_id: str) -> dict:
    db = g["db"]
    await db.services.update_one({"id": service_id}, {"$unset": {"photo_cover_id": "", "photo_cover_focus": ""}})
    await deletion_log.delete_many(db, "photo_service_covers", {"service_id": service_id})
    return {"ok": True, "cover_version": None}


async def cover_image(g: dict, service_id: str, *, public: bool) -> Tuple[bytes, str, str]:
    """(bytes, mime, etag) of a session type's cover. `public` = only for a
    session type a stranger may see (a private one's cover is staff-only)."""
    db = g["db"]
    service = await db.services.find_one({"id": service_id, **(_SHOWN if public else {"service_type": "photography"})},
                                         {"_id": 0, "photo_cover_id": 1})
    cover = await db.photo_service_covers.find_one(
        {"id": service.get("photo_cover_id"), "service_id": service_id}, {"_id": 0, "b64": 1, "mime": 1}
    ) if service and service.get("photo_cover_id") else None
    if not cover:
        raise HTTPException(status_code=404, detail="No cover picture")
    data = base64.b64decode(cover["b64"])
    return data, cover.get("mime") or "image/webp", hashlib.sha256(data).hexdigest()[:32]
