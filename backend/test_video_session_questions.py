""""I need help": a client asks a dog-training question
(domains/video_sessions/questions.py). Stage 3 of the owner's plan.

A question is a `help_requests` row of type "training", so it rides the
alert, Action Required count and backups the "Need Help?" button already
has. These pin what is new:

  * a client asks about their own dog, only where video sessions are offered;
  * staff answer in writing (shown in the portal, emailed once), close it
    without an answer, or book the client a session from it;
  * the client can attach one video, exactly like a session's clip, until
    the question is answered;
  * the client sees only their own questions, and never staff-only fields.

Uses the paying helpers of test_video_session_payment.py. Disposable tag
TEST_VIDEO_PAY.
"""
import os
from datetime import datetime, timedelta, timezone

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.video_sessions import clips, sessions
from test_video_session_payment import (  # noqa: F401 — the fixtures are used by name
    LINK, OWNER, _buyer, _refused, _wednesday, sent, stripe_and_settings,
)

DESK = {"id": "video-q-desk", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "pricing": False}}
NO_BOOKINGS = {**DESK, "id": "video-q-reader", "permission_overrides": {"booking_edit": False}}
G = vars(server)
PROBLEM = "He barks and lunges at the door every time the bell rings."
VIDEO = bytes(range(256)) * 40
PIECE = 4096


@pytest.fixture(autouse=True)
def media_in_tmp(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "SCHOOL_MEDIA_ROOT", tmp_path / "school_media")
    (tmp_path / "school_media").mkdir()
    monkeypatch.setattr(email_service, "ADMIN_NOTIFICATION_EMAIL", "front-desk@example.com")
    return tmp_path


@pytest.fixture(autouse=True)
def tidy():
    yield
    run(server.db.help_requests.delete_many({"client_id": {"$regex": "^TEST_VIDEO_PAY"}}))


class _Req:
    def __init__(self, body=b"", headers=None):
        self._body, self.headers = body, headers or {}

    async def body(self):
        return self._body


def _ask(user, message=PROBLEM, dog_id=None):
    return run(server.portal_ask_video_question(server.VideoQuestionIn(dog_id=dog_id or user["dog_id"], message=message), user))


def _row(q):
    return run(server.db.help_requests.find_one({"id": q["id"]}, {"_id": 0}))


def _mine(user):
    return run(server.portal_video_sessions(user))["questions"]


def _reply(q, text="Teach a mat routine: send him to the mat before you open the door.", user=OWNER, suggest=False):
    return run(server.admin_reply_video_question(q["id"], server.VideoQuestionReplyIn(text=text, suggest_session=suggest), user))


def _upload(user, q, data=VIDEO, **over):
    body = server.VideoClipStartIn(**{"filename": "doorbell.mp4", "size_bytes": len(data), "mime": "video/mp4", **over})
    up = run(server.portal_start_question_clip(q["id"], body, user))
    for off in range(0, len(data), PIECE):
        run(server.portal_put_question_clip_chunk(q["id"], up["upload_id"], off, _Req(data[off:off + PIECE]), user))
    return run(server.portal_finish_question_clip(q["id"], up["upload_id"], user))


# ───────────────────────────── asking

def test_a_question_is_a_help_request_that_alerts_staff_like_any_other(sent):
    with _buyer() as user:
        asked = _ask(user)
        assert asked["open"] is True and asked["answered"] is False and asked["dog_name"] == "Biscuit" and "client_name" not in asked
        row = _row(asked)
        assert (row["type"], row["status"], row["subject"], row["message"]) == ("training", "new", "Help with Biscuit", PROBLEM)
        assert row["client_id"] == user["client_id"] and row["dog_id"] == user["dog_id"]
        alert = [m for m in sent if m["slug"] == "admin_help_request"]
        assert len(alert) == 1 and alert[0]["rows"]["Type"] == "Dog training question" and alert[0]["rows"]["Message"] == PROBLEM
        # It sits in the list the dashboard's Help Requests tile and Action Required already read.
        assert asked["id"] in {r["id"] for r in run(server.admin_list_help_requests(status="new", _=OWNER))}
        assert run(server.db.help_requests.count_documents({"status": "new", "id": asked["id"]})) == 1


def test_who_can_ask_and_about_which_dog():
    with _buyer() as user, _buyer() as other:
        _refused(lambda: _ask(user, dog_id=other["dog_id"]), 404)                 # not their dog
        assert "little more" in _refused(lambda: _ask(user, message="help"), 400).detail
        _refused(lambda: run(server.portal_ask_video_question(
            server.VideoQuestionIn(dog_id=user["dog_id"], message=PROBLEM), OWNER)), 403)   # staff don't ask
        # Offered only where video sessions are: no call link saved, no questions.
        run(server.admin_save_video_session_settings(server.VideoSettingsIn(
            enabled=True, join_url="", hours=sessions.default_hours()), OWNER))
        _refused(lambda: _ask(user), 409)
        assert run(server.db.help_requests.count_documents({"client_id": user["client_id"]})) == 0


def test_a_client_sees_only_their_own_questions_newest_first():
    with _buyer() as user, _buyer() as other:
        first, second, theirs = _ask(user, PROBLEM + " (first)"), _ask(user, PROBLEM + " (second)"), _ask(other)
        run(server.db.help_requests.update_one({"id": first["id"]}, {"$set": {"created_at": "2026-01-01T00:00:00+00:00"}}))
        assert [q["id"] for q in _mine(user)] == [second["id"], first["id"]]
        assert theirs["id"] not in {q["id"] for q in _mine(user)}


# ───────────────────────────── answering

def test_a_written_answer_reaches_the_client_once_and_closes_the_question(sent):
    with _buyer() as user:
        asked = _ask(user)
        sent.clear()
        out = _reply(asked, user=DESK, suggest=True)
        assert out["answered"] is True and out["open"] is False and out["replied_by_name"] == "Dee Desk"
        assert _row(asked)["status"] == "resolved"
        mine = _mine(user)[0]
        assert mine["reply"].startswith("Teach a mat routine") and mine["suggest_session"] is True
        assert "replied_by_name" not in mine and "client_name" not in mine
        mail = [m for m in sent if m["slug"] == "client_help_question_answered"]
        assert len(mail) == 1 and mail[0]["rows"]["Our answer"].startswith("Teach a mat routine")
        assert "book a video session" in mail[0]["rows"]["Next step"]

        _reply(asked, text="Correction: keep sessions under five minutes.")   # edited: shown, not emailed again
        assert _mine(user)[0]["reply"].startswith("Correction") and _mine(user)[0]["suggest_session"] is False
        assert len([m for m in sent if m["slug"] == "client_help_question_answered"]) == 1


def test_only_booking_staff_answer_and_an_answer_needs_words():
    with _buyer() as user:
        asked = _ask(user)
        _refused(lambda: _reply(asked, user=NO_BOOKINGS), 403)
        _refused(lambda: run(server.admin_reply_video_question(
            asked["id"], server.VideoQuestionReplyIn(text="   ", suggest_session=False), OWNER)), 400)
        _refused(lambda: run(server.admin_close_video_question(asked["id"], NO_BOOKINGS)), 403)
        assert _row(asked)["status"] == "new"


def test_a_question_can_be_closed_without_a_written_answer():
    with _buyer() as user:
        asked = _ask(user)
        out = run(server.admin_close_video_question(asked["id"], DESK))
        assert out["open"] is False and out["answered"] is False and out["closed_without_reply"] is True
        assert run(server.admin_close_video_question(asked["id"], OWNER))["open"] is False   # again: nothing changes
        mine = _mine(user)[0]
        assert (mine["open"], mine["answered"], mine["reply"]) == (False, False, "")
        # The older Help Requests tile's own buttons work on a question too.
        again = _ask(user)
        run(server.admin_update_help_request(again["id"], server.HelpRequestStatusIn(status="reviewed"), OWNER))
        assert _mine(user)[0]["open"] is True                     # seen, not answered: still open
        run(server.admin_update_help_request(again["id"], server.HelpRequestStatusIn(status="resolved"), OWNER))
        assert _mine(user)[0]["open"] is False


def test_staff_can_book_the_client_a_session_from_a_question(sent):
    with _buyer() as user, _buyer() as other:
        asked = _ask(user)
        day = _wednesday()
        booked = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=day, time="10:00", free=True), OWNER))
        theirs = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=other["client_id"], dog_id=other["dog_id"], date=day, time="13:00", free=True), OWNER))
        _refused(lambda: run(server.admin_link_video_question_session(
            asked["id"], server.VideoQuestionSessionIn(booking_id=theirs["id"]), OWNER)), 400)   # another client's session
        out = run(server.admin_link_video_question_session(
            asked["id"], server.VideoQuestionSessionIn(booking_id=booked["id"]), DESK))
        assert out["answered"] is True and out["open"] is False and out["session_id"] == booked["id"]
        mine = _mine(user)[0]
        assert mine["session"]["id"] == booked["id"] and mine["session"]["time_label"] == "10:00 AM"


def test_the_staff_list_puts_waiting_questions_first_oldest_at_the_top():
    with _buyer() as user:
        old, new, answered = _ask(user, PROBLEM + " (old)"), _ask(user, PROBLEM + " (new)"), _ask(user, PROBLEM + " (answered)")
        run(server.db.help_requests.update_one({"id": old["id"]}, {"$set": {"created_at": "2026-01-01T00:00:00+00:00"}}))
        _reply(answered)
        listed = [q for q in run(server.admin_video_sessions(OWNER))["questions"] if q["client_id"] == user["client_id"]]
        assert [q["id"] for q in listed] == [old["id"], new["id"], answered["id"]]
        assert listed[0]["client_name"].endswith("Robin Vale") and listed[0]["open"] is True and listed[2]["open"] is False
        # The app-support notes from the "Need Help?" button are not questions.
        run(server.portal_create_help_request(server.HelpRequestIn(type="feedback", subject="Love it", message="Great app"), user))
        assert len([q for q in run(server.admin_video_sessions(OWNER))["questions"] if q["client_id"] == user["client_id"]]) == 3


# ───────────────────────────── a video with the question

def test_a_video_can_be_attached_to_a_question_until_it_is_answered():
    with _buyer() as user, _buyer() as stranger:
        asked = _ask(user)
        out = _upload(user, asked)
        assert out["has_clip"] is True and out["clip_filename"] == "doorbell.mp4" and out["clip_size_bytes"] == len(VIDEO)
        media = run(server.db.homework_media.find({"help_request_id": asked["id"]}, {"_id": 0}).to_list(5))
        assert len(media) == 1 and media[0]["storage_backend"] == "filesystem" and "video_session_id" not in media[0]
        with open(media[0]["storage_path"], "rb") as fh:
            assert fh.read() == VIDEO

        for who in (user, OWNER, DESK):
            link = run(server.video_question_clip(asked["id"], who))
            assert link["size_bytes"] == len(VIDEO)
        _refused(lambda: run(server.video_question_clip(asked["id"], stranger)), 403)
        _refused(lambda: run(server.video_question_clip(asked["id"], NO_BOOKINGS)), 403)
        _refused(lambda: _upload(stranger, asked), 403)
        token = link["stream_path"].rsplit("/", 1)[1]
        resp = run(server.video_session_clip_stream(token, _Req(headers={"range": "bytes=0-99"})))
        assert resp.status_code == 206

        _upload(user, asked, VIDEO[::-1], filename="second.mov", mime="video/quicktime")   # replaces the first
        assert not os.path.exists(media[0]["storage_path"])
        _reply(asked)
        e = _refused(lambda: _upload(user, asked), 409)
        assert "answered" in e.detail
        assert _mine(user)[0]["clip_filename"] == "second.mov", "the video stays with the answered question"


def test_a_questions_video_is_cleared_a_month_after_it_was_answered():
    with _buyer() as user:
        old, recent, waiting = _ask(user, PROBLEM + " 1"), _ask(user, PROBLEM + " 2"), _ask(user, PROBLEM + " 3")
        for q in (old, recent, waiting):
            _upload(user, q)
        _reply(old)
        _reply(recent)
        long_ago = (datetime.now(timezone.utc) - timedelta(days=clips.CLIP_KEEP_DAYS + 2)).isoformat()
        run(server.db.help_requests.update_one({"id": old["id"]}, {"$set": {"updated_at": long_ago, "created_at": long_ago}}))
        run(server.db.help_requests.update_one({"id": waiting["id"]}, {"$set": {"updated_at": long_ago, "created_at": long_ago}}))
        old_file = run(server.db.homework_media.find_one({"help_request_id": old["id"]}))["storage_path"]

        run(server.admin_video_sessions(OWNER))   # opening the staff screen tidies up
        assert not os.path.exists(old_file) and not _row(old).get("clip_media_id")
        assert _row(recent).get("clip_media_id"), "answered recently: kept"
        assert _row(waiting).get("clip_media_id"), "still waiting for an answer: never cleared, however old"
