"""Shareable report cards: a client chooses to share a visit's photos.

  POST   /portal/bookings/{id}/report-card/share   the owner mints (or gets) the link
  DELETE /portal/bookings/{id}/report-card/share   the owner stops sharing it
  GET    /public/share/visit/{token}                what the public page shows
  GET    /public/share/visit/{token}/photo/{i}      one photo as a real image (social previews)
  GET    /public/share/visit/{token}/page-meta      crawler HTML (nginx routes link-preview bots here)

Nothing is public until the OWNER taps Share; the token is unguessable and
they can take it back. The public page shows the dog's name, the day, the
photos and the mood tags — never the owner's name, the staff note (it can
hold medical or private details), prices or anything else on the booking.
Its "Book a visit" button carries the owner's own referral code, so a
friend who books from it earns them the referral reward.
"""
from __future__ import annotations

import base64
import os
import re
import secrets
from typing import Any, Dict, Optional

from fastapi import Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse

from domains.shop import seo

SERVICE_LABEL = {"daycare": "Daycare", "boarding": "Boarding", "training": "Training", "grooming": "Grooming",
                 "photography": "Photo session"}
DATA_URI = re.compile(r"^data:(image/(?:jpeg|png|webp|gif));base64,(.+)$", re.S)
MAX_PHOTOS = 12


def public_view(booking: dict, *, site_name: str, ref_code: str = "") -> Dict[str, Any]:
    """The only facts that leave the building."""
    rc = booking.get("report_card") or {}
    photos = [p for p in (rc.get("photos") or []) if isinstance(p, str) and DATA_URI.match(p)][:MAX_PHOTOS]
    token = (booking.get("report_card_share") or {}).get("token")
    return {
        "dog_name": booking.get("dog_name") or "",
        "date": str(booking.get("date") or "")[:10],
        "service": SERVICE_LABEL.get(booking.get("service_type") or "", "Visit"),
        "mood_tags": [m for m in (rc.get("mood_tags") or []) if isinstance(m, str)][:12],
        "photo_urls": [f"/api/public/share/visit/{token}/photo/{i}" for i in range(len(photos))],
        "business_name": site_name,
        "ref_code": ref_code,
    }


def shareable(booking: dict) -> bool:
    rc = booking.get("report_card") or {}
    return bool(rc.get("photos") or rc.get("mood_tags"))


def register_share_routes(*, api, server_globals: dict) -> None:
    def _s(name):
        return server_globals[name]

    db = _s("db")
    get_current_user = _s("get_current_user")

    async def _find(q: dict) -> Optional[dict]:
        b = await db.bookings.find_one(q, {"_id": 0})
        if b:
            return b
        return await db.bookings_archive.find_one(q, {"_id": 0})   # an old visit still shares

    async def _owned(booking_id: str, user: dict) -> dict:
        b = await _find({"id": booking_id})
        if not b:
            raise HTTPException(status_code=404, detail="Visit not found.")
        if user.get("role") != "client" or not user.get("client_id") or b.get("client_id") != user["client_id"]:
            raise HTTPException(status_code=403, detail="Only the dog's owner can share this visit.")
        return b

    async def _set(booking_id: str, value: Optional[dict]) -> None:
        op = {"$set": {"report_card_share": value}} if value else {"$unset": {"report_card_share": ""}}
        res = await db.bookings.update_one({"id": booking_id}, op)
        if not res.matched_count:
            await db.bookings_archive.update_one({"id": booking_id}, op)

    @api.post("/portal/bookings/{booking_id}/report-card/share")
    async def share_report_card(booking_id: str, user: dict = Depends(get_current_user)):
        b = await _owned(booking_id, user)
        if not shareable(b):
            raise HTTPException(status_code=400, detail="This visit has no photos or report card to share yet.")
        token = (b.get("report_card_share") or {}).get("token")
        if not token:
            token = secrets.token_urlsafe(16)
            await _set(booking_id, {"token": token, "at": _s("now_iso")()})
        return {"token": token, "url": f"/share/visit/{token}"}

    @api.delete("/portal/bookings/{booking_id}/report-card/share")
    async def unshare_report_card(booking_id: str, user: dict = Depends(get_current_user)):
        await _owned(booking_id, user)
        await _set(booking_id, None)
        return {"ok": True}

    async def _by_token(token: str) -> dict:
        if not token or len(token) > 64:
            raise HTTPException(status_code=404, detail="This link isn't shared any more.")
        b = await _find({"report_card_share.token": token})
        if not b or not shareable(b):
            raise HTTPException(status_code=404, detail="This link isn't shared any more.")
        return b

    async def _ref_for(b: dict) -> str:
        cid = b.get("client_id")
        if not cid:
            return ""
        try:
            return await _s("_ensure_client_referral_code")(cid) or ""
        except Exception:
            return ""

    async def _limit(request: Request) -> None:
        await _s("_enforce_rate_limit")(request, "share_visit", _s("_client_ip")(request), limit=120, window_seconds=60)

    @api.get("/public/share/visit/{token}")
    async def public_shared_visit(token: str, request: Request):
        await _limit(request)
        b = await _by_token(token)
        settings = await _s("get_settings")() or {}
        return public_view(b, site_name=seo.site_name(settings), ref_code=await _ref_for(b))

    @api.get("/public/share/visit/{token}/photo/{index}")
    async def public_shared_photo(token: str, index: int, request: Request):
        await _limit(request)
        b = await _by_token(token)
        photos = [p for p in ((b.get("report_card") or {}).get("photos") or []) if isinstance(p, str) and DATA_URI.match(p)]
        if index < 0 or index >= min(len(photos), MAX_PHOTOS):
            raise HTTPException(status_code=404, detail="No such photo.")
        mime, data = DATA_URI.match(photos[index]).groups()
        try:
            raw = base64.b64decode(data)
        except Exception:
            raise HTTPException(status_code=404, detail="No such photo.")
        return Response(raw, media_type=mime, headers={"Cache-Control": "public, max-age=3600"})

    @api.get("/public/share/visit/{token}/page-meta", response_class=HTMLResponse)
    async def public_shared_visit_meta(token: str, request: Request):
        await _limit(request)
        b = await _by_token(token)
        settings = await _s("get_settings")() or {}
        site = seo.site_name(settings)
        base = seo.base_url(settings, os.environ.get("APP_PUBLIC_URL", "")) or "http://localhost:3000"
        view = public_view(b, site_name=site)
        dog = view["dog_name"] or "Our pup"
        title = f"{dog}'s {view['service'].lower()} day at {site}"
        desc = f"Photos from {dog}'s {view['service'].lower()} at {site}." + (
            f" Mood: {', '.join(view['mood_tags'][:4])}." if view["mood_tags"] else "")
        image = f"{base}{view['photo_urls'][0]}" if view["photo_urls"] else None
        doc = seo.render_document(title=title, description=desc, canonical=f"{base}/share/visit/{token}",
                                  image=image, site=site, og_type="article", body_heading=title,
                                  body_lines=[desc], noindex=True)
        return HTMLResponse(doc, headers={"Cache-Control": "public, max-age=900"})


async def ensure_indexes(db) -> None:
    """A shared link is looked up by its token; without this every open scans every visit."""
    for coll in (db.bookings, db.bookings_archive):
        try:
            await coll.create_index("report_card_share.token", name="report_card_share_token", sparse=True)
        except Exception:   # never block startup over an index
            pass
