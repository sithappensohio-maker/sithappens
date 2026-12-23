"""People who arrive through the public website are counted as such
(domains/growth/attribution.py, domains/growth/report.py).

Pins:
  * only a well-formed website arrival is kept (site, page path, utm_*), and
    nothing free-form or unknown gets through;
  * "website" is a channel the code sets from a real arrival: a form cannot
    claim it, it is not offered as a choice, and what the person said about
    how they found us (or a code) still wins;
  * sign-up, the meet & greet request and the contact questionnaire all stamp
    the arrival on the new client (first touch only) and on the inquiry;
  * the New Clients report has a "Through the website" section, by page.

Disposable tag TEST_WEB_ATTR.
"""
import random
import uuid
from datetime import date, timedelta

import httpx
import pytest

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.growth import attribution, report

TAG = "TEST_WEB_ATTR"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
ARRIVAL = {"site": "website", "page": "/dog-daycare", "utm_source": "google", "utm_medium": "cpc"}


@pytest.fixture(autouse=True)
def _cleanup(monkeypatch):
    async def quiet(**kw):
        return True
    monkeypatch.setattr(email_service, "_dispatch", quiet)
    run(server.db.auth_rate_limits.delete_many({}))
    yield
    run(server.db.bookings.delete_many({"client_name": {"$regex": TAG}}))
    run(server.db.inquiries.delete_many({"name": {"$regex": TAG}}))
    run(server.db.clients.delete_many({"name": {"$regex": TAG}}))
    run(server.db.users.delete_many({"name": {"$regex": TAG}}))


def _email():
    return f"{TAG.lower()}-{uuid.uuid4().hex[:8]}@example.com"


# ---------------------------------------------------------------- rules

def test_only_a_well_formed_arrival_is_kept():
    assert attribution.clean_landing(ARRIVAL) == ARRIVAL
    assert attribution.clean_landing({"site": "elsewhere", "page": "/"}) is None
    assert attribution.clean_landing("website") is None
    dirty = attribution.clean_landing({"site": "website", "page": "/x?<script>", "utm_source": "a b",
                                       "utm_campaign": "x" * 61, "email": "someone@example.com"})
    assert dirty == {"site": "website"}
    assert attribution.clean_landing({"site": "website", "page": "/Dog-Boarding"})["page"] == "/dog-boarding"


def test_website_is_set_from_an_arrival_never_claimed_or_offered():
    assert attribution.lead_source(resolved=None, via="inquiry", landing=ARRIVAL)["channel"] == "website"
    said = attribution.lead_source(resolved=None, heard_from="google", via="inquiry", landing=ARRIVAL)
    assert said["channel"] == "google" and said["landing"]["page"] == "/dog-daycare"
    coded = attribution.lead_source(resolved={"kind": "client", "code": "ABC123"}, via="sign_up", landing=ARRIVAL)
    assert coded["channel"] == "referral" and coded["landing"]["site"] == "website"
    claimed = attribution.lead_source(resolved=None, heard_from="website", via="sign_up")
    assert claimed["channel"] == "other"                     # a form saying "website" proves nothing
    assert "website" not in attribution.PICKABLE
    r = run(_http.get("/api/public/lead-channels"))
    assert "website" not in [c["key"] for c in r.json()["channels"]]


# ---------------------------------------------------------------- the three doors

def test_sign_up_from_the_website_is_stamped():
    email = _email()
    r = run(_http.post("/api/auth/register", json={"email": email, "password": "Woofwoof-123", "name": f"{TAG} Signup",
                                                    "landing": {**ARRIVAL, "page": "/dog-boarding"}}))
    assert r.status_code == 200, r.text
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0, "lead_source": 1}))
    assert c["lead_source"]["channel"] == "website"
    assert c["lead_source"]["via"] == "sign_up"
    assert c["lead_source"]["landing"] == {**ARRIVAL, "page": "/dog-boarding"}


def test_sign_up_without_an_arrival_is_unchanged():
    email = _email()
    r = run(_http.post("/api/auth/register", json={"email": email, "password": "Woofwoof-123", "name": f"{TAG} Plain"}))
    assert r.status_code == 200, r.text
    assert "lead_source" not in run(server.db.clients.find_one({"email": email}, {"_id": 0, "lead_source": 1}))


def _contact(email, **extra):
    return run(_http.post("/api/public/contact-inquiry", json={
        "name": f"{TAG} Inquirer", "email": email, "phone": "330-555-0101", "preferred_contact": "text",
        "dog_name": "Rex", "breed": "Lab", "dog_age": "2", "interests": ["boarding"], "concerns": ["other"],
        "message": "Hello", **extra}))


def test_contact_questionnaire_stamps_client_and_inquiry_first_touch_only():
    email = _email()
    assert _contact(email, landing=ARRIVAL).status_code == 200
    inq = run(server.db.inquiries.find_one({"email": email}, {"_id": 0}))
    assert inq["landing"] == ARRIVAL
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0, "lead_source": 1}))
    assert c["lead_source"]["channel"] == "website" and c["lead_source"]["landing"]["utm_source"] == "google"
    # Reaching out again from another page does not rewrite where they first came from.
    assert _contact(email, landing={"site": "website", "page": "/contact"}, heard_from_channel="facebook").status_code == 200
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0, "lead_source": 1}))
    assert c["lead_source"]["landing"]["page"] == "/dog-daycare"


def test_contact_form_cannot_claim_website_without_arriving():
    email = _email()
    assert _contact(email, heard_from_channel="website").status_code == 200
    inq = run(server.db.inquiries.find_one({"email": email}, {"_id": 0}))
    assert "heard_from_channel" not in inq and "landing" not in inq


@pytest.fixture
def _open_hours():
    hours = {d: {"closed": False, "open": "09:00", "close": "17:00"} for d in server.DEFAULT_DAYS}
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"meet_greet": {
        "enabled": True, "slot_minutes": 30, "min_lead_hours": 0, "max_advance_days": 900, "hours": hours}}}))
    try:
        yield
    finally:
        run(server.db.settings.replace_one({"id": "global"}, before))


def test_meet_greet_request_from_the_website_is_stamped(_open_hours):
    d = date.today() + timedelta(days=200 + random.randint(0, 600))
    while d.weekday() != 2:
        d += timedelta(days=1)
    email = _email()
    r = run(_http.post("/api/public/meet-greet-request", json={
        "owner_name": f"{TAG} Owner", "email": email, "phone": "330-555-0102", "dog_name": "Biscuit",
        "date": d.isoformat(), "time": "11:00", "interests": ["daycare"], "heard_from": "facebook",
        "landing": ARRIVAL}))
    assert r.status_code == 200, r.text
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0, "lead_source": 1}))
    assert c["lead_source"]["channel"] == "facebook"           # what they said wins…
    assert c["lead_source"]["via"] == "meet_greet"
    assert c["lead_source"]["landing"]["page"] == "/dog-daycare"   # …and the website arrival is kept beside it


# ---------------------------------------------------------------- the report

def test_report_has_a_through_the_website_section_by_page():
    clients = [
        {"id": "a", "lead_source": {"channel": "website", "landing": {"site": "website", "page": "/dog-daycare"}}},
        {"id": "b", "lead_source": {"channel": "google", "landing": {"site": "website", "page": "/dog-daycare"}}},
        {"id": "c", "lead_source": {"channel": "website", "landing": {"site": "website", "page": "/dog-boarding"}}},
        {"id": "d", "lead_source": {"channel": "google"}},
    ]
    out = report.build(clients=clients, booked={"a", "c"}, visited={"a"}, inquiry_channel={}, partner_names={},
                       inquiries=[{"landing": {"site": "website"}}, {}], event_regs=[])
    web = out["website"]
    assert (web["new"], web["booked"], web["visited"], web["inquiries"]) == (3, 2, 1, 1)
    assert [(p["key"], p["new"], p["booked"]) for p in web["pages"]] == [("/dog-daycare", 2, 1), ("/dog-boarding", 1, 1)]
    assert {r["key"]: r["label"] for r in out["channels"]}["website"] == "Our website"
