"""Photography Studio: what a customer is emailed about a session.

  * a session that is really booked is confirmed ONCE, with the day, time,
    pets, place, fee, the "images and prints are separate" notice, how to get
    ready and the cancellation policy; a hold nobody has paid for gets nothing
    until it is paid;
  * a two-dog session is one session: one email naming both dogs, one
    reminder, never one per dog; the general reminder job leaves it alone;
  * a session shared by two families sends each its own email with only its
    own pets, and only the payer hears about the fee;
  * "Move session" moves every dog together or none at all, and the customer
    is told the new time and the old one; a move on the Calendar tells them too;
  * cancelling tells the customer what happens to the fee; an unpaid hold
    that is cancelled was never booked, so it says nothing;
  * an email still waiting (Quiet Hours) is dropped when the session is
    cancelled before it goes;
  * moving needs the sessions permission and the right to edit bookings.

Emails go through the real sender with the provider faked.
"""
import datetime as dt
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import daily_jobs
import email_service
import server
from _test_loop import run
from domains.photography import fee as fees, moving, session_emails, sessions
from domains.photography.routes import PhotoMoveIn
from email_templates_registry import EMAIL_TEMPLATES
from test_photography_gallery_emails import _mail
from test_photography_session_fee import _book, _family, _fee, _line, _open_day, _row, _service, _tidy  # noqa: F401
from test_video_session_payment import OWNER, _checkout, _land, stripe_and_settings  # noqa: F401

G = vars(server)
PREP = "Bring their favourite toy.\nA short walk beforehand helps."
POLICY = "Tell us 24 hours ahead if you need to change."


def _studio(**photo):
    return _service(location="Studio B, back door", prep_instructions=PREP, cancellation_policy=POLICY, **photo)


def _address(user):
    return run(server.db.clients.find_one({"id": user["client_id"]}, {"_id": 0, "email": 1}))["email"]


def _to(sent, user):
    return [m for m in sent if m["to"] == [_address(user)]]


def _pair(user, svc, day, when="11:00", *, by=OWNER):
    body = server.BookingGroupIn(dogs=[{"dog_id": d} for d in user["dog_ids"]], date=day, service_type="photography",
                                 service_id=svc["id"], time=when)
    return run(server.create_booking_group(body=body, user=by))["bookings"]


def _events(booked):
    row = run(server.db.photo_sessions.find_one({"session_key": sessions.key_of(booked)}, {"_id": 0, "timeline": 1})) or {}
    return [e["kind"] for e in row.get("timeline") or []]


def _refused(code, coro):
    with pytest.raises(HTTPException) as err:
        run(coro)
    assert err.value.status_code == code, err.value.detail
    return str(err.value.detail)


def test_the_four_emails_are_editable_templates():
    slugs = {t["slug"] for t in EMAIL_TEMPLATES}
    assert {session_emails.CONFIRMED, session_emails.REMINDER, session_emails.MOVED, session_emails.CANCELLED} <= slugs
    assert set(email_service.PHOTO_SESSION_KINDS) == set(session_emails.EVENTS)


# ───────────────────────────── booked

def test_a_session_staff_book_is_confirmed_once_with_everything_the_customer_needs():
    svc = _studio(pay_when="at_session")
    with _family() as user, _mail() as sent:
        day = _open_day()
        booked = _book(user, svc, day, "10:00", by=OWNER)
        mine = _to(sent, user)
        assert len(mine) == 1
        html = mine[0]["html"]
        assert "Biscuit" in html and "10:00 AM" in html and "Studio B, back door" in html
        assert "$50.00, paid when you arrive" in html
        assert "not included" in html, "the fee notice is in the confirmation"
        assert "Bring their favourite toy.<br/>A short walk beforehand helps." in html and POLICY in html
        assert "pixieset" not in html.lower()
        assert mine[0]["key"] == f"photo_session_confirmed:{booked['id']}:{user['client_id']}"
        assert "session_confirmation_emailed" in _events(booked)

        # Every later moment that could confirm it again finds it already told.
        run(session_emails.confirmed_for(G, booked["id"]))
        run(fees.waive(G, booked["id"], OWNER, "A gift"))
        assert len(_to(sent, user)) == 1


def test_a_hold_says_nothing_until_it_is_paid_and_then_confirms_once(stripe_and_settings):
    svc = _studio()
    with _family() as user, _mail() as sent:
        booked = _book(user, svc, _open_day())
        assert _row(booked)[fees.HOLD] and _to(sent, user) == [], "not booked yet: nobody is told"
        _land(_checkout(user, [_line(booked)]))
        mine = _to(sent, user)
        assert len(mine) == 1 and "$50.00, paid" in mine[0]["html"] and "Your photo session is booked" in mine[0]["html"]


def test_two_dogs_are_one_session_and_get_one_email_naming_both():
    svc = _studio(pay_when="at_session")
    with _family(dogs=("Biscuit", "Clover")) as user, _mail() as sent:
        made = _pair(user, svc, _open_day())
        mine = _to(sent, user)
        assert len(made) == 2 and len(mine) == 1
        assert "Biscuit and Clover" in mine[0]["html"] and "$65.00" in mine[0]["html"]


def test_a_session_two_families_share_tells_each_only_about_their_own_pets():
    svc = _studio(pay_when="at_session")
    with _family() as payer, _family(dogs=("Rex",)) as friend, _mail() as sent:
        day, group = _open_day(), str(uuid.uuid4())
        rows = []
        for who, dog in ((payer, "Biscuit"), (friend, "Rex")):
            rows.append({"id": str(uuid.uuid4()), "group_id": group, "client_id": who["client_id"], "client_name": who["name"],
                         "dog_id": who["dog_id"], "dog_name": dog, "service_type": "photography", "service_id": svc["id"],
                         "date": day, "time": "13:00", "duration_minutes": 30, "status": "approved", fees.FLAG: True,
                         "bill_to_client_id": payer["client_id"], "bill_to_client_name": payer["name"]})
        run(server.db.bookings.insert_many([dict(r) for r in rows]))
        run(fees.ensure(G, rows))
        run(session_emails.confirmed_for(G, rows[0]["id"]))
        mine, theirs = _to(sent, payer), _to(sent, friend)
        assert len(mine) == 1 and len(theirs) == 1
        assert "Biscuit" in mine[0]["html"] and "Rex" not in mine[0]["html"] and "Session fee" in mine[0]["html"]
        assert "Rex" in theirs[0]["html"] and "Biscuit" not in theirs[0]["html"] and "Session fee" not in theirs[0]["html"]
        run(server.db.notification_log.delete_many({"session_key": group}))


# ───────────────────────────── coming up

def test_one_reminder_per_session_and_the_general_job_leaves_it_alone():
    svc = _studio(pay_when="at_session")
    tomorrow = (server.business_today() + dt.timedelta(days=1)).isoformat()
    with _family(dogs=("Biscuit", "Clover")) as user, _family() as holder:
        with _mail():
            made = _pair(user, svc, _open_day())
            held = _book(holder, _studio(), _open_day())           # a client's unpaid hold
        ids = [b["id"] for b in made]
        run(server.db.bookings.update_many({"id": {"$in": ids + [held["id"]]}}, {"$set": {"date": tomorrow}}))
        run(server.db.bookings.update_one({"id": held["id"]}, {"$set": {"time": "15:30"}}))
        with _mail() as sent:
            run(session_emails.run_reminders(G))
            mine = _to(sent, user)
            assert len(mine) == 1 and "coming up" in mine[0]["html"] and "Biscuit and Clover" in mine[0]["html"]
            assert "Bring their favourite toy." in mine[0]["html"] and "$65.00, paid when you arrive" in mine[0]["html"]
            assert _to(sent, holder) == [], "a hold nobody paid for is not a session to be reminded of"
            run(session_emails.run_reminders(G))
            assert len(_to(sent, user)) == 1, "once"
            # The app's general appointment reminder skips a studio session (it would send one per dog).
            with patch.object(daily_jobs.email_service, "notify_client_appointment_reminder", new=AsyncMock(return_value=True)) as general:
                run(daily_jobs.run_appointment_reminder_job(server.db))
            assert not [c for c in general.call_args_list if c.args[0].get("id") in ids]
        # Turned off in Settings -> Email Timing: none.
        run(server.db.notification_log.delete_many({"session_key": sessions.key_of(made[0])}))

        async def off():
            return {"day_to_day": {"comms": {"appointment_reminder_enabled": False}}}
        with _mail() as sent:
            assert run(session_emails.run_reminders({**G, "get_settings": off})) == {"sent": 0, "disabled": True}
            assert sent == []


# ───────────────────────────── moved

def test_moving_a_two_dog_session_moves_both_and_tells_the_customer_once():
    svc = _studio(pay_when="at_session")
    with _family(dogs=("Biscuit", "Clover")) as user, _family() as other:
        day, new_day = _open_day(), _open_day()
        with _mail():
            made = _pair(user, svc, day, "11:00")
            taken = _book(other, svc, new_day, "14:00", by=OWNER)
        lead = made[0]["id"]
        with _mail() as sent:
            out = run(server.admin_photo_session_move(lead, PhotoMoveIn(date=new_day, time="13:00"), OWNER))
            assert (out["date"], out["time"], out["rescheduled"], out["rescheduled_from"]) == (new_day, "13:00", True, day)
            assert {(_row(b)["date"], _row(b)["time"]) for b in made} == {(new_day, "13:00")}
            mine = _to(sent, user)
            assert len(mine) == 1 and "has a new time" in mine[0]["html"]
            assert "1:00 PM" in mine[0]["html"] and "11:00 AM" in mine[0]["html"], "the new time and the one it replaced"
            assert "Biscuit and Clover" in mine[0]["html"]
            assert _events(made[0]).count("session_moved") == 1 and "session_move_emailed" in _events(made[0])

            # A time someone else has: refused, and neither dog moved.
            assert "is full at 2:00 PM" in _refused(409, moving.move(G, lead, new_day, "14:00", OWNER))
            assert {(_row(b)["date"], _row(b)["time"]) for b in made} == {(new_day, "13:00")}
            assert "already at that day and time" in _refused(409, moving.move(G, lead, new_day, "13:00", OWNER))
            assert "Pick today or a later day" in _refused(400, moving.move(G, lead, "2020-01-01", "13:00", OWNER))
            assert len(_to(sent, user)) == 1 and _row(taken)["time"] == "14:00"


def test_a_move_is_all_or_nothing():
    svc, other_svc = _studio(pay_when="at_session"), _studio(pay_when="at_session")
    with _family(dogs=("Biscuit", "Clover")) as user, _mail() as sent:
        day, busy = _open_day(), _open_day()
        made = _pair(user, svc, day, "11:00")
        # Clover already has a photo session on the other day, so Clover can't move there. Biscuit could.
        clover = next(b for b in made if b["dog_name"] == "Clover")
        body = server.BookingIn(dog_id=clover["dog_id"], date=busy, service_type="photography", service_id=other_svc["id"], time="09:00")
        run(server.create_booking(body=body, user=OWNER))
        before = len(sent)
        _refused(409, moving.move(G, made[0]["id"], busy, "15:00", OWNER))
        assert {(_row(b)["date"], _row(b)["time"]) for b in made} == {(day, "11:00")}, "the dog that could move went back"
        assert len(sent) == before and "session_moved" not in _events(made[0])


def test_a_move_made_on_the_calendar_tells_the_customer_too():
    svc = _studio(pay_when="at_session")
    with _family() as user:
        with _mail():
            booked = _book(user, svc, _open_day(), "10:00", by=OWNER)
        with _mail() as sent:
            run(server.patch_booking(booked["id"], server.BookingPatchIn(time="14:30"), OWNER))
            mine = _to(sent, user)
            assert len(mine) == 1 and "2:30 PM" in mine[0]["html"] and "10:00 AM" in mine[0]["html"]
            run(server.patch_booking(booked["id"], server.BookingPatchIn(notes="Bring the blue blanket"), OWNER))
            assert len(_to(sent, user)) == 1, "a note is not a move"
        assert _row(booked)["rescheduled_from_time"] == "10:00"


def test_a_session_that_has_started_or_is_being_paid_for_cannot_be_moved():
    with _family() as user, _family() as walk_in, _mail():
        day = _open_day()
        held = _book(user, _studio(), day)
        assert "paying for this session right now" in _refused(409, moving.move(G, held["id"], day, "15:00", OWNER))
        booked = _book(walk_in, _studio(pay_when="at_session"), _open_day(), by=OWNER)
        run(sessions.set_stage(G, booked["id"], "editing", OWNER))
        assert "already started" in _refused(409, moving.move(G, booked["id"], _open_day(), "12:00", OWNER))
        run(server.cancel_booking(booked["id"], False, OWNER))
        assert "was cancelled" in _refused(409, moving.move(G, booked["id"], _open_day(), "12:00", OWNER))


def test_moving_needs_the_right_to_edit_bookings():
    with _family() as user, _mail():
        booked = _book(user, _studio(pay_when="at_session"), _open_day(), by=OWNER)
        saved = server._perms_for
        server._perms_for = lambda u: {"photo_sessions": True} if u.get("id") == "limited" else saved(u)
        try:
            limited = {"id": "limited", "role": "employee", "name": "Lee Limited"}
            detail = _refused(403, server.admin_photo_session_move(booked["id"], PhotoMoveIn(date=_open_day(), time="12:00"), limited))
            assert "booking_edit" in detail and _row(booked)["time"] == "10:00"
        finally:
            server._perms_for = saved


# ───────────────────────────── cancelled

def test_cancelling_tells_the_customer_what_happens_to_the_fee():
    with _family() as user, _family() as holder, _mail() as sent:
        booked = _book(user, _studio(pay_when="at_session"), _open_day(), by=OWNER)
        run(server.cancel_booking(booked["id"], False, OWNER))
        mine = _to(sent, user)
        assert [m["key"].split(":")[0] for m in mine] == ["photo_session_confirmed", "photo_session_cancelled"]
        assert "was cancelled" in mine[1]["html"] and "Nothing had been paid, so there is nothing to refund." in mine[1]["html"]
        assert "session_cancellation_emailed" in _events(booked)
        run(session_emails.after_cancel(G, booked["id"], OWNER))
        assert len(_to(sent, user)) == 2, "once"

        # A hold nobody paid for was never booked: cancelling it says nothing.
        held = _book(holder, _studio(), _open_day())
        run(server.cancel_booking(held["id"], False, holder))
        assert _to(sent, holder) == []


def test_refund_words_follow_how_the_money_goes_back():
    words = session_emails.refund_words
    assert words(None) == "" and words({"price": 50, "waived": True}) == ""
    assert words({"price": 50}) == "Nothing had been paid, so there is nothing to refund."
    online = {"price": 50, "paid": True, "paid_amount": 50}
    assert "refunded to the card you paid with" in words({**online, "refunded": "x", "refund": {"state": "sent", "amount": 50}})
    assert "on its way" in words({**online, "refund": {"state": "pending", "amount": 50}})
    assert words({**online, "refund": {"state": "manual", "amount": 50}}) == "We owe you $50.00 back and will be in touch to return it."
    desk = {**online, "paid_in_person": {"method": "cash", "amount": 50}}
    assert words({**desk, "refund": {"state": "manual", "amount": 50}}).startswith("We owe you $50.00 back")
    assert words({**desk, "refunded": "x", "refund": {"state": "sent", "amount": 50}}) == "$50.00 has been refunded."


@pytest.mark.parametrize("why", ["quiet", "boom"])   # held for Quiet Hours, or the provider was down
def test_an_email_still_waiting_is_dropped_when_the_session_is_cancelled_first(why):
    with _family() as user:
        with _mail(**{why: True}) as sent:
            booked = _book(user, _studio(pay_when="at_session"), _open_day(), by=OWNER)
            assert sent == []
            key = f"photo_session_confirmed:{booked['id']}:{user['client_id']}"
            assert run(server.db.email_outbox.find_one({"key": key}, {"_id": 0, "status": 1}))["status"] == "pending"
            run(session_emails.confirmed_for(G, booked["id"]))
            assert run(server.db.email_outbox.count_documents({"on_success.meta.session_key": booked["id"]})) == 1, "waiting once"
            run(server.cancel_booking(booked["id"], False, OWNER))
        with _mail() as sent:
            run(server.db.email_outbox.update_many({"on_success.meta.session_key": booked["id"]}, {"$set": {"next_attempt_at": "2000-01-01T00:00:00+00:00"}}))
            run(email_service.process_email_outbox(server.db))
            mine = _to(sent, user)
            assert len(mine) == 1 and "was cancelled" in mine[0]["html"], "the stale confirmation never goes; the cancellation does"
            assert not run(server.db.email_outbox.find_one({"key": key}, {"_id": 1}))
