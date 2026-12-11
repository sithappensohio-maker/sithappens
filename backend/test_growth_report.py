"""The New Clients report (domains/growth/report.py).

The rules that matter: a code is proof and beats what someone ticked; a
Meet & Greet is not a booked visit; "came in" means a finished visit; and
nothing is double counted.
"""
import uuid
from datetime import datetime, timedelta, timezone

import _test_env  # noqa: F401 — must run before `import server`
import httpx
import pytest
import server
from _test_loop import run
from domains.growth import report

TAG = "test_growth_report"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")


def test_channel_order_code_beats_what_they_said():
    assert report.channel_for({"lead_source": {"channel": "google"}, "referred_by_code": "X"}) == "google"
    assert report.channel_for({"referred_by_partner_id": "p1"}, "facebook") == "partner"
    assert report.channel_for({"referred_by_code": "ABC"}, "facebook") == "referral"
    assert report.channel_for({}, "facebook") == "facebook"
    assert report.channel_for({"client_status": "walk_in"}) == "walk_in"
    assert report.channel_for({}) == "unknown"


def test_build_counts_each_client_once_and_partners_separately():
    clients = [
        {"id": "a", "lead_source": {"channel": "google"}},
        {"id": "b", "lead_source": {"channel": "google"}},
        {"id": "c", "referred_by_partner_id": "p1", "lead_source": {"channel": "partner"}},
        {"id": "d"},
    ]
    out = report.build(clients=clients, booked={"a", "c"}, visited={"a"}, inquiry_channel={},
                       partner_names={"p1": "Valley Rescue"},
                       inquiries=[{"client_id": "a", "heard_from_channel": "google"}, {"client_id": "z", "heard_from": "my vet"}],
                       event_regs=[{"heard_from": "facebook"}, {"heard_from": "client"}, {}])
    assert out["totals"] == {"new": 4, "booked": 2, "visited": 1}
    rows = {r["key"]: r for r in out["channels"]}
    assert rows["google"] == {"key": "google", "label": "Google search / Maps", "new": 2, "booked": 1, "visited": 1}
    assert out["channels"][-1]["key"] == "unknown"            # "Not asked" always last
    assert out["partners"] == [{"name": "Valley Rescue", "new": 1, "booked": 1, "visited": 0}]
    assert out["inquiries"]["total"] == 2 and out["inquiries"]["booked"] == 1
    assert {i["key"]: i["count"] for i in out["inquiries"]["by_channel"]} == {"google": 1, "other": 1}
    assert {i["key"]: i["count"] for i in out["events"]["by_heard_from"]} == {"facebook": 1, "existing_client": 1, "unknown": 1}


@pytest.fixture
def admin_headers():
    uid = str(uuid.uuid4())
    email = f"{TAG}-admin@example.com"
    run(server.db.users.insert_one({"id": uid, "email": email, "role": "admin", "name": "Report QA",
                                    "password_hash": "x", "token_version": 0, "tag": TAG}))
    yield {"Authorization": f"Bearer {server.create_access_token(uid, email, 'admin', 0)}"}
    run(server.db.users.delete_many({"tag": TAG}))
    run(server.db.clients.delete_many({"tag": TAG}))
    run(server.db.bookings.delete_many({"tag": TAG}))


def test_endpoint_meet_greet_is_not_a_booking(admin_headers):
    now = datetime.now(timezone.utc)
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    for cid in (a, b):
        run(server.db.clients.insert_one({"id": cid, "tag": TAG, "name": "R", "created_at": now.isoformat(),
                                          "lead_source": {"channel": "instagram"}}))
    run(server.db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": a, "status": "approved",
                                       "is_meet_greet": True}))
    run(server.db.bookings.insert_one({"id": str(uuid.uuid4()), "tag": TAG, "client_id": b, "status": "completed"}))
    r = run(_http.get("/api/analytics/new-clients?days=30", headers=admin_headers))
    assert r.status_code == 200, r.text
    ig = next(c for c in r.json()["channels"] if c["key"] == "instagram")
    assert ig["new"] >= 2 and ig["booked"] >= 1
    # a's only booking is a Meet & Greet, so exactly one of the two counts as booked
    assert ig["booked"] == ig["visited"]


def test_endpoint_needs_finance_reports():
    assert run(_http.get("/api/analytics/new-clients")).status_code in (401, 403)
    r = run(_http.get("/api/public/lead-channels"))
    keys = [c["key"] for c in r.json()["channels"]]
    assert "google" in keys and "partner" not in keys and "referral" not in keys
