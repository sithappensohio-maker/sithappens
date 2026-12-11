"""Shareable report cards (domains/growth/share.py).

  * only the dog's owner can share (or stop sharing) a visit;
  * the public view never carries the staff note, the owner's name or prices;
  * photos come back as real images (link previews need a URL, not a data URI);
  * stopping sharing kills the link;
  * the page carries the owner's referral code for its "Book" buttons.

Disposable tag test_growth_share.
"""
import base64
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import httpx
import pytest
import server
from _test_loop import run

TAG = "test_growth_share"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
PNG = base64.b64encode(b"\x89PNG\r\n\x1a\nfakepngbytes").decode()


def _client_user():
    cid, uid = str(uuid.uuid4()), str(uuid.uuid4())
    email = f"{TAG}-{cid[:6]}@example.com"
    run(server.db.clients.insert_one({"id": cid, "name": "Private Owner Name", "email": email, "tag": TAG}))
    run(server.db.users.insert_one({"id": uid, "email": email, "role": "client", "client_id": cid, "name": "Owner",
                                    "password_hash": "x", "token_version": 0, "tag": TAG}))
    return cid, {"Authorization": f"Bearer {server.create_access_token(uid, email, 'client', 0)}"}


def _visit(cid, **rc):
    bid = str(uuid.uuid4())
    run(server.db.bookings.insert_one({
        "id": bid, "tag": TAG, "client_id": cid, "client_name": "Private Owner Name", "dog_name": "Nugget",
        "service_type": "daycare", "date": "2026-12-05", "status": "completed", "actual_price": 32,
        "report_card": {"photos": [f"data:image/png;base64,{PNG}"], "mood_tags": ["Playful"],
                        "note": "Gave his anxiety meds at noon", **rc}}))
    return bid


@pytest.fixture(scope="module", autouse=True)
def _cleanup():
    yield
    run(server.db.bookings.delete_many({"tag": TAG}))
    run(server.db.clients.delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"tag": TAG}))


def test_owner_shares_and_public_sees_only_safe_facts():
    cid, h = _client_user()
    bid = _visit(cid)
    r = run(_http.post(f"/api/portal/bookings/{bid}/report-card/share", headers=h))
    assert r.status_code == 200, r.text
    token = r.json()["token"]
    again = run(_http.post(f"/api/portal/bookings/{bid}/report-card/share", headers=h)).json()
    assert again["token"] == token                          # one link per visit

    pub = run(_http.get(f"/api/public/share/visit/{token}"))
    assert pub.status_code == 200
    body = pub.json()
    assert body["dog_name"] == "Nugget" and body["mood_tags"] == ["Playful"]
    text = pub.text
    assert "meds" not in text and "Private Owner Name" not in text and "32" not in text.replace("2026-12-05", "")
    assert body["ref_code"]                                  # the owner's referral code for the Book buttons
    c = run(server.db.clients.find_one({"id": cid}, {"_id": 0, "referral_code": 1}))
    assert body["ref_code"] == c["referral_code"]

    img = run(_http.get(body["photo_urls"][0].replace("/api", "/api", 1)))
    assert img.status_code == 200 and img.headers["content-type"] == "image/png"
    assert img.content.startswith(b"\x89PNG")

    meta = run(_http.get(f"/api/public/share/visit/{token}/page-meta"))
    assert 'property="og:image"' in meta.text and "noindex" in meta.text


def test_someone_else_cannot_share_or_unshare():
    owner, _h = _client_user()
    _other, other_h = _client_user()
    bid = _visit(owner)
    assert run(_http.post(f"/api/portal/bookings/{bid}/report-card/share", headers=other_h)).status_code == 403
    assert run(_http.delete(f"/api/portal/bookings/{bid}/report-card/share", headers=other_h)).status_code == 403


def test_stop_sharing_kills_the_link():
    cid, h = _client_user()
    bid = _visit(cid)
    token = run(_http.post(f"/api/portal/bookings/{bid}/report-card/share", headers=h)).json()["token"]
    assert run(_http.delete(f"/api/portal/bookings/{bid}/report-card/share", headers=h)).status_code == 200
    assert run(_http.get(f"/api/public/share/visit/{token}")).status_code == 404
    assert run(_http.get(f"/api/public/share/visit/{token}/photo/0")).status_code == 404


def test_nothing_to_share_is_refused_and_unknown_tokens_404():
    cid, h = _client_user()
    bid = _visit(cid, photos=[], mood_tags=[])
    assert run(_http.post(f"/api/portal/bookings/{bid}/report-card/share", headers=h)).status_code == 400
    assert run(_http.get("/api/public/share/visit/not-a-real-token")).status_code == 404
