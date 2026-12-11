"""Growth follow-ups (domains/growth/followups.py): one friendly email to
people who reached out but never booked.

Each test proves a rule that, if broken, emails the wrong person: someone
who already booked, someone who unsubscribed, a closed inquiry, an old
backlog, or the same person twice.

Disposable tag TEST_GROWTH.
"""
import uuid
from datetime import datetime, timedelta, timezone

import _test_env  # noqa: F401 — must run before `import server`
import pytest
import server
from _test_loop import run
from domains.growth import followups
from domains.growth.settings import growth_settings

TAG = "TEST_GROWTH"
REAL_QUEUE = followups.email_service.queue_growth_followup   # before any test swaps it out
NOW = datetime(2026, 12, 11, 15, 0, tzinfo=timezone.utc)
db = None


@pytest.fixture(autouse=True)
def _setup(monkeypatch):
    global db
    db = server.db
    sent = []

    async def _fake_queue(**kw):
        sent.append(kw)
        return True

    monkeypatch.setattr(followups.email_service, "queue_growth_followup", _fake_queue)
    yield sent
    run(db.inquiries.delete_many({"tag": TAG}))
    run(db.clients.delete_many({"tag": TAG}))
    run(db.bookings.delete_many({"tag": TAG}))
    run(db.email_optouts.delete_many({"email": {"$regex": "growth-test"}}))
    run(db.notification_log.delete_many({"key": {"$regex": "^growth:"}}))
    run(db.settings.update_one({"id": "global"}, {"$unset": {"growth": ""}}))


def _inquiry(days_ago=5, status="new", **over):
    cid = str(uuid.uuid4())
    email = f"growth-test-{cid[:6]}@example.test"
    run(db.clients.insert_one({"id": cid, "name": f"{TAG} Pat", "email": email, "tag": TAG,
                               "client_status": "prospect", "deleted_at": None, **over.pop("client", {})}))
    inq = {"id": str(uuid.uuid4()), "tag": TAG, "name": "Pat Lee", "email": email, "dog_name": "Biscuit",
           "status": status, "client_id": cid,
           "created_at": (NOW - timedelta(days=days_ago)).isoformat(), **over}
    run(db.inquiries.insert_one(dict(inq)))
    return inq


def _job():
    return run(followups.run_inquiry_followup_job(db, now=NOW))


def test_sends_once_to_someone_who_never_booked(_setup):
    inq = _inquiry()
    assert _job()["queued"] == 1
    assert _setup[0]["to_email"] == inq["email"] and _setup[0]["kind"] == "inquiry"
    assert _setup[0]["dog_name"] == "Biscuit"
    # The real queue writes the outbox row; simulate it having gone out.
    run(db.notification_log.insert_one({"key": _setup[0]["key"]}))
    assert _job()["queued"] == 0


def test_never_to_someone_who_booked_since(_setup):
    inq = _inquiry()
    run(db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": inq["client_id"],
                                "status": "pending", "created_at": (NOW - timedelta(days=3)).isoformat()}))
    assert _job()["queued"] == 0


def test_an_older_booking_does_not_count(_setup):
    inq = _inquiry()
    run(db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": inq["client_id"],
                                "status": "completed", "created_at": (NOW - timedelta(days=400)).isoformat()}))
    assert _job()["queued"] == 1


def test_not_too_soon_and_never_an_old_backlog(_setup):
    _inquiry(days_ago=2)     # under the 4-day wait
    _inquiry(days_ago=30)    # past the week of catch-up
    assert _job()["queued"] == 0


def test_closed_unsubscribed_or_archived_get_nothing(_setup):
    _inquiry(status="closed")
    _inquiry(client={"marketing_email_opt_out": True})
    _inquiry(client={"deleted_at": "2026-12-01T00:00:00+00:00"})
    inq = _inquiry()
    run(db.email_optouts.insert_one({"email": inq["email"]}))
    assert _job()["queued"] == 0


def test_switch_off_sends_nothing(_setup):
    _inquiry()
    run(db.settings.update_one({"id": "global"}, {"$set": {"growth": {"inquiry_followup": {"enabled": False}}}}, upsert=True))
    assert _job() == {"queued": 0, "skipped": 0, "disabled": True}


def test_owner_offer_line_is_passed_through(_setup):
    _inquiry()
    run(db.settings.update_one({"id": "global"}, {"$set": {"growth": {"inquiry_followup": {"offer_line": "First day free!"}}}}, upsert=True))
    _job()
    assert _setup[0]["offer_line"] == "First day free!"


def test_still_wanted_rechecked_at_send_time(_setup):
    inq = _inquiry()
    assert run(followups.still_wanted(db, {"reason": "inquiry", "inquiry_id": inq["id"]}))
    run(db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": inq["client_id"],
                                "status": "approved", "created_at": (NOW - timedelta(days=1)).isoformat()}))
    assert not run(followups.still_wanted(db, {"reason": "inquiry", "inquiry_id": inq["id"]}))


def test_settings_are_clamped():
    g = growth_settings({"growth": {"inquiry_followup": {"days_after": 999, "offer_line": "x" * 900}}})
    assert g["inquiry_followup"]["days_after"] == 30
    assert len(g["inquiry_followup"]["offer_line"]) == 300
    assert g["event_followup"]["enabled"] is True


def test_inquiries_list_marks_booked_and_never_booked(_setup):
    a = _inquiry()
    b = _inquiry()
    run(db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": b["client_id"],
                                "status": "approved", "created_at": NOW.isoformat()}))
    out = run(server.list_inquiries(status="all", _={"role": "admin"}))
    rows = {r["id"]: r for r in out["items"]}
    assert rows[a["id"]]["booked_at"] is None
    assert rows[b["id"]]["booked_at"] == NOW.isoformat()
    assert out["counts"]["never_booked"] >= 1


def test_real_email_has_unsubscribe_offer_and_meet_greet_link():
    key = f"growth:inquiry_followup:render-{uuid.uuid4().hex[:6]}"
    ok = run(REAL_QUEUE(
        to_email="growth-test-render@example.test", kind="inquiry", first_name="Pat", dog_name="Biscuit",
        offer_line="First <day> free!", meet_greet=True, base_url="https://site.test",
        unsubscribe="https://site.test/api/email/unsubscribe?token=abc", key=key,
        meta={"kind": "growth_followup", "reason": "inquiry", "inquiry_id": "x"}))
    try:
        assert ok
        row = run(db.email_outbox.find_one({"key": key}, {"_id": 0}))
        assert "Biscuit" in row["subject"]
        assert "Unsubscribe" in row["html"] and "token=abc" in row["html"]
        assert "First &lt;day&gt; free!" in row["html"]          # the owner's words, escaped
        assert "https://site.test/?meet_greet=1" in row["html"]
    finally:
        run(db.email_outbox.delete_many({"key": key}))
