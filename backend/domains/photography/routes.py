"""Photography Studio routes. The rules live beside this file: sessions.py,
galleries.py, external_sales.py and studio_settings.py.

Who may do what is decided here, on the server, from the same permission
matrix as everything else:

    photo_sessions   see sessions; change a session's status, notes, checklist
    photo_galleries  add, publish and remove gallery links (and see the links)
    photo_finance    Pixieset sales
    photo_settings   the studio's settings

A client reaches exactly one route, and it only ever returns their own
published galleries.
"""
from __future__ import annotations

import re
from datetime import datetime
from typing import Dict, List, Optional

from urllib.parse import urlencode

from fastapi import Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse, Response
from pydantic import BaseModel, Field

from domains.photography import (
    catalog, change_rules, client_changes, client_sessions, external_sales, fee, fee_online, galleries, moving, overview, public_page,
    questionnaire, report, session_credit, sessions, shootproof, shootproof_galleries, shootproof_orders, studio_settings,
)
from domains.photography.questionnaire import PhotoQuestionnaireIn
from domains.video_sessions.routes import VideoPayIn as PhotoFeePayIn   # one shape for money taken at the desk


class PhotoFeeWaiveIn(BaseModel):
    reason: str = Field(min_length=1, max_length=300)


class PhotoStageIn(BaseModel):
    stage: str = Field(default="", max_length=40)   # one of sessions.STAGES, or "" to follow the booking again


class PhotoMoveIn(BaseModel):
    date: str = Field(min_length=8, max_length=10)
    time: str = Field(min_length=4, max_length=5)   # "14:30"


class PhotoClientCancelIn(BaseModel):
    agreed: bool = False   # "I have seen what comes back" for a late cancellation


class PhotoNotesIn(BaseModel):
    notes: str = Field(default="", max_length=4000)


class PhotoChecklistIn(BaseModel):
    key: str = Field(min_length=1, max_length=80)
    done: bool = True


class PhotoDeadlineIn(BaseModel):
    deliver_by: Optional[str] = Field(default=None, max_length=10)   # empty = the usual date


class PhotoGalleryIn(BaseModel):
    # `gallery_link` and `gallery_pin` are blanked in the Audit Log (operations/audit_redact).
    gallery_link: str = Field(min_length=1, max_length=600)
    title: str = Field(default="", max_length=160)
    client_id: Optional[str] = Field(default=None, max_length=64)
    gallery_pin: str = Field(default="", max_length=60)
    cover_image: Optional[str] = None
    expires_on: Optional[str] = Field(default=None, max_length=10)


class PhotoClientGalleryIn(BaseModel):
    """A gallery for a customer who has no session in this app, by pasting its link."""
    client_id: str = Field(min_length=1, max_length=64)
    gallery_link: str = Field(min_length=1, max_length=600)
    title: str = Field(default="", max_length=160)
    pet_names: str = Field(default="", max_length=120)          # free text: the pets may not be on file
    taken_on: Optional[str] = Field(default=None, max_length=10)
    gallery_pin: str = Field(default="", max_length=60)
    cover_image: Optional[str] = None
    expires_on: Optional[str] = Field(default=None, max_length=10)


class PhotoClientShootProofGalleryIn(BaseModel):
    """The same, made in ShootProof by the app. No link: ShootProof gives it."""
    client_id: str = Field(min_length=1, max_length=64)
    title: str = Field(default="", max_length=160)
    pet_names: str = Field(default="", max_length=120)
    taken_on: Optional[str] = Field(default=None, max_length=10)
    expires_on: Optional[str] = Field(default=None, max_length=10)
    request_id: str = Field(default="", max_length=64)          # the screen's mark for this press: twice = one gallery


class PhotoGalleryEditIn(BaseModel):
    """Only the fields that are sent change."""
    gallery_link: Optional[str] = Field(default=None, max_length=600)
    title: Optional[str] = Field(default=None, max_length=160)
    client_id: Optional[str] = Field(default=None, max_length=64)
    gallery_pin: Optional[str] = Field(default=None, max_length=60)
    cover_image: Optional[str] = None
    expires_on: Optional[str] = Field(default=None, max_length=10)


class PhotoExternalSaleIn(BaseModel):
    order_ref: str = Field(min_length=1, max_length=80)
    order_date: str = Field(min_length=8, max_length=10)
    gross: float = Field(gt=0, le=external_sales.MAX_AMOUNT)
    discounts: float = Field(default=0, ge=0, le=external_sales.MAX_AMOUNT)
    sales_tax: float = Field(default=0, ge=0, le=external_sales.MAX_AMOUNT)
    costs: float = Field(default=0, ge=0, le=external_sales.MAX_AMOUNT)
    fees: float = Field(default=0, ge=0, le=external_sales.MAX_AMOUNT)
    refunds: float = Field(default=0, ge=0, le=external_sales.MAX_AMOUNT)
    paid_out_on: Optional[str] = Field(default=None, max_length=10)
    booking_id: Optional[str] = Field(default=None, max_length=64)
    client_id: Optional[str] = Field(default=None, max_length=64)
    customer_name: str = Field(default="", max_length=160)
    notes: str = Field(default="", max_length=1000)
    # The gallery site the order was placed on ("shootproof", "pixieset"). Left out: a new order is on
    # the studio's current site, and an order being edited keeps the one it has.
    provider: Optional[str] = Field(default=None, max_length=20)


class PhotoShootProofBrandIn(BaseModel):
    brand_id: str = Field(min_length=1, max_length=64)


class PhotoShootProofPriceSheetIn(BaseModel):
    price_sheet_id: Optional[str] = Field(default=None, max_length=64)   # empty = new galleries are for viewing only


class PhotoShootProofGalleryIn(BaseModel):
    """A gallery the app makes in ShootProof. No link: ShootProof gives it."""
    client_id: Optional[str] = Field(default=None, max_length=64)
    title: str = Field(default="", max_length=160)
    expires_on: Optional[str] = Field(default=None, max_length=10)


class PhotoStudioSettingsIn(BaseModel):
    dashboard_url: str = Field(default="", max_length=500)
    gallery_domains: List[str] = Field(default_factory=list, max_length=studio_settings.MAX_DOMAINS)
    default_delivery_days: int = Field(default=studio_settings.DEFAULT_DELIVERY_DAYS, ge=1, le=120)
    checklist: List[str] = Field(default_factory=list, max_length=studio_settings.MAX_CHECKLIST)
    expiry_reminder_days: Optional[int] = Field(default=None, ge=0, le=60)   # 0 = no reminder; not sent = unchanged


class PhotoGalleryNotifyIn(BaseModel):
    resend: bool = False


class PhotoCoverIn(BaseModel):
    """`data` is a base64 data URL (`data:image/jpeg;base64,...`), like every other picture upload."""
    data: str = Field(min_length=10)
    # The part of the picture the cards keep in view, 0-100 across and down. Left out = the middle.
    focus_x: Optional[float] = Field(default=None, ge=0, le=100)
    focus_y: Optional[float] = Field(default=None, ge=0, le=100)


class PhotoCoverFocusIn(BaseModel):
    x: float = Field(ge=0, le=100)
    y: float = Field(ge=0, le=100)


def register_photography_routes(*, api, server_globals: dict) -> dict:
    g = server_globals
    fee_online.configure(server_globals=g)
    get_current_user = g["get_current_user"]
    staff_only = g["require_employee_or_admin"]
    perm = g["require_admin_and_permission"]
    sessions_staff, gallery_staff = perm("photo_sessions"), perm("photo_galleries")
    finance_staff, settings_staff = perm("photo_finance"), perm("photo_settings")

    def _sees_links(user: dict) -> bool:
        return bool(g["_perms_for"](user).get("photo_galleries"))

    def _need(user: dict, key: str) -> None:
        if not g["_perms_for"](user).get(key):
            raise HTTPException(status_code=403, detail=f"Missing permission: {key}")

    async def _fee_view(booking_id: str, *, staff: bool) -> dict:
        bookings, session_fee = await fee.load(g, booking_id)
        out = fee.view(session_fee, bookings, staff=staff)
        if out.get("applies"):
            # A photo session credit the payer could put on it right now (None when there is none to offer).
            out["use_credit"] = await session_credit.offer(g, bookings, session_fee)
        if staff and session_fee and sessions.live_of(bookings):
            # What cancelling it right now would do to the fee (the cancel box offers both ways).
            tz = g["BUSINESS_TZ"]
            out["cancel_now"] = {
                **change_rules.cancel_terms(bookings, session_fee, now=datetime.now(tz), tz=tz),
                # Only the cancel that ends the session moves its money: one dog of two leaving does not.
                "ends_session": [b["id"] for b in sessions.live_of(bookings)] == [booking_id]}
        return out

    async def _session_view(booking_id: str, user: dict) -> dict:
        out = await sessions.detail(g, booking_id)
        out["galleries"] = await galleries.for_session(g, booking_id, with_link=_sees_links(user))
        # Whether "Create ShootProof gallery" can be offered here (connected, and a studio is chosen).
        ready = await shootproof_galleries.status(g)
        out["shootproof"] = {"ready": ready["ready"], "for_sale": bool(ready["price_sheet"]),
                             "price_sheet_name": (ready["price_sheet"] or {}).get("name") or ""}
        out["questionnaire"] = await questionnaire.read(g, booking_id, user)
        out["fee"] = await _fee_view(booking_id, staff=True)   # payment status, apart from the production status
        return out

    # ------------------------------------------------------------ sessions

    @api.get("/admin/photography/overview")
    async def admin_photo_overview(user: dict = Depends(sessions_staff)):
        """The studio's first screen. Money tiles only for someone who may see photography money."""
        return await overview.build(g, with_money=bool(g["_perms_for"](user).get("photo_finance")))

    @api.get("/admin/photography/report")
    async def admin_photo_report(start: str = Query(...), end: str = Query(...), user: dict = Depends(sessions_staff)):
        """Sessions, galleries and (for someone who may see photography money) fees and Pixieset sales for a period."""
        return await report.build(g, start, end, with_money=bool(g["_perms_for"](user).get("photo_finance")))

    @api.get("/admin/photography/sessions")
    async def admin_photo_sessions(start: str = Query(...), end: str = Query(...), user: dict = Depends(sessions_staff)):
        """Every photography session between two dates."""
        await fee.release_lapsed(g)   # unpaid holds that ran out leave the list
        return {"sessions": await sessions.listing(g, start, end)}

    @api.get("/admin/photography/sessions/production")
    async def admin_photo_production(user: dict = Depends(sessions_staff)):
        """Photographed, gallery not delivered yet: the editing and gallery queues."""
        rows = await sessions.production(g)
        return {
            "awaiting_editing": [s for s in rows if s["status"] in sessions.AWAITING_EDIT],
            "awaiting_gallery": [s for s in rows if s["status"] in sessions.AWAITING_GALLERY],
            "overdue": [s for s in rows if s["overdue"]],
        }

    @api.get("/admin/photography/sessions/{booking_id}")
    async def admin_photo_session(booking_id: str, user: dict = Depends(sessions_staff)):
        return await _session_view(booking_id, user)

    @api.post("/admin/photography/sessions/{booking_id}/stage")
    async def admin_photo_session_stage(booking_id: str, body: PhotoStageIn, user: dict = Depends(sessions_staff)):
        await sessions.set_stage(g, booking_id, body.stage, user)
        return await _session_view(booking_id, user)

    @api.post("/admin/photography/sessions/{booking_id}/move")
    async def admin_photo_session_move(booking_id: str, body: PhotoMoveIn, user: dict = Depends(sessions_staff)):
        """A new day or time for the whole session (every pet together). The customer is emailed."""
        _need(user, "booking_edit")
        await moving.move(g, booking_id, body.date, body.time, user)
        return await _session_view(booking_id, user)

    @api.put("/admin/photography/sessions/{booking_id}/notes")
    async def admin_photo_session_notes(booking_id: str, body: PhotoNotesIn, user: dict = Depends(sessions_staff)):
        await sessions.save_notes(g, booking_id, body.notes, user)
        return await _session_view(booking_id, user)

    @api.post("/admin/photography/sessions/{booking_id}/checklist")
    async def admin_photo_session_checklist(booking_id: str, body: PhotoChecklistIn, user: dict = Depends(sessions_staff)):
        await sessions.tick(g, booking_id, body.key, body.done, user)
        return await _session_view(booking_id, user)

    @api.put("/admin/photography/sessions/{booking_id}/deadline")
    async def admin_photo_session_deadline(booking_id: str, body: PhotoDeadlineIn, user: dict = Depends(sessions_staff)):
        await sessions.set_deadline(g, booking_id, body.deliver_by, user)
        return await _session_view(booking_id, user)

    # ------------------------------------------------------ the session fee
    #
    # Taking money is its own permission (take_payments), as everywhere else:
    # the person at the desk takes the fee without needing the studio screens.

    @api.get("/admin/photography/sessions/{booking_id}/fee")
    async def admin_photo_fee(booking_id: str, user: dict = Depends(staff_only)):
        perms = g["_perms_for"](user)   # (booking_edit: whoever cancels a session sees what the cancel does to its fee)
        if not (perms.get("take_payments") or perms.get("photo_sessions") or perms.get("booking_edit")):
            raise HTTPException(status_code=403, detail="Missing permission: take_payments or photo_sessions")
        await fee.release_lapsed(g)
        return await _fee_view(booking_id, staff=True)

    @api.post("/admin/photography/sessions/{booking_id}/fee/pay")
    async def admin_photo_fee_pay(booking_id: str, body: PhotoFeePayIn, user: dict = Depends(staff_only)):
        """Take the session fee in person: cash, a check, Venmo, the card reader, or a split."""
        _need(user, "take_payments")
        done = await fee.pay(g, booking_id, user, tenders=body.parts(), workstation_id=body.workstation_id)
        return {**await _fee_view(booking_id, staff=True),
                "taken": {"amount": done["amount"], "change": done["change"], "receipt_id": done["receipt_id"],
                          "pos_open_drawer_token": done["open_drawer_token"],
                          "pos_print_receipt_token": done["print_receipt_token"]}}

    @api.post("/admin/photography/sessions/{booking_id}/fee/waive")
    async def admin_photo_fee_waive(booking_id: str, body: PhotoFeeWaiveIn, user: dict = Depends(staff_only)):
        """No fee for this session. Giving a session away is a price decision."""
        _need(user, "pricing")
        await fee.waive(g, booking_id, user, body.reason)
        return await _fee_view(booking_id, staff=True)

    @api.post("/admin/photography/sessions/{booking_id}/fee/credit")
    async def admin_photo_fee_credit(booking_id: str, user: dict = Depends(staff_only)):
        """Pay the session with one of the client's photo session credits (extra pets still pay their fee)."""
        _need(user, "take_payments")
        await session_credit.use(g, booking_id, user)
        return await _fee_view(booking_id, staff=True)

    @api.post("/admin/photography/sessions/{booking_id}/fee/money-given-back")
    async def admin_photo_fee_given_back(booking_id: str, body: PhotoFeePayIn, user: dict = Depends(staff_only)):
        """Staff handed back what the app could not send back itself, for a cancelled session."""
        _need(user, "take_payments")
        done = await fee.give_back(g, booking_id, user, method=body.method, workstation_id=body.workstation_id)
        back = {"amount": done["amount"], "pos_open_drawer_token": done["open_drawer_token"]}
        # `taken` as well: the desk's one payment screen reads the same key for money in either direction.
        return {**await _fee_view(booking_id, staff=True), "given_back": back, "taken": back}

    @api.get("/portal/photography/sessions")
    async def portal_photo_sessions(user: dict = Depends(get_current_user)):
        """The signed-in client's own sessions: coming up, and photographed. Nobody else's."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        return await client_sessions.mine(g, user["client_id"])

    @api.get("/portal/photography/sessions/{booking_id}/fee")
    async def portal_photo_fee(booking_id: str, user: dict = Depends(get_current_user)):
        """A client's own session: what the fee is, whether it is paid, and how to pay it online."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        bookings, session_fee = await fee.load(g, booking_id)
        if user["client_id"] not in [b.get("client_id") for b in bookings] + [b.get("bill_to_client_id") for b in bookings]:
            raise HTTPException(status_code=404, detail="Photography session not found.")
        mine = fee.payer_of(bookings)["client_id"] == user["client_id"]   # only the payer's own credits are offered
        return {**fee.view(session_fee, bookings, staff=False),
                "use_credit": await session_credit.offer(g, bookings, session_fee) if mine else None}

    @api.post("/portal/photography/sessions/{booking_id}/fee/credit")
    async def portal_photo_fee_credit(booking_id: str, user: dict = Depends(get_current_user)):
        """Use one of my photo session credits on my own session."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        bookings = await sessions.session_bookings(g, booking_id)
        if not bookings or fee.payer_of(bookings)["client_id"] != user["client_id"]:
            raise HTTPException(status_code=404, detail="Photography session not found.")
        await session_credit.use(g, booking_id, user)
        bookings, session_fee = await fee.load(g, booking_id)
        return {**fee.view(session_fee, bookings, staff=False), "use_credit": None}

    # A client changing their own booked session (change_rules.py says when they may).

    @api.post("/portal/photography/sessions/{booking_id}/cancel")
    async def portal_photo_session_cancel(booking_id: str, body: PhotoClientCancelIn, user: dict = Depends(get_current_user)):
        """Cancel my session. A late cancellation that keeps part of the fee is
        refused until `agreed` says the client has seen the amounts."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        return await client_changes.cancel(g, booking_id, user, body.agreed)

    @api.post("/portal/photography/sessions/{booking_id}/move")
    async def portal_photo_session_move(booking_id: str, body: PhotoMoveIn, user: dict = Depends(get_current_user)):
        """Move my session to another time, where its terms include a move."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        await moving.client_move(g, booking_id, body.date, body.time, user)
        return {"ok": True}

    # ------------------------------------------------------- questionnaire

    @api.get("/photography/questionnaire")
    async def photo_questionnaire_questions(user: dict = Depends(get_current_user)):
        """The questions and the consent wording, for whichever screen asks them."""
        return {"questions": questionnaire.questions(), "consent_text": questionnaire.CONSENT_TEXT}

    @api.put("/admin/photography/sessions/{booking_id}/questionnaire")
    async def admin_photo_session_questionnaire(booking_id: str, body: PhotoQuestionnaireIn, user: dict = Depends(sessions_staff)):
        """Staff fill it in for a client (a booking taken by phone)."""
        await questionnaire.save(g, booking_id, body.model_dump(), user)
        return await _session_view(booking_id, user)

    def _client_only(user: dict) -> None:
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")

    @api.get("/portal/photography/sessions/{booking_id}/questionnaire")
    async def portal_photo_questionnaire(booking_id: str, user: dict = Depends(get_current_user)):
        _client_only(user)
        return await questionnaire.read(g, booking_id, user)

    @api.put("/portal/photography/sessions/{booking_id}/questionnaire")
    async def portal_photo_questionnaire_save(booking_id: str, body: PhotoQuestionnaireIn, user: dict = Depends(get_current_user)):
        """A client's answers for their own session. Marketing consent is optional."""
        _client_only(user)
        return await questionnaire.save(g, booking_id, body.model_dump(), user)

    # ----------------------------------------------------------- galleries

    @api.post("/admin/photography/sessions/{booking_id}/galleries")
    async def admin_photo_gallery_attach(booking_id: str, body: PhotoGalleryIn, user: dict = Depends(gallery_staff)):
        return await galleries.attach(g, booking_id, body.model_dump(), user)

    @api.post("/admin/photography/sessions/{booking_id}/galleries/shootproof")
    async def admin_photo_gallery_make(booking_id: str, body: PhotoShootProofGalleryIn, user: dict = Depends(gallery_staff)):
        """Make this session's gallery in ShootProof (switched off until it is delivered) and add it here as a draft."""
        return await shootproof_galleries.create_for_session(g, booking_id, body.model_dump(), user)

    # ── galleries for a customer with no session here (photos from before the app, or with no booking)
    async def _shootproof_ready() -> dict:
        return await shootproof_galleries.ready_words(g)

    @api.get("/admin/photography/client-galleries")
    async def admin_photo_client_galleries(user: dict = Depends(gallery_staff)):
        return {"galleries": await galleries.standalone_list(g, with_link=True), "shootproof": await _shootproof_ready()}

    @api.post("/admin/photography/client-galleries")
    async def admin_photo_client_gallery_add(body: PhotoClientGalleryIn, user: dict = Depends(gallery_staff)):
        return await galleries.add_for_client(g, body.model_dump(), user)

    @api.post("/admin/photography/client-galleries/shootproof")
    async def admin_photo_client_gallery_make(body: PhotoClientShootProofGalleryIn, user: dict = Depends(gallery_staff)):
        """Make the gallery in ShootProof (switched off until it is delivered) and add it here as a draft."""
        return await shootproof_galleries.create_for_client(g, body.model_dump(), user)

    @api.get("/admin/photography/client-search")
    async def admin_photo_client_search(q: str = "", user: dict = Depends(gallery_staff)):
        """Customers by name, for choosing whose gallery it is. Names only: whether an
        email address is on file is said (ShootProof needs one), the address is not."""
        words = " ".join(str(q or "").split())[:60]
        if len(words) < 2:
            return {"clients": []}
        db = g["db"]
        rows = await db.clients.find({"name": {"$regex": re.escape(words), "$options": "i"}, "deleted_at": {"$in": [None, ""]}},
                                     {"_id": 0, "id": 1, "name": 1, "email": 1}).sort("name", 1).to_list(12)
        ids = [r["id"] for r in rows]
        pets: Dict[str, List[str]] = {}
        if ids:
            async for dog in db.dogs.find({"owner_id": {"$in": ids}, "deleted_at": {"$in": [None, ""]}}, {"_id": 0, "owner_id": 1, "name": 1}):
                if dog.get("name"):
                    pets.setdefault(dog["owner_id"], []).append(dog["name"])
        return {"clients": [{"id": r["id"], "name": r.get("name") or "", "has_email": bool(str(r.get("email") or "").strip()),
                             "pets": sorted(pets.get(r["id"]) or [])[:8]} for r in rows]}

    @api.put("/admin/photography/galleries/{gallery_id}")
    async def admin_photo_gallery_edit(gallery_id: str, body: PhotoGalleryEditIn, user: dict = Depends(gallery_staff)):
        return await galleries.update(g, gallery_id, body.model_dump(exclude_unset=True), user)

    @api.post("/admin/photography/galleries/{gallery_id}/cover/shootproof")
    async def admin_photo_gallery_cover_from_shootproof(gallery_id: str, user: dict = Depends(gallery_staff)):
        """Use the gallery's cover photo in ShootProof (or its first photo) as its cover here."""
        return await shootproof_galleries.use_cover(g, gallery_id, user)

    @api.post("/admin/photography/galleries/{gallery_id}/publish")
    async def admin_photo_gallery_publish(gallery_id: str, user: dict = Depends(gallery_staff)):
        return await galleries.publish(g, gallery_id, user)

    @api.post("/admin/photography/galleries/{gallery_id}/deliver")
    async def admin_photo_gallery_deliver(gallery_id: str, user: dict = Depends(gallery_staff)):
        """Publish and email the customer in one press (the email goes once)."""
        return await galleries.deliver(g, gallery_id, user)

    @api.post("/admin/photography/galleries/{gallery_id}/notify")
    async def admin_photo_gallery_notify(gallery_id: str, body: PhotoGalleryNotifyIn, user: dict = Depends(gallery_staff)):
        """Email the customer about a published gallery; `resend` sends another on purpose."""
        return await galleries.notify(g, gallery_id, user, resend=bool(body.resend))

    @api.post("/admin/photography/galleries/{gallery_id}/unpublish")
    async def admin_photo_gallery_unpublish(gallery_id: str, user: dict = Depends(gallery_staff)):
        return await galleries.unpublish(g, gallery_id, user)

    @api.delete("/admin/photography/galleries/{gallery_id}")
    async def admin_photo_gallery_remove(gallery_id: str, user: dict = Depends(gallery_staff)):
        return await galleries.remove(g, gallery_id, user)

    @api.get("/portal/photography/galleries")
    async def portal_photo_galleries(user: dict = Depends(get_current_user)):
        """The signed-in client's own published galleries. Nobody else's, ever."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        return {"galleries": await galleries.client_list(g, user["client_id"])}

    # ------------------------------------------------ the public page

    def _image(found: tuple, request: Request) -> Response:
        data, mime, etag = found
        headers = {"Cache-Control": "public, max-age=3600", "ETag": f'"{etag}"'}
        if request.headers.get("if-none-match") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
        return Response(content=data, media_type=mime, headers=headers)

    async def _picture_limit(request: Request) -> None:
        await g["_enforce_rate_limit"](request, "public_photography_media", g["_client_ip"](request), limit=300, window_seconds=60)

    @api.get("/public/photography")
    async def public_photography_page():
        """The logged-out Photography page: session types a client can book, the
        owner's showcase photos, and the studio's FAQ facts. No auth."""
        return await public_page.page(g)

    @api.get("/public/photography/photos/{photo_id}")
    async def public_photography_photo(photo_id: str, request: Request):
        """One showcase photo (never a customer's gallery), web-sized."""
        await _picture_limit(request)
        return _image(await public_page.showcase_image(g, photo_id), request)

    @api.get("/public/photography/covers/{service_id}")
    async def public_photography_cover(service_id: str, request: Request):
        await _picture_limit(request)
        return _image(await public_page.cover_image(g, service_id, public=True), request)

    @api.get("/admin/photography/services/{service_id}/cover")
    async def admin_photo_cover(service_id: str, request: Request, user: dict = Depends(settings_staff)):
        """The cover as staff see it, including a private session type's."""
        return _image(await public_page.cover_image(g, service_id, public=False), request)

    @api.post("/admin/photography/services/{service_id}/cover")
    async def admin_photo_cover_save(service_id: str, body: PhotoCoverIn, user: dict = Depends(settings_staff)):
        return await public_page.save_cover(g, service_id, body.data, user, body.focus_x, body.focus_y)

    @api.put("/admin/photography/services/{service_id}/cover/focus")
    async def admin_photo_cover_focus(service_id: str, body: PhotoCoverFocusIn, user: dict = Depends(settings_staff)):
        """Which part of the cover the cards keep in view."""
        return await public_page.set_cover_focus(g, service_id, body.x, body.y)

    @api.delete("/admin/photography/services/{service_id}/cover")
    async def admin_photo_cover_remove(service_id: str, user: dict = Depends(settings_staff)):
        return await public_page.remove_cover(g, service_id)

    # ------------------------------------------------------ the ShootProof connection (shootproof.py)

    def _owner_only(user: dict) -> None:
        # Connecting hands this app lasting access to the owner's ShootProof
        # account, so it is the owner's login only, whatever a staff member's
        # permissions say.
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="Only the owner's login can connect or disconnect ShootProof.")

    @api.get("/admin/photography/shootproof")
    async def admin_photo_shootproof(user: dict = Depends(settings_staff)):
        """Whether ShootProof is connected, as which account, for which studio, and what new galleries sell from. Never a key."""
        return await shootproof_galleries.status(g)

    @api.get("/admin/photography/shootproof/price-sheets")
    async def admin_photo_shootproof_price_sheets(user: dict = Depends(settings_staff)):
        """The studio's ShootProof price sheets, read from ShootProof now."""
        _owner_only(user)
        return {"price_sheets": await shootproof_galleries.price_sheets(g)}

    @api.put("/admin/photography/shootproof/price-sheet")
    async def admin_photo_shootproof_price_sheet(body: PhotoShootProofPriceSheetIn, user: dict = Depends(settings_staff)):
        """Which price sheet a new gallery is for sale with (none = for viewing only)."""
        _owner_only(user)
        return await shootproof_galleries.choose_price_sheet(g, body.price_sheet_id)

    @api.post("/admin/photography/shootproof/connect")
    async def admin_photo_shootproof_connect(user: dict = Depends(settings_staff)):
        """Where to send the owner's browser so ShootProof can ask them to allow this app."""
        _owner_only(user)
        return {"url": shootproof.connect_url(g, user)}

    @api.post("/admin/photography/shootproof/check")
    async def admin_photo_shootproof_check(user: dict = Depends(settings_staff)):
        """Ask ShootProof whose account this is and which studios it can use: the test that the connection works."""
        _owner_only(user)
        try:
            await shootproof.check(g)
        except shootproof.ShootProofError as exc:
            if not exc.reconnect:   # a reconnect error already wrote its own note
                await shootproof._note_error(g, str(exc), broken=False)
        return await shootproof_galleries.status(g)

    @api.put("/admin/photography/shootproof/brand")
    async def admin_photo_shootproof_brand(body: PhotoShootProofBrandIn, user: dict = Depends(settings_staff)):
        """Which of the account's studios this app works with (only asked when there is more than one)."""
        _owner_only(user)
        await shootproof.choose_brand(g, body.brand_id)
        return await shootproof_galleries.status(g)

    @api.post("/admin/photography/shootproof/disconnect")
    async def admin_photo_shootproof_disconnect(user: dict = Depends(settings_staff)):
        _owner_only(user)
        await shootproof.disconnect(g)
        return await shootproof_galleries.status(g)

    @api.get("/photography/shootproof/callback")
    async def photo_shootproof_callback(code: str = Query(default=""), state: str = Query(default=""),
                                        error: str = Query(default="")):
        """ShootProof sends the owner's browser back here. No login is sent
        with a redirect, so the signed `state` is what proves who started it.
        Always ends on the Photography Studio's Settings, which says how it went."""
        back = f"{shootproof.app_url()}/admin/photography"
        if error or not code:
            why = "You didn't allow it on ShootProof's screen, so nothing was connected." if error == "access_denied"                 else "ShootProof didn't finish the sign-in. Please press Connect again."
            return RedirectResponse(f"{back}?{urlencode({'shootproof': 'failed', 'why': why})}", status_code=303)
        try:
            await shootproof.finish_connect(g, code=code, state=state)
        except shootproof.ShootProofError as exc:
            return RedirectResponse(f"{back}?{urlencode({'shootproof': 'failed', 'why': str(exc)})}", status_code=303)
        return RedirectResponse(f"{back}?shootproof=connected", status_code=303)

    # ------------------------------------------------------ the standard session types

    @api.get("/admin/photography/catalog")
    async def admin_photo_catalog(user: dict = Depends(settings_staff)):
        """The studio's standard session types: which it already has, which Add would create."""
        return await catalog.status(g)

    @api.post("/admin/photography/catalog")
    async def admin_photo_catalog_add(user: dict = Depends(g["require_admin"])):
        """Create the standard session types the studio does not have yet (the same
        permission as making one by hand: POST /services). Ones it has are left alone."""
        return await catalog.add_missing(g, user)

    # ------------------------------------------------------ Pixieset sales

    @api.get("/admin/photography/sales")
    async def admin_photo_external_sales(start: str = Query(...), end: str = Query(...), user: dict = Depends(finance_staff)):
        out = await external_sales.listing(g, start, end)
        # Orders placed on ShootProof come in by themselves while it is connected: when they last did.
        out["shootproof_sync"] = {"connected": await shootproof.connected(g), **(await shootproof_orders.status(g))}
        return out

    @api.post("/admin/photography/sales/shootproof")
    async def admin_photo_external_sales_bring_in(user: dict = Depends(finance_staff)):
        """Bring ShootProof's paid orders into Gallery Sales now (they also come in by themselves every few hours)."""
        return await shootproof_orders.bring_in(g)

    @api.post("/admin/photography/sales")
    async def admin_photo_external_sale_create(body: PhotoExternalSaleIn, user: dict = Depends(finance_staff)):
        return await external_sales.create(g, body.model_dump(), user)

    @api.put("/admin/photography/sales/{sale_id}")
    async def admin_photo_external_sale_edit(sale_id: str, body: PhotoExternalSaleIn, user: dict = Depends(finance_staff)):
        return await external_sales.update(g, sale_id, body.model_dump(), user)

    @api.delete("/admin/photography/sales/{sale_id}")
    async def admin_photo_external_sale_delete(sale_id: str, user: dict = Depends(finance_staff)):
        return await external_sales.remove(g, sale_id)

    # ------------------------------------------------------------ settings

    @api.get("/admin/photography/settings")
    async def admin_photo_settings(user: dict = Depends(sessions_staff)):
        """Read by anyone who works in the studio (the Pixieset shortcut, the
        checklist); changing it needs photo_settings."""
        return await studio_settings.live_config(g)

    @api.put("/admin/photography/settings")
    async def admin_photo_settings_save(body: PhotoStudioSettingsIn, user: dict = Depends(settings_staff)):
        return await studio_settings.save(g, body.model_dump())

    return {
        "admin_photo_sessions": admin_photo_sessions, "admin_photo_production": admin_photo_production,
        "admin_photo_session": admin_photo_session, "admin_photo_session_stage": admin_photo_session_stage,
        "admin_photo_session_notes": admin_photo_session_notes, "admin_photo_session_move": admin_photo_session_move,
        "admin_photo_session_checklist": admin_photo_session_checklist,
        "admin_photo_session_deadline": admin_photo_session_deadline,
        "admin_photo_overview": admin_photo_overview, "admin_photo_report": admin_photo_report,
        "admin_photo_fee": admin_photo_fee, "admin_photo_fee_pay": admin_photo_fee_pay,
        "admin_photo_fee_waive": admin_photo_fee_waive, "admin_photo_fee_given_back": admin_photo_fee_given_back,
        "public_photography_page": public_photography_page, "admin_photo_cover_save": admin_photo_cover_save,
        "admin_photo_cover_remove": admin_photo_cover_remove, "admin_photo_cover_focus": admin_photo_cover_focus,
        "admin_photo_catalog": admin_photo_catalog, "admin_photo_catalog_add": admin_photo_catalog_add,
        "admin_photo_fee_credit": admin_photo_fee_credit, "portal_photo_fee_credit": portal_photo_fee_credit,
        "admin_photo_shootproof": admin_photo_shootproof, "admin_photo_shootproof_connect": admin_photo_shootproof_connect,
        "admin_photo_shootproof_check": admin_photo_shootproof_check, "admin_photo_shootproof_brand": admin_photo_shootproof_brand,
        "admin_photo_shootproof_disconnect": admin_photo_shootproof_disconnect, "photo_shootproof_callback": photo_shootproof_callback,
        "admin_photo_shootproof_price_sheets": admin_photo_shootproof_price_sheets,
        "admin_photo_shootproof_price_sheet": admin_photo_shootproof_price_sheet, "admin_photo_gallery_make": admin_photo_gallery_make,
        "admin_photo_external_sales_bring_in": admin_photo_external_sales_bring_in,
        "admin_photo_gallery_cover_from_shootproof": admin_photo_gallery_cover_from_shootproof,
        "admin_photo_client_galleries": admin_photo_client_galleries, "admin_photo_client_gallery_add": admin_photo_client_gallery_add,
        "admin_photo_client_gallery_make": admin_photo_client_gallery_make, "admin_photo_client_search": admin_photo_client_search,
        "portal_photo_fee": portal_photo_fee, "portal_photo_sessions": portal_photo_sessions,
        "portal_photo_session_cancel": portal_photo_session_cancel, "portal_photo_session_move": portal_photo_session_move,
        "photo_questionnaire_questions": photo_questionnaire_questions,
        "admin_photo_session_questionnaire": admin_photo_session_questionnaire,
        "portal_photo_questionnaire": portal_photo_questionnaire,
        "portal_photo_questionnaire_save": portal_photo_questionnaire_save,
        "admin_photo_gallery_attach": admin_photo_gallery_attach, "admin_photo_gallery_edit": admin_photo_gallery_edit,
        "admin_photo_gallery_publish": admin_photo_gallery_publish,
        "admin_photo_gallery_unpublish": admin_photo_gallery_unpublish,
        "admin_photo_gallery_deliver": admin_photo_gallery_deliver,
        "admin_photo_gallery_notify": admin_photo_gallery_notify,
        "admin_photo_gallery_remove": admin_photo_gallery_remove,
        "portal_photo_galleries": portal_photo_galleries,
        "admin_photo_external_sales": admin_photo_external_sales,
        "admin_photo_external_sale_create": admin_photo_external_sale_create,
        "admin_photo_external_sale_edit": admin_photo_external_sale_edit,
        "admin_photo_external_sale_delete": admin_photo_external_sale_delete,
        "admin_photo_settings": admin_photo_settings, "admin_photo_settings_save": admin_photo_settings_save,
    }
