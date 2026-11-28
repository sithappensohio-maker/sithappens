"""Before and after a Video Help Session (domains/video_sessions/around_call.py).

Stage 2 of the owner's plan (2026-11-28). The clip a client sends before the
call is pinned in test_video_session_clips.py; this file is the rest: afterwards the trainer writes it up (a part for the
client, a part for staff only), it lands on the client's record, and
practice assigned from the session is remembered.

Uses the paying helpers of test_video_session_payment.py. Disposable tag
TEST_VIDEO_PAY.
"""
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from test_video_session_payment import (  # noqa: F401 — the fixtures are used by name
    OWNER, _book, _buyer, _pay, _refused, _row, _wednesday, sent, stripe_and_settings,
)

DESK = {"id": "video-notes-desk", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "pricing": False}}
NO_BOOKINGS = {**DESK, "id": "video-notes-reader", "permission_overrides": {"booking_edit": False}}


def _paid(user, when="10:00"):
    booked = _book(user, _wednesday(), when)
    _pay(user, booked)
    return booked


def _done(booked):
    run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": server.business_today().isoformat()}}))
    return run(server.admin_video_session_done(booked["id"], OWNER))


def _notes(booked, summary="", staff_note="", user=OWNER):
    return run(server.admin_video_session_notes(booked["id"], server.VideoNotesIn(summary=summary, staff_note=staff_note), user))


def _portal(user):
    return run(server.portal_video_sessions(user))


# ───────────────────────────── the trainer's write-up

def test_the_write_up_goes_to_the_client_and_onto_their_record_but_the_staff_note_does_not(sent):
    with _buyer() as user:
        booked = _paid(user)
        _done(booked)
        sent.clear()
        out = _notes(booked, summary="Practise the door routine twice a day.", staff_note="Owner is inconsistent; follow up.", user=DESK)
        assert out["summary"].startswith("Practise") and out["staff_note"].startswith("Owner") and out["notes_by_name"] == "Dee Desk"

        portal = _portal(user)
        assert portal["sessions"] == []
        past = portal["past"]
        assert [(p["id"], p["state"], p["summary"]) for p in past] == [(booked["id"], "done", "Practise the door routine twice a day.")]
        assert "staff_note" not in past[0] and "inconsistent" not in str(portal)

        mail = [m for m in sent if m["slug"] == "client_video_session_summary"]
        assert len(mail) == 1 and mail[0]["rows"]["From your trainer"] == "Practise the door routine twice a day."
        assert "inconsistent" not in str(mail[0])

        log = run(server.list_communications(client_id=user["client_id"], dog_id=user["dog_id"], type=None,
                                             follow_up_open=None, limit=50, _=OWNER))["entries"]
        assert len(log) == 1 and log[0]["created_by_name"] == "Dee Desk" and log[0]["type"] == "general"
        assert "Video help session with Biscuit" in log[0]["summary"]
        assert "Sent to the client: Practise the door routine" in log[0]["summary"] and "Staff note: Owner is inconsistent" in log[0]["summary"]


def test_editing_the_write_up_updates_the_one_entry_and_emails_only_once(sent):
    with _buyer() as user:
        booked = _paid(user)
        _done(booked)
        sent.clear()
        _notes(booked, staff_note="Private first")           # nothing for the client yet: no email
        assert not [m for m in sent if m["slug"] == "client_video_session_summary"]
        _notes(booked, summary="First version", staff_note="Private first")
        _notes(booked, summary="Second version", staff_note="Private second")
        assert len([m for m in sent if m["slug"] == "client_video_session_summary"]) == 1
        log = run(server.db.client_communications.find({"video_session_id": booked["id"]}, {"_id": 0}).to_list(10))
        assert len(log) == 1 and "Second version" in log[0]["summary"] and "Private second" in log[0]["summary"]
        assert _portal(user)["past"][0]["summary"] == "Second version"

        _notes(booked)   # both cleared: the entry goes too
        assert run(server.db.client_communications.count_documents({"video_session_id": booked["id"]})) == 0
        assert "note_comm_id" not in _row(booked)["video"] and _portal(user)["past"][0]["summary"] == ""


def test_notes_are_for_a_booked_or_finished_session_and_only_from_booking_staff():
    with _buyer() as user:
        booked = _paid(user)
        assert _notes(booked, summary="Before we talk: film the barking.")["summary"]   # allowed before the call too
        assert _portal(user)["sessions"][0]["summary"] == "Before we talk: film the barking."
        _refused(lambda: _notes(booked, summary="x", user=NO_BOOKINGS), 403)
        run(server.cancel_booking(booked["id"], False, OWNER))
        _refused(lambda: _notes(booked, summary="x"), 409)
        unpaid = _book(user, _wednesday())
        _refused(lambda: _notes(unpaid, summary="x"), 409)


# ───────────────────────────── practice that came out of it

def test_practice_assigned_from_a_session_is_remembered_and_shown(sent):
    with _buyer() as user, _buyer() as other:
        booked = _paid(user)
        _done(booked)
        hw = run(server.create_homework(server.HomeworkIn(dog_id=user["dog_id"], title="Door routine", instructions="Twice a day"), OWNER))
        theirs = run(server.create_homework(server.HomeworkIn(dog_id=other["dog_id"], title="Someone else's", instructions=""), OWNER))
        try:
            link = server.VideoHomeworkIn(homework_id=hw["id"])
            out = run(server.admin_video_session_homework(booked["id"], link, DESK))
            assert out["homework_ids"] == [hw["id"]]
            run(server.admin_video_session_homework(booked["id"], link, OWNER))   # twice: still once
            assert _row(booked)["video"]["homework_ids"] == [hw["id"]]
            _refused(lambda: run(server.admin_video_session_homework(
                booked["id"], server.VideoHomeworkIn(homework_id=theirs["id"]), OWNER)), 400)   # another dog's
            _refused(lambda: run(server.admin_video_session_homework(
                booked["id"], server.VideoHomeworkIn(homework_id=str(uuid.uuid4())), OWNER)), 404)

            staff = next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == booked["id"])
            assert [(p["id"], p["title"]) for p in staff["practice"]] == [(hw["id"], "Door routine")]
            assert _portal(user)["past"][0]["practice"] == [{"id": hw["id"], "title": "Door routine"}]
        finally:
            run(server.db.homework.delete_many({"id": {"$in": [hw["id"], theirs["id"]]}}))


def test_the_client_sees_finished_sessions_newest_first_and_only_their_own():
    with _buyer() as user, _buyer() as other:
        older, newer, theirs = _paid(user, "10:00"), _paid(user, "13:00"), _paid(other, "14:00")
        upcoming = _paid(user, "15:00")
        for b, day in ((older, "2026-01-05"), (newer, "2026-02-05"), (theirs, "2026-03-05")):
            run(server.db.bookings.update_one({"id": b["id"]}, {"$set": {"date": day, "status": "completed"}}))
        portal = _portal(user)
        assert [p["id"] for p in portal["past"]] == [newer["id"], older["id"]]
        assert [s["id"] for s in portal["sessions"]] == [upcoming["id"]]
        assert all(p["join_url"] == "" for p in portal["past"])
