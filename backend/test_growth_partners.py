"""Partner codes + where new clients came from (domains/growth/attribution.py, routes.py).

What must hold:
  * a partner code records the partner and its offer on the new client,
    and NEVER becomes `referred_by_code` (that one pays a client's reward);
  * a client's own referral code still works exactly as before;
  * the public lookup never names the client behind a referral code;
  * a switched-off partner's code stops working;
  * a long-standing client filling in a form is not re-labelled a new lead.

Disposable tag TEST_GROWTH_PARTNER.
"""
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import bcrypt
import httpx
import pytest
import server
from _test_loop import run
from domains.growth import attribution

TAG = "test_growth_partner"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")


def _email():
    return f"{TAG}-{uuid.uuid4().hex[:8]}@example.com"


@pytest.fixture(scope="module")
def admin_headers():
    uid = str(uuid.uuid4())
    email = f"{TAG}-admin@example.com"
    run(server.db.users.insert_one({"id": uid, "email": email, "role": "admin", "name": "Growth QA",
                                    "password_hash": bcrypt.hashpw(b"x-unused-1", bcrypt.gensalt()).decode(),
                                    "token_version": 0, "tag": TAG}))
    yield {"Authorization": f"Bearer {server.create_access_token(uid, email, 'admin', 0)}"}


@pytest.fixture(scope="module", autouse=True)
def _cleanup():
    yield
    rx = {"$regex": f"^{TAG}"}
    run(server.db.users.delete_many({"email": rx}))
    run(server.db.clients.delete_many({"email": rx}))
    run(server.db.inquiries.delete_many({"email": rx}))
    run(server.db.referral_partners.delete_many({"name": {"$regex": "^QA "}}))


def _partner(admin_headers, code, offer="First week 50% off", **over):
    r = run(_http.post("/api/admin/growth/partners", headers=admin_headers,
                       json={"name": f"QA {code}", "code": code, "offer": offer, **over}))
    assert r.status_code == 200, r.text
    return r.json()


def test_partner_code_is_cleaned_and_unique(admin_headers):
    p = _partner(admin_headers, "qa-rescue1")
    assert p["code"] == "QARESCUE1"
    dup = run(_http.post("/api/admin/growth/partners", headers=admin_headers,
                         json={"name": "QA dup", "code": "QARESCUE1"}))
    assert dup.status_code == 409


def test_admin_only(admin_headers):
    assert run(_http.get("/api/admin/growth/partners")).status_code in (401, 403)


def test_public_lookup_partner_and_switch_off(admin_headers):
    p = _partner(admin_headers, "QAVET2", offer="Free nail trim")
    r = run(_http.get("/api/public/referral/qavet2"))
    assert r.status_code == 200 and r.json() == {"kind": "partner", "code": "QAVET2", "name": "QA QAVET2", "offer": "Free nail trim"}
    run(_http.patch(f"/api/admin/growth/partners/{p['id']}", headers=admin_headers, json={"active": False}))
    assert run(_http.get("/api/public/referral/QAVET2")).status_code == 404


def test_public_lookup_never_names_the_referring_client():
    cid = str(uuid.uuid4())
    run(server.db.clients.insert_one({"id": cid, "name": "Secret Person", "email": _email(), "referral_code": "QAREF9"}))
    r = run(_http.get("/api/public/referral/QAREF9"))
    assert r.json() == {"kind": "client", "code": "QAREF9"}
    assert run(_http.get("/api/public/referral/NOPE123")).status_code == 404


def test_sign_up_with_partner_code_records_partner_not_referral(admin_headers):
    p = _partner(admin_headers, "QASIGNUP3", offer="First day free")
    email = _email()
    r = run(_http.post("/api/auth/register", json={"email": email, "password": "longenough1", "name": "New Person",
                                                    "referred_by_code": "qasignup3", "heard_from": "google"}))
    assert r.status_code == 200, r.text
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0}))
    assert c["referred_by_code"] is None
    assert c["referred_by_partner_id"] == p["id"] and c["referral_offer"] == "First day free"
    assert c["lead_source"]["channel"] == "partner" and c["lead_source"]["via"] == "sign_up"


def test_sign_up_with_client_code_still_a_referral():
    run(server.db.clients.insert_one({"id": str(uuid.uuid4()), "name": "Referrer", "email": _email(), "referral_code": "QACLI4"}))
    email = _email()
    r = run(_http.post("/api/auth/register", json={"email": email, "password": "longenough1", "name": "Friend",
                                                    "referred_by_code": "QACLI4"}))
    assert r.status_code == 200, r.text
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0}))
    assert c["referred_by_code"] == "QACLI4" and "referred_by_partner_id" not in c
    assert c["lead_source"]["channel"] == "referral"


def test_sign_up_heard_from_only():
    email = _email()
    run(_http.post("/api/auth/register", json={"email": email, "password": "longenough1", "name": "Searcher",
                                                "heard_from": "google"}))
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0}))
    assert c["lead_source"]["channel"] == "google"


def test_inquiry_carries_partner_and_offer(admin_headers):
    _partner(admin_headers, "QAINQ5", offer="Puppy class 20% off")
    email = _email()
    body = {"name": "Inq Person", "email": email, "phone": "555-0100", "preferred_contact": "text",
            "dog_name": "Bean", "breed": "Lab", "dog_age": "1", "interests": ["daycare"], "concerns": ["other"],
            "message": "Hi", "ref_code": "QAINQ5", "heard_from_channel": "facebook", "heard_from": "a post"}
    r = run(_http.post("/api/public/contact-inquiry", json=body))
    assert r.status_code == 200, r.text
    inq = run(server.db.inquiries.find_one({"id": r.json()["id"]}, {"_id": 0}))
    assert inq["referred_by"] == "QA QAINQ5" and inq["referral_offer"] == "Puppy class 20% off"
    assert inq["heard_from_channel"] == "facebook"
    c = run(server.db.clients.find_one({"id": inq["client_id"]}, {"_id": 0}))
    assert c["lead_source"]["channel"] == "partner"     # the code is proof; it wins over what they ticked


def test_existing_active_client_is_not_relabelled():
    cid = str(uuid.uuid4())
    run(server.db.clients.insert_one({"id": cid, "name": "Old Timer", "email": _email(), "client_status": "active"}))
    run(attribution.stamp_existing(server.db, cid, resolved=None, heard_from="google", via="inquiry"))
    c = run(server.db.clients.find_one({"id": cid}, {"_id": 0}))
    assert "lead_source" not in c


def test_partner_stats_count_signups_and_bookings(admin_headers):
    p = _partner(admin_headers, "QASTATS6")
    email = _email()
    run(_http.post("/api/auth/register", json={"email": email, "password": "longenough1", "name": "Stat Person",
                                                "referred_by_code": "QASTATS6"}))
    c = run(server.db.clients.find_one({"email": email}, {"_id": 0, "id": 1}))
    run(server.db.bookings.insert_one({"id": str(uuid.uuid4()), "client_id": c["id"], "status": "completed",
                                       "tag": TAG, "created_at": "2026-12-01T00:00:00+00:00"}))
    rows = run(_http.get("/api/admin/growth/partners", headers=admin_headers)).json()["partners"]
    mine = next(r for r in rows if r["id"] == p["id"])
    assert mine["stats"] == {"clients": 1, "booked": 1, "visited": 1}
    run(server.db.bookings.delete_many({"tag": TAG}))
