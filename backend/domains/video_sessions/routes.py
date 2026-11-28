"""Video Help Session routes — see domains/video_sessions/sessions.py for the rules."""
from __future__ import annotations

from urllib.parse import urlencode

from fastapi import Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field

from typing import List, Optional

from domains.video_sessions import around_call, clips, in_person, meet, questions, sessions, shop_line


class VideoSettingsIn(BaseModel):
    enabled: bool = True
    join_url: str = Field(default="", max_length=600)
    min_lead_hours: int = Field(default=12, ge=0, le=720)
    max_advance_days: int = Field(default=60, ge=1, le=365)
    hours: dict = Field(default_factory=dict)
    clip_keep_days: int = Field(default=30, ge=1, le=3650)   # one of sessions.CLIP_KEEP_CHOICES


class VideoTenderIn(BaseModel):
    # One part of a payment split between ways of paying.
    method: str = Field(min_length=2, max_length=20)
    amount: float = Field(gt=0, le=100000)
    tendered_amount: Optional[float] = Field(default=None, ge=0)
    provider_ref: Optional[str] = Field(default=None, max_length=200)


class VideoPayIn(BaseModel):
    # Money taken in person (domains/video_sessions/in_person.py). Paid one
    # way: `method`, and never an amount (the price is the one saved on the
    # booking). Split between ways: `tenders`, whose amounts must add up to
    # that price.
    method: str = Field(default="", max_length=20)
    tendered_amount: Optional[float] = Field(default=None, ge=0)   # cash only: what they handed over
    provider_ref: Optional[str] = Field(default=None, max_length=200)   # card reader only: Stripe's id for the charge
    tenders: Optional[List[VideoTenderIn]] = Field(default=None, max_length=4)
    workstation_id: Optional[str] = Field(default=None, max_length=100)

    def parts(self) -> list:
        if self.tenders:
            return [t.model_dump() for t in self.tenders]
        return [{"method": self.method, "tendered_amount": self.tendered_amount, "provider_ref": self.provider_ref}]


class VideoScheduleIn(BaseModel):
    client_id: str
    dog_id: str
    date: str
    time: str
    # Staff schedule a session free, or take the money for it in person
    # (`payment`). Otherwise a paid one is booked and paid by the client.
    free: bool = False
    free_reason: str = Field(default="", max_length=300)
    notes: str = Field(default="", max_length=1000)
    payment: Optional[VideoPayIn] = None
    # About to be paid on the card reader: book it unpaid, holding its time,
    # so the reader is only charged for a time that is really theirs.
    hold_for_payment: bool = False


class VideoBookIn(BaseModel):
    dog_id: str
    date: str
    time: str
    notes: str = Field(default="", max_length=1000)


class VideoClipStartIn(BaseModel):
    # The start of an upload in pieces (domains/video_sessions/clips.py).
    filename: str = Field(default="clip", max_length=140)
    size_bytes: int = Field(ge=1)
    mime: str = Field(min_length=3, max_length=60)


class VideoNotesIn(BaseModel):
    summary: str = Field(default="", max_length=4000)      # for the client
    staff_note: str = Field(default="", max_length=4000)   # staff only


class VideoHomeworkIn(BaseModel):
    homework_id: str


class VideoQuestionIn(BaseModel):
    dog_id: str
    message: str = Field(min_length=1, max_length=4000)


class VideoQuestionReplyIn(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    suggest_session: bool = False   # the answer invites the client to book a video session


class VideoQuestionSessionIn(BaseModel):
    booking_id: str


class VideoMoveIn(BaseModel):
    date: str
    time: str


class VideoOverrideIn(BaseModel):
    action: str
    reason: str = Field(default="", max_length=300)


def register_video_session_routes(*, api, server_globals: dict) -> dict:
    g = server_globals
    shop_line.configure(server_globals=g)
    get_current_user = g["get_current_user"]
    staff_only = g["require_employee_or_admin"]
    settings_admin = g["require_admin_and_permission"]("settings")

    def _need(user: dict, key: str) -> None:
        if not g["_perms_for"](user).get(key):
            raise HTTPException(status_code=403, detail=f"Missing permission: {key}")

    # ------------------------------------------------------------ everyone

    @api.get("/video-sessions/info")
    async def video_session_info(user: dict = Depends(get_current_user)):
        """What a video session is and whether clients can book one now."""
        cfg, svc = await sessions.live_config(g), await sessions.service(g)
        return {
            "available": sessions.open_to_clients(cfg, svc),
            "name": svc.get("name") or sessions.NAME, "description": svc.get("description") or "",
            "price": sessions.price_of(svc), "duration_minutes": sessions.minutes_of(svc),
            "min_lead_hours": cfg["min_lead_hours"], "max_advance_days": cfg["max_advance_days"],
            "clip_max_bytes": clips.MAX_BYTES,
        }

    @api.get("/video-sessions/slots")
    async def video_session_slots(date_str: str = Query(...), user: dict = Depends(get_current_user)):
        """The start times on one day. Staff see every half hour; a client
        sees the hours saved in Settings."""
        return await sessions.day_slots(g, date_str, staff=user.get("role") in ("admin", "employee"))

    # ------------------------------------------------------------- clients

    @api.get("/portal/video-sessions")
    async def portal_video_sessions(user: dict = Depends(get_current_user)):
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        rows = await sessions.client_list(g, user["client_id"])
        for s in rows:   # one still to pay for carries the basket line that pays for it
            if s["state"] == "awaiting_payment":
                s["pay"] = {"kind": shop_line.KIND, "ref_id": shop_line.ref_id_for(s["id"]), "amount": s["price"]}
        asked = await questions.client_list(g, user["client_id"])
        booked = {b["id"]: b for b in await g["db"].bookings.find(
            {"id": {"$in": [q["session_id"] for q in asked if q["session_id"]]}}, {"_id": 0}).to_list(None)}
        for q in asked:   # a session staff booked for them because of the question
            q["session"] = questions.session_summary(booked.get(q["session_id"]))
        return {"sessions": rows, "past": await around_call.client_past(g, user["client_id"]), "questions": asked}

    async def _client_view(booking: dict) -> dict:
        cfg = sessions.config(await g["get_settings"]())
        return sessions.view(g, booking, join_url=cfg["join_url"], staff=False)

    @api.post("/portal/video-sessions/{booking_id}/clip/uploads")
    async def portal_start_video_clip(booking_id: str, body: VideoClipStartIn, user: dict = Depends(get_current_user)):
        """Begin sending one clip, in pieces. Returns the upload id and the piece size to use."""
        return await clips.start(g, "session", booking_id, user, filename=body.filename, size_bytes=body.size_bytes, mime=body.mime)

    @api.put("/portal/video-sessions/{booking_id}/clip/uploads/{upload_id}/chunks/{offset}")
    async def portal_put_video_clip_chunk(booking_id: str, upload_id: str, offset: int, request: Request,
                                          user: dict = Depends(get_current_user)):
        """One piece of the clip (the raw bytes as the request body). Sending the same piece again is safe."""
        return clips.put_chunk(g, "session", booking_id, upload_id, offset, await request.body(), user)

    @api.post("/portal/video-sessions/{booking_id}/clip/uploads/{upload_id}/finish")
    async def portal_finish_video_clip(booking_id: str, upload_id: str, user: dict = Depends(get_current_user)):
        """Put the pieces together and attach the clip to the session."""
        return await _client_view(await clips.finish(g, "session", booking_id, upload_id, user))

    @api.delete("/portal/video-sessions/{booking_id}/clip/uploads/{upload_id}")
    async def portal_abort_video_clip(booking_id: str, upload_id: str, user: dict = Depends(get_current_user)):
        return clips.abort(g, "session", booking_id, upload_id, user)

    @api.delete("/portal/video-sessions/{booking_id}/clip")
    async def portal_remove_video_session_clip(booking_id: str, user: dict = Depends(get_current_user)):
        return await _client_view(await clips.remove(g, "session", booking_id, user))

    @api.get("/video-sessions/{booking_id}/clip")
    async def video_session_clip(booking_id: str, user: dict = Depends(get_current_user)):
        """Facts about the clip and a short-lived link that plays it: for the
        client who sent it, or staff who run bookings."""
        return await clips.watch_link(g, "session", booking_id, user)

    @api.get("/video-sessions/clip-stream/{token}")
    async def video_session_clip_stream(token: str, request: Request):
        """Plays a clip from its signed link (a <video> tag can't send a login).
        Supports byte ranges, so it can be scrubbed and plays on an iPhone."""
        return await clips.stream(g, token, request.headers.get("range"))

    @api.post("/portal/video-sessions")
    async def portal_book_video_session(body: VideoBookIn, user: dict = Depends(get_current_user)):
        """Book a session for the client's own dog. Unpaid until the Shop
        checkout for the `pay` line lands; `pay` is null when nothing is owed."""
        booking = await sessions.book_as_client(g, user, dog_id=body.dog_id, day=body.date, when=body.time, notes=body.notes)
        cfg = sessions.config(await g["get_settings"]())
        out = sessions.view(g, booking, join_url=cfg["join_url"], staff=False)
        owes = out["state"] == "awaiting_payment"
        out["pay"] = {"kind": shop_line.KIND, "ref_id": shop_line.ref_id_for(booking["id"]), "amount": out["price"]} if owes else None
        return out

    # ---------------------------------------------- "I need help" (questions.py)

    @api.post("/portal/video-questions")
    async def portal_ask_video_question(body: VideoQuestionIn, user: dict = Depends(get_current_user)):
        """A client asks a dog-training question. A video can be added to it afterwards."""
        return questions.view(await questions.ask(g, user, dog_id=body.dog_id, message=body.message), staff=False)

    @api.post("/portal/video-questions/{question_id}/clip/uploads")
    async def portal_start_question_clip(question_id: str, body: VideoClipStartIn, user: dict = Depends(get_current_user)):
        return await clips.start(g, "question", question_id, user, filename=body.filename, size_bytes=body.size_bytes, mime=body.mime)

    @api.put("/portal/video-questions/{question_id}/clip/uploads/{upload_id}/chunks/{offset}")
    async def portal_put_question_clip_chunk(question_id: str, upload_id: str, offset: int, request: Request,
                                             user: dict = Depends(get_current_user)):
        return clips.put_chunk(g, "question", question_id, upload_id, offset, await request.body(), user)

    @api.post("/portal/video-questions/{question_id}/clip/uploads/{upload_id}/finish")
    async def portal_finish_question_clip(question_id: str, upload_id: str, user: dict = Depends(get_current_user)):
        return questions.view(await clips.finish(g, "question", question_id, upload_id, user), staff=False)

    @api.delete("/portal/video-questions/{question_id}/clip/uploads/{upload_id}")
    async def portal_abort_question_clip(question_id: str, upload_id: str, user: dict = Depends(get_current_user)):
        return clips.abort(g, "question", question_id, upload_id, user)

    @api.get("/video-questions/{question_id}/clip")
    async def video_question_clip(question_id: str, user: dict = Depends(get_current_user)):
        """A short-lived link that plays the question's video: the client who sent it, or staff who run bookings."""
        return await clips.watch_link(g, "question", question_id, user)

    @api.post("/admin/video-questions/{question_id}/reply")
    async def admin_reply_video_question(question_id: str, body: VideoQuestionReplyIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return questions.view(await questions.reply(g, question_id, user, text=body.text, suggest_session=body.suggest_session), staff=True)

    @api.post("/admin/video-questions/{question_id}/close")
    async def admin_close_video_question(question_id: str, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return questions.view(await questions.close(g, question_id, user), staff=True)

    @api.post("/admin/video-questions/{question_id}/session")
    async def admin_link_video_question_session(question_id: str, body: VideoQuestionSessionIn, user: dict = Depends(staff_only)):
        """Staff booked the client a session because of this question."""
        _need(user, "booking_edit")
        return questions.view(await questions.link_session(g, question_id, body.booking_id, user), staff=True)

    @api.post("/portal/video-sessions/{booking_id}/move")
    async def portal_move_video_session(booking_id: str, body: VideoMoveIn, user: dict = Depends(get_current_user)):
        """Pick a new time for the client's own session: after a miss, or
        ahead of time with the notice a cancel needs."""
        if user.get("role") != "client" or not user.get("client_id"):
            raise HTTPException(status_code=403, detail="Client account required")
        booking = await sessions.move(g, booking_id, user, day=body.date, when=body.time)
        cfg = sessions.config(await g["get_settings"]())
        return sessions.view(g, booking, join_url=cfg["join_url"], staff=False)

    # --------------------------------------------------------------- staff

    @api.get("/admin/video-sessions")
    async def admin_video_sessions(user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        out = await sessions.staff_list(g)
        out["can_make_free"] = bool(g["_perms_for"](user).get("pricing"))
        out["can_take_payments"] = bool(g["_perms_for"](user).get("take_payments"))
        status = await meet.status(g)   # so the screen can say when Google needs connecting again
        out["meet"] = {"connected": status["connected"], "needs_reconnect": status["needs_reconnect"],
                       "last_error": status["last_error"]}
        out["questions"] = await questions.staff_list(g)   # "I need help" from clients
        return out

    @api.post("/admin/video-sessions")
    async def admin_schedule_video_session(body: VideoScheduleIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        if sum(map(bool, (body.free, body.payment, body.hold_for_payment))) > 1:
            raise HTTPException(status_code=400, detail="A session is either free or paid for, not both.")
        if body.hold_for_payment:   # the card reader comes next ("Take payment")
            _need(user, "take_payments")
            return await _staff_view(await in_person.hold(
                g, user, client_id=body.client_id, dog_id=body.dog_id, day=body.date, when=body.time, notes=body.notes))
        if body.payment:   # paid at the desk, now
            _need(user, "take_payments")
            done = await in_person.schedule_and_pay(
                g, user, client_id=body.client_id, dog_id=body.dog_id, day=body.date, when=body.time, notes=body.notes,
                tenders=body.payment.parts(), workstation_id=body.payment.workstation_id)
            return await _paid_view(done)
        if not body.free:
            raise HTTPException(status_code=400, detail="Choose how this session is settled: take payment for it now, or "
                                                        "make it free. (A client can also book and pay for one online.)")
        _need(user, "pricing")   # giving a session away is a price decision
        booking = await sessions.schedule_free(
            g, client_id=body.client_id, dog_id=body.dog_id, day=body.date, when=body.time,
            reason=body.free_reason, notes=body.notes, user=user)
        cfg = sessions.config(await g["get_settings"]())
        return sessions.view(g, booking, join_url=cfg["join_url"], staff=True)

    @api.post("/admin/video-sessions/{booking_id}/done")
    async def admin_video_session_done(booking_id: str, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        booking = await sessions.mark_done(g, booking_id, user)
        cfg = sessions.config(await g["get_settings"]())
        return sessions.view(g, booking, join_url=cfg["join_url"], staff=True)

    async def _staff_view(booking: dict) -> dict:
        cfg = sessions.config(await g["get_settings"]())
        return sessions.view(g, booking, join_url=cfg["join_url"], staff=True)

    async def _paid_view(done: dict) -> dict:
        """The session after money changed hands in person, with what the desk needs: change, and the drawer."""
        return {**await _staff_view(done["booking"]), "taken": {
            "amount": done["amount"], "change": done.get("change"), "pos_open_drawer_token": done.get("open_drawer_token"),
            "pos_print_receipt_token": done.get("print_receipt_token"), "receipt_id": done.get("receipt_id")}}

    @api.post("/admin/video-sessions/{booking_id}/pay")
    async def admin_video_session_pay(booking_id: str, body: VideoPayIn, user: dict = Depends(staff_only)):
        """Take a session's price in person (one a client booked and hasn't paid for yet)."""
        _need(user, "booking_edit")
        _need(user, "take_payments")
        return await _paid_view(await in_person.pay(g, booking_id, user, tenders=body.parts(), workstation_id=body.workstation_id))

    @api.post("/admin/video-sessions/{booking_id}/receipt/print-token")
    async def admin_video_session_receipt_print_token(booking_id: str, user: dict = Depends(staff_only)):
        """A fresh token that prints the desk payment's receipt on the front-desk printer (a reprint)."""
        _need(user, "booking_edit")
        _need(user, "take_payments")
        return await in_person.print_token(g, booking_id)

    @api.post("/admin/video-sessions/{booking_id}/money-given-back")
    async def admin_video_session_money_given_back(booking_id: str, body: VideoPayIn, user: dict = Depends(staff_only)):
        """A cancelled session that was paid in person: staff have handed the money back."""
        _need(user, "booking_edit")
        _need(user, "take_payments")
        return await _paid_view({**await in_person.give_back(
            g, booking_id, user, method=body.method, workstation_id=body.workstation_id), "change": None})

    @api.post("/admin/video-sessions/{booking_id}/notes")
    async def admin_video_session_notes(booking_id: str, body: VideoNotesIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return await _staff_view(await around_call.save_notes(g, booking_id, user, summary=body.summary, staff_note=body.staff_note))

    @api.post("/admin/video-sessions/{booking_id}/homework")
    async def admin_video_session_homework(booking_id: str, body: VideoHomeworkIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return await _staff_view(await around_call.link_homework(g, booking_id, body.homework_id))

    @api.post("/admin/video-sessions/{booking_id}/missed")
    async def admin_video_session_missed(booking_id: str, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return await _staff_view(await sessions.mark_missed(g, booking_id, user))

    @api.post("/admin/video-sessions/{booking_id}/move")
    async def admin_move_video_session(booking_id: str, body: VideoMoveIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        return await _staff_view(await sessions.move(g, booking_id, user, day=body.date, when=body.time))

    @api.post("/admin/video-sessions/{booking_id}/override")
    async def admin_override_video_session(booking_id: str, body: VideoOverrideIn, user: dict = Depends(staff_only)):
        _need(user, "booking_edit")
        _need(user, "pricing")   # keeping or returning a payment is a price decision
        return await _staff_view(await sessions.override(g, booking_id, user, action=body.action, reason=body.reason))

    async def _settings_view() -> dict:
        cfg, svc = await sessions.live_config(g), await sessions.service(g)
        return {**cfg, "price": sessions.price_of(svc), "duration_minutes": sessions.minutes_of(svc),
                "service_active": svc.get("active") is not False,
                "open_to_clients": sessions.open_to_clients(cfg, svc),
                "clip_keep_choices": list(sessions.CLIP_KEEP_CHOICES),
                "meet": await meet.status(g)}   # Google connection: facts only, never the key

    @api.get("/admin/video-sessions/settings")
    async def admin_video_session_settings(user: dict = Depends(settings_admin)):
        return await _settings_view()

    @api.put("/admin/video-sessions/settings")
    async def admin_save_video_session_settings(body: VideoSettingsIn, user: dict = Depends(settings_admin)):
        await sessions.save_settings(g, body.model_dump())
        return await _settings_view()

    # ------------------------------- a Meet link per session (meet.py)

    def _owner_only(user: dict) -> None:
        # Connecting hands this app a lasting key to the owner's Google
        # account, so it is the owner's login only, whatever a staff
        # member's permissions say.
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="Only the owner's login can connect or disconnect Google.")

    @api.post("/admin/video-sessions/meet/connect")
    async def admin_video_meet_connect(user: dict = Depends(settings_admin)):
        """Where to send the owner's browser so Google can ask them to allow Meet links."""
        _owner_only(user)
        return {"url": meet.connect_url(g, user)}

    @api.post("/admin/video-sessions/meet/disconnect")
    async def admin_video_meet_disconnect(user: dict = Depends(settings_admin)):
        _owner_only(user)
        await meet.disconnect(g)
        return await _settings_view()

    @api.get("/video-sessions/meet/callback")
    async def video_meet_callback(code: str = Query(default=""), state: str = Query(default=""),
                                  error: str = Query(default="")):
        """Google sends the owner's browser back here. No login is sent with
        a redirect, so the signed `state` is what proves who started it.
        Always ends on the Video Sessions screen, which says how it went."""
        back = f"{meet.app_url()}/admin/training/video"
        if error or not code:
            why = "You didn't allow it on Google's screen, so nothing was connected." if error == "access_denied" \
                else "Google didn't finish the sign-in. Please press Connect again."
            return RedirectResponse(f"{back}?{urlencode({'meet': 'failed', 'why': why})}", status_code=303)
        try:
            await meet.finish_connect(g, code=code, state=state)
        except meet.MeetError as exc:
            return RedirectResponse(f"{back}?{urlencode({'meet': 'failed', 'why': str(exc)})}", status_code=303)
        return RedirectResponse(f"{back}?meet=connected", status_code=303)

    return {
        "video_session_info": video_session_info, "video_session_slots": video_session_slots,
        "portal_video_sessions": portal_video_sessions, "portal_book_video_session": portal_book_video_session,
        "admin_video_sessions": admin_video_sessions,
        "admin_schedule_video_session": admin_schedule_video_session,
        "admin_video_session_done": admin_video_session_done,
        "portal_start_video_clip": portal_start_video_clip, "portal_put_video_clip_chunk": portal_put_video_clip_chunk,
        "portal_finish_video_clip": portal_finish_video_clip, "portal_abort_video_clip": portal_abort_video_clip,
        "portal_remove_video_session_clip": portal_remove_video_session_clip, "video_session_clip": video_session_clip,
        "video_session_clip_stream": video_session_clip_stream,
        "portal_ask_video_question": portal_ask_video_question, "portal_start_question_clip": portal_start_question_clip,
        "portal_put_question_clip_chunk": portal_put_question_clip_chunk, "portal_finish_question_clip": portal_finish_question_clip,
        "portal_abort_question_clip": portal_abort_question_clip, "video_question_clip": video_question_clip,
        "admin_reply_video_question": admin_reply_video_question, "admin_close_video_question": admin_close_video_question,
        "admin_link_video_question_session": admin_link_video_question_session,
        "admin_video_session_notes": admin_video_session_notes, "admin_video_session_homework": admin_video_session_homework,
        "admin_video_session_missed": admin_video_session_missed, "admin_move_video_session": admin_move_video_session,
        "admin_override_video_session": admin_override_video_session, "portal_move_video_session": portal_move_video_session,
        "admin_video_session_settings": admin_video_session_settings,
        "admin_save_video_session_settings": admin_save_video_session_settings,
        "admin_video_session_pay": admin_video_session_pay,
        "admin_video_session_money_given_back": admin_video_session_money_given_back,
        "admin_video_session_receipt_print_token": admin_video_session_receipt_print_token,
        "admin_video_meet_connect": admin_video_meet_connect, "admin_video_meet_disconnect": admin_video_meet_disconnect,
        "video_meet_callback": video_meet_callback,
    }
