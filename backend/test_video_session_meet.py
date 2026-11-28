"""A fresh Google Meet link for each video session (domains/video_sessions/meet.py).
Owner request, 2026-11-28: "a fresh Meet link made automatically per
session, instead of one shared link".

Pins:

  * nothing changes until the server has the Google client id/secret AND the
    owner has pressed Connect;
  * connecting is the owner's login only, the key is kept sealed, and no
    screen is ever sent it;
  * a session gets its own link when it is CONFIRMED (scheduled free, or
    paid), and the email, the client's portal and the staff screen all use
    that one link;
  * Google failing never fails a booking or a payment: the session uses the
    link saved in Setup;
  * when Google takes the access away, the app says so and stops trying
    until the owner connects again;
  * with Google connected, clients can book without a saved link.

Google itself is faked: no test talks to it. Disposable tag TEST_VIDEO_MEET.
"""
import asyncio
import base64
import json
from datetime import timedelta
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.video_sessions import meet, sessions
from test_video_session_payment import _book, _buyer, _pay, _row, _wednesday, stripe_and_settings  # noqa: F401

TAG = "TEST_VIDEO_MEET"
OWNER_ID = f"{TAG}-owner"
OWNER = {"id": OWNER_ID, "role": "admin", "name": "Pat Owner"}
MANAGER = {"id": f"{TAG}-mgr", "role": "employee", "staff_role": "manager", "name": "Mo Manager",
           "permission_overrides": {"settings": True, "booking_edit": True, "pricing": True}}
SAVED = "https://meet.example.com/pay-room"   # the link test_video_session_payment's fixture saves in Setup
G = vars(server)


class _Reply:
    def __init__(self, status, body):
        self.status_code, self._body, self.text = status, body, json.dumps(body)

    def json(self):
        return self._body


def _id_token(email):
    part = base64.urlsafe_b64encode(json.dumps({"email": email}).encode()).decode().rstrip("=")
    return f"x.{part}.y"


@pytest.fixture
def google(monkeypatch):
    """A stand-in for Google. `calls` records what was asked; set `refuse`
    to make the next kind of call fail the way Google does."""
    state = {"calls": [], "refuse": None, "made": 0}

    async def post_form(url, data):
        state["calls"].append((url, dict(data)))
        if url == meet.REVOKE_URL:
            return _Reply(200, {})
        if state["refuse"] == "token":
            return _Reply(400, {"error": "invalid_grant"})
        if data.get("grant_type") == "authorization_code":
            return _Reply(200, {"access_token": "at-1", "expires_in": 3600, "refresh_token": "rt-secret-1",
                                "scope": "openid https://www.googleapis.com/auth/meetings.space.created",
                                "id_token": _id_token("trainer@example.com")})
        return _Reply(200, {"access_token": "at-2", "expires_in": 3600})

    async def post_json(url, body, token):
        state["calls"].append((url, dict(body), token))
        if state["refuse"] == "space":
            return _Reply(503, {"error": "unavailable"})
        if state["refuse"] == "offline":
            raise httpx.ConnectError("no route")
        state["made"] += 1
        code = f"abc-{state['made']:04d}-xyz"
        return _Reply(200, {"name": f"spaces/s{state['made']}", "meetingUri": f"https://meet.google.com/{code}", "meetingCode": code})

    monkeypatch.setattr(meet, "_post_form", post_form)
    monkeypatch.setattr(meet, "_post_json", post_json)
    monkeypatch.setenv("GOOGLE_MEET_CLIENT_ID", "client-id.apps.example")
    monkeypatch.setenv("GOOGLE_MEET_CLIENT_SECRET", "client-secret")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    meet._cache.update({"value": None, "expires_at": 0.0})
    run(server.db.users.update_one({"id": OWNER_ID}, {"$set": {"id": OWNER_ID, "role": "admin", "name": "Pat Owner",
                                                                "email": f"{TAG}@example.com"}}, upsert=True))
    run(server.db[meet.COLLECTION].delete_many({}))
    try:
        yield state
    finally:
        run(server.db[meet.COLLECTION].delete_many({}))
        run(server.db.users.delete_many({"id": OWNER_ID}))
        meet._cache.update({"value": None, "expires_at": 0.0})


@pytest.fixture
def sent(monkeypatch):
    out = []

    async def capture(*, slug, to_email, ctx=None, rows=None, **kw):
        out.append({"slug": slug, "to": to_email, "rows": dict(rows or [])})
        return True
    monkeypatch.setattr(email_service, "_dispatch", capture)
    return out


def _connect(google):
    """The owner presses Connect, allows it on Google's screen, and comes back."""
    url = run(server.admin_video_meet_connect(OWNER))["url"]
    state = parse_qs(urlparse(url).query)["state"][0]
    return url, run(server.video_meet_callback(code="one-time-code", state=state, error=""))


def _schedule_free(user, day, when="10:00"):
    return run(server.admin_schedule_video_session(server.VideoScheduleIn(
        client_id=user["client_id"], dog_id=user["dog_id"], date=day, time=when, free=True, free_reason="long-time client"), OWNER))


# ───────────────────────────── connecting

def test_nothing_changes_until_google_is_set_up_and_connected(google, monkeypatch, sent):
    monkeypatch.delenv("GOOGLE_MEET_CLIENT_ID")
    status = run(server.admin_video_session_settings(OWNER))["meet"]
    assert status["configured"] is False and status["connected"] is False
    with pytest.raises(HTTPException) as err:   # no client id on the server: Connect says what is missing
        run(server.admin_video_meet_connect(OWNER))
    assert err.value.status_code == 409 and "server" in err.value.detail

    monkeypatch.setenv("GOOGLE_MEET_CLIENT_ID", "client-id.apps.example")
    status = run(server.admin_video_session_settings(OWNER))["meet"]
    assert status["configured"] is True and status["connected"] is False
    assert status["redirect_uri"] == "https://app.example.test/api/video-sessions/meet/callback"
    with _buyer() as user:   # set up but not connected: a session still uses the saved link
        made = _schedule_free(user, _wednesday())
        assert made["join_url"] == SAVED and made["own_link"] is False
        assert "meet_url" not in _row(made)["video"]
    assert not [c for c in google["calls"] if c[0] == meet.SPACES_URL]


def test_the_owner_connects_and_the_key_is_sealed_and_never_shown(google):
    url, back = _connect(google)
    asked = parse_qs(urlparse(url).query)
    assert url.startswith(meet.AUTH_URL) and asked["access_type"] == ["offline"] and asked["prompt"] == ["consent"]
    assert "meetings.space.created" in asked["scope"][0]
    assert asked["redirect_uri"] == ["https://app.example.test/api/video-sessions/meet/callback"]
    assert back.status_code == 303 and back.headers["location"] == "https://app.example.test/admin/training/video?meet=connected"

    exchange = next(c[1] for c in google["calls"] if c[1].get("grant_type") == "authorization_code")
    assert exchange["code"] == "one-time-code" and exchange["client_secret"] == "client-secret"

    row = run(server.db[meet.COLLECTION].find_one({"id": meet.ROW_ID}, {"_id": 0}))
    assert "rt-secret-1" not in json.dumps(row), "the key is kept sealed, never as plain text"
    assert meet._unseal(G, row["refresh_token"]) == "rt-secret-1"

    shown = run(server.admin_video_session_settings(OWNER))
    assert shown["meet"]["connected"] is True and shown["meet"]["account"] == "trainer@example.com"
    assert shown["own_links"] is True
    assert "rt-secret-1" not in json.dumps(shown) and "refresh_token" not in json.dumps(shown)
    # The collection is deliberately left out of backups (it is a secret).
    assert meet.COLLECTION in server.BACKUP_EXCLUDED and meet.COLLECTION not in server.BACKUP_COLLECTIONS


def test_only_the_owners_login_connects_and_a_stale_or_forged_return_is_refused(google):
    for call in (server.admin_video_meet_connect, server.admin_video_meet_disconnect):
        with pytest.raises(HTTPException) as err:   # a manager with the settings permission still may not
            run(call(MANAGER))
        assert err.value.status_code == 403

    def came_back(**params):
        back = run(server.video_meet_callback(**{"code": "", "state": "", "error": "", **params}))
        return parse_qs(urlparse(back.headers["location"]).query)

    assert came_back(code="c", state="not-a-real-state")["meet"] == ["failed"]
    # A sign-in link signed by this server, but for something else, is not accepted.
    other = server.jwt.encode({"kind": "something_else", "sub": OWNER_ID}, server.JWT_SECRET, algorithm=server.JWT_ALG)
    assert came_back(code="c", state=other)["meet"] == ["failed"]
    said_no = came_back(error="access_denied")
    assert said_no["meet"] == ["failed"] and "didn't allow" in said_no["why"][0]
    assert run(server.db[meet.COLLECTION].count_documents({})) == 0

    # A state made for an account that is not the owner's connects nothing.
    run(server.db.users.update_one({"id": OWNER_ID}, {"$set": {"role": "employee"}}))
    url = meet.connect_url(G, OWNER)
    state = parse_qs(urlparse(url).query)["state"][0]
    assert came_back(code="c", state=state)["meet"] == ["failed"]
    assert run(server.db[meet.COLLECTION].count_documents({})) == 0


# ───────────────────────────── a link per session

def test_each_confirmed_session_gets_its_own_link_everywhere(google, sent):
    _connect(google)
    with _buyer() as user, _buyer() as other:
        first = _schedule_free(user, _wednesday(), "10:00")
        second = _schedule_free(other, _wednesday(), "10:00")
        assert first["join_url"].startswith("https://meet.google.com/") and first["own_link"] is True
        assert second["join_url"].startswith("https://meet.google.com/") and second["join_url"] != first["join_url"]
        assert _row(first)["video"]["meet_url"] == first["join_url"] and _row(first)["video"]["meet_space"]

        asked = [c for c in google["calls"] if c[0] == meet.SPACES_URL]
        assert len(asked) == 2 and asked[0][1] == {"config": {"accessType": "OPEN"}} and asked[0][2] in ("at-1", "at-2")

        # The client's portal, the staff screen and the email all carry THIS session's link.
        mine = run(server.portal_video_sessions(user))["sessions"]
        assert [s["join_url"] for s in mine] == [first["join_url"]]
        listed = run(server.admin_video_sessions(OWNER))
        assert listed["own_links"] is True
        assert next(s for s in listed["sessions"] if s["id"] == first["id"])["join_url"] == first["join_url"]
        mail = [m for m in sent if m["slug"] == "client_booking_approved"]
        assert sorted(m["rows"]["Join the call"] for m in mail) == sorted([first["join_url"], second["join_url"]])

        # Moving it keeps the same link: the client is told the new time, not a new room.
        moved = run(server.admin_move_video_session(first["id"], server.VideoMoveIn(date=_wednesday(), time="11:00"), OWNER))
        assert moved["join_url"] == first["join_url"]
        assert len([c for c in google["calls"] if c[0] == meet.SPACES_URL]) == 2


def test_a_paid_session_gets_its_link_when_the_payment_lands_not_before(google, sent):
    _connect(google)
    with _buyer() as user:
        booked = _book(user, _wednesday())
        assert booked["state"] == "awaiting_payment" and booked["join_url"] == ""
        assert not [c for c in google["calls"] if c[0] == meet.SPACES_URL], "no link is made for an unpaid hold"
        order, attempt, session = _pay(user, booked)
        link = _row(booked)["video"]["meet_url"]
        assert link.startswith("https://meet.google.com/")
        assert [m["rows"]["Join the call"] for m in sent if m["slug"] == "client_booking_approved"] == [link]
        # The same payment delivered again makes no second link.
        run(server._apply_shop_payment(attempt, session))
        assert _row(booked)["video"]["meet_url"] == link
        assert len([c for c in google["calls"] if c[0] == meet.SPACES_URL]) == 1


def test_two_confirmations_at_once_leave_one_link(google):
    _connect(google)
    with _buyer() as user:
        made = _schedule_free(user, _wednesday())
        run(server.db.bookings.update_one({"id": made["id"]}, {"$unset": {"video.meet_url": "", "video.meet_space": ""}}))
        row = _row(made)

        async def both():
            return await asyncio.gather(sessions.ensure_link(G, row), sessions.ensure_link(G, row))
        a, b = run(both())
        saved = _row(made)["video"]["meet_url"]
        assert a["video"]["meet_url"] == saved and b["video"]["meet_url"] == saved


# ───────────────────────────── when Google fails

@pytest.mark.parametrize("failure", ["space", "offline"])
def test_google_failing_never_fails_a_booking_or_a_payment(google, sent, failure):
    _connect(google)
    google["refuse"] = failure
    with _buyer() as user:
        made = _schedule_free(user, _wednesday(), "10:00")
        assert made["state"] == "confirmed" and made["join_url"] == SAVED and made["own_link"] is False
        booked = _book(user, _wednesday(), "13:00")
        order, _, _ = _pay(user, booked)
        assert order["fulfillment_status"] == "fulfilled" and _row(booked)["video"]["paid"] is True
        assert {m["rows"]["Join the call"] for m in sent if m["slug"] == "client_booking_approved"} == {SAVED}
    status = run(server.admin_video_session_settings(OWNER))["meet"]
    assert status["connected"] is True and "backup link" in status["last_error"]

    google["refuse"] = None   # Google is back: the next session gets its own link, and the note clears
    with _buyer() as user:
        assert _schedule_free(user, _wednesday())["own_link"] is True
    assert run(server.admin_video_session_settings(OWNER))["meet"]["last_error"] == ""


def test_when_google_takes_the_access_away_the_app_says_so_and_stops_trying(google):
    _connect(google)
    meet._cache.update({"value": None, "expires_at": 0.0})   # the short-lived token has run out
    google["refuse"] = "token"
    with _buyer() as user:
        assert _schedule_free(user, _wednesday(), "10:00")["join_url"] == SAVED
        status = run(server.admin_video_session_settings(OWNER))["meet"]
        assert status["connected"] is False and status["needs_reconnect"] is True and "Connect Google again" in status["last_error"]
        asked = len(google["calls"])
        assert _schedule_free(user, _wednesday(), "13:00")["join_url"] == SAVED
        assert len(google["calls"]) == asked, "a broken connection is not retried on every booking"

    google["refuse"] = None
    _connect(google)   # connecting again mends it
    assert run(server.admin_video_session_settings(OWNER))["meet"]["connected"] is True


def test_with_google_connected_clients_can_book_without_a_saved_link(google):
    body = dict(enabled=True, join_url="", min_lead_hours=12, max_advance_days=365, hours=sessions.default_hours())
    saved = run(server.admin_save_video_session_settings(server.VideoSettingsIn(**body), OWNER))
    assert saved["open_to_clients"] is False
    with _buyer() as user:
        assert run(server.video_session_info(user))["available"] is False
        _connect(google)
        assert run(server.admin_video_session_settings(OWNER))["open_to_clients"] is True
        assert run(server.video_session_info(user))["available"] is True
        made = _schedule_free(user, _wednesday())
        assert made["join_url"].startswith("https://meet.google.com/")


def test_disconnecting_stops_new_links_and_keeps_the_ones_already_made(google):
    _connect(google)
    with _buyer() as user:
        first = _schedule_free(user, _wednesday(), "10:00")
        after = run(server.admin_video_meet_disconnect(OWNER))
        assert after["meet"]["connected"] is False and after["own_links"] is False
        assert run(server.db[meet.COLLECTION].count_documents({})) == 0
        assert any(c[0] == meet.REVOKE_URL and c[1] == {"token": "rt-secret-1"} for c in google["calls"])
        second = _schedule_free(user, _wednesday(), "13:00")
        assert second["join_url"] == SAVED
        mine = {s["id"]: s["join_url"] for s in run(server.portal_video_sessions(user))["sessions"]}
        assert mine[first["id"]] == first["join_url"] and mine[second["id"]] == SAVED


def test_the_day_before_reminder_carries_the_sessions_own_link(google, sent):
    import daily_jobs
    _connect(google)
    with _buyer() as user:
        made = _schedule_free(user, _wednesday())
        tomorrow = (daily_jobs._today_local() + timedelta(days=1)).isoformat()
        run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": tomorrow}}))
        sent.clear()
        run(daily_jobs.run_appointment_reminder_job(server.db))
        mine = [m for m in sent if m["slug"] == "client_appointment_reminder" and m["rows"].get("Join the call")]
        assert made["join_url"] in {m["rows"]["Join the call"] for m in mine}
