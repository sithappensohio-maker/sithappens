"""The public website's API (domains/website/routes.py), end to end.

Pins: the Website section is behind its own permission (a front-desk login is
refused; the public endpoints need no login and never show a draft); a page
works before anyone edits it (the seeded copy); drafts, publishing, version
restore and two people editing at once; prices on the page follow the
Services list with no second copy; banners show only inside their dates;
photos need alt text, are served as WEBP, and cannot be deleted while a page
uses them; website settings refuse unsafe addresses; all website collections
are in the backup.
"""
import base64
import io
import uuid
from datetime import timedelta

import httpx
import pytest
from PIL import Image

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run

TAG = "TEST_WEBSITE"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
WEBSITE_COLLECTIONS = ("website_pages", "website_page_versions", "website_banners", "website_config",
                       "website_photos")


def _wipe():
    for c in WEBSITE_COLLECTIONS:
        run(server.db[c].delete_many({}))
    run(server.db.services.delete_many({"name": {"$regex": f"^{TAG}"}}))


@pytest.fixture(scope="module", autouse=True)
def _module():
    _wipe()
    run(server.db.website_pages.create_index("key", unique=True))
    run(server.db.website_page_versions.create_index([("page_key", 1), ("version", -1)], unique=True))
    yield
    _wipe()
    run(server.db.users.delete_many({"tag": TAG}))


def _user(role="admin", **extra):
    u = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "email": f"{uuid.uuid4().hex[:8]}@example.com", "name": "Web QA",
         "role": role, "active": True, "password_hash": "x", "token_version": 0, "tag": TAG, **extra}
    run(server.db.users.insert_one(dict(u)))
    return u


def _auth(u):
    return {"Authorization": f"Bearer {server.create_access_token(u['id'], u['email'], u['role'], server._token_version(u))}"}


OWNER = None
DESK = None


def setup_module():
    global OWNER, DESK
    OWNER = _auth(_user("admin", staff_role="owner"))
    DESK = _auth(_user("employee", staff_role="front_desk"))


def _service(kind, price):
    sid = str(uuid.uuid4())
    run(server.db.services.insert_one({"id": sid, "slug": f"{TAG.lower()}_{kind}_{sid[:4]}",
                                       "name": f"{TAG} {kind}", "base_price": price, "service_type": kind,
                                       "active": True}))
    return sid


def _png_data_url(color=(180, 120, 60)):
    buf = io.BytesIO()
    Image.new("RGB", (40, 30), color).save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def _get(path, headers=None):
    return run(_http.get(f"/api{path}", headers=headers or {}))


def _send(method, path, body=None, headers=None):
    return run(_http.request(method, f"/api{path}", json=body, headers=headers or OWNER))


def _pin_prices(daycare=30.0, boarding=50.0):
    ids = {"daycare": _service("daycare", daycare), "boarding": _service("boarding", boarding)}
    r = _send("PUT", "/admin/website/config", {"price_services": ids})
    assert r.status_code == 200, r.text
    return ids


# ---------------------------------------------------------------------------- access

def test_admin_endpoints_need_the_website_permission():
    assert _get("/admin/website/overview").status_code == 401
    r = _get("/admin/website/overview", DESK)
    assert r.status_code == 403 and "website" in r.text
    assert _get("/admin/website/overview", OWNER).status_code == 200
    r = _send("PUT", "/admin/website/pages/home/draft", {"content": {}, "base_revision": 0}, DESK)
    assert r.status_code == 403


def test_public_pages_work_before_anyone_edits_them():
    r = _get("/public/website/pages/home")
    assert r.status_code == 200, r.text
    page = r.json()
    assert page["path"] == "/" and page["hero"]["heading"]
    assert "missing_facts" not in page                      # admin-only detail
    assert r.headers["cache-control"].startswith("public")
    site = _get("/public/website/site").json()
    assert [p["key"] for p in site["nav"]] == ["home", "daycare", "boarding", "training", "photography",
                                               "about", "contact"]
    assert site["site_noindex"] is True                     # off search engines until launch
    assert any(r["from"] == "/the-dogs-of-sit-happens" for r in site["redirects"])
    assert _get("/public/website/pages/nope").status_code == 404


# ---------------------------------------------------------------------------- facts

def test_prices_on_the_page_follow_the_services_list():
    ids = _pin_prices(30.0, 50.0)
    page = _get("/public/website/pages/boarding").json()
    assert "$50" in page["description"]
    run(server.db.services.update_one({"id": ids["boarding"]}, {"$set": {"base_price": 55.0}}))
    page = _get("/public/website/pages/boarding").json()
    assert "$55" in page["description"] and "$50" not in page["description"]
    rates = next(s for s in page["sections"] if s["type"] == "pricing")
    assert rates["pricing"]["headline_price"] == "$55"


# ---------------------------------------------------------------------------- drafts and publishing

def _page(key="about"):
    r = _get(f"/admin/website/pages/{key}", OWNER)
    assert r.status_code == 200, r.text
    return r.json()


def test_draft_is_private_until_published_and_versions_restore_into_the_draft():
    doc = _page("about")
    content = doc["draft"]
    original_heading = content["hero"]["heading"]
    content["hero"]["heading"] = "Meet the pack."
    r = _send("PUT", "/admin/website/pages/about/draft", {"content": content, "base_revision": doc["revision"]})
    assert r.status_code == 200, r.text
    rev = r.json()["revision"]
    assert r.json()["has_unpublished_changes"] is True

    assert _get("/public/website/pages/about").json()["hero"]["heading"] == original_heading
    assert _page("about")["preview"]["hero"]["heading"] == "Meet the pack."

    before = _get("/public/website/site").json()["content_version"]
    r = _send("POST", "/admin/website/pages/about/publish", {"base_revision": rev, "note": "first"})
    assert r.status_code == 200, r.text
    assert r.json()["published_version"] == 1
    assert _get("/public/website/pages/about").json()["hero"]["heading"] == "Meet the pack."
    assert _get("/public/website/site").json()["content_version"] > before

    content["hero"]["heading"] = "Second take."
    rev = _send("PUT", "/admin/website/pages/about/draft",
                {"content": content, "base_revision": r.json()["revision"]}).json()["revision"]
    rev = _send("POST", "/admin/website/pages/about/publish", {"base_revision": rev}).json()["revision"]
    versions = _get("/admin/website/pages/about/versions", OWNER).json()["versions"]
    assert [v["version"] for v in versions] == [2, 1] and "content" not in versions[0]

    r = _send("POST", "/admin/website/pages/about/versions/1/restore")
    assert r.status_code == 200, r.text
    assert _page("about")["draft"]["hero"]["heading"] == "Meet the pack."
    assert _get("/public/website/pages/about").json()["hero"]["heading"] == "Second take."   # not live yet


def test_two_editors_cannot_overwrite_each_other():
    doc = _page("contact")
    a = _send("PUT", "/admin/website/pages/contact/draft", {"content": doc["draft"], "base_revision": doc["revision"]})
    assert a.status_code == 200, a.text
    b = _send("PUT", "/admin/website/pages/contact/draft", {"content": doc["draft"], "base_revision": doc["revision"]})
    assert b.status_code == 409
    stale_publish = _send("POST", "/admin/website/pages/contact/publish", {"base_revision": doc["revision"]})
    assert stale_publish.status_code == 409


def test_invalid_content_is_refused_with_a_readable_reason():
    doc = _page("training")
    bad = doc["draft"]
    bad["hero"]["buttons"] = [{"label": "Click", "href": "javascript:alert(1)"}]
    r = _send("PUT", "/admin/website/pages/training/draft", {"content": bad, "base_revision": doc["revision"]})
    assert r.status_code == 422 and "https://" in r.json()["detail"]
    bad = _page("training")["draft"]
    bad["hero"]["lede"] = "{{price_of_tea}}"
    r = _send("PUT", "/admin/website/pages/training/draft", {"content": bad, "base_revision": doc["revision"]})
    assert r.status_code == 422 and "price_of_tea" in r.json()["detail"]


def test_preview_renders_unsaved_content():
    content = _page("home")["draft"]
    content["hero"]["heading"] = "Daycare from {{daycare_price}}"
    r = _send("POST", "/admin/website/pages/home/preview", {"content": content})
    assert r.status_code == 200, r.text
    assert r.json()["hero"]["heading"].startswith("Daycare from $")


# ---------------------------------------------------------------------------- banners

def test_banners_show_only_inside_their_dates_and_pages():
    today = server.business_today()
    live = _send("POST", "/admin/website/banners", {
        "message": "Holiday boarding fills fast: {{boarding_price}}/night.", "tone": "alert",
        "pages": ["boarding"], "starts_on": (today - timedelta(days=1)).isoformat(),
        "ends_on": (today + timedelta(days=3)).isoformat(),
        "link_label": "Ask about dates", "link_href": "action:meet_greet"})
    assert live.status_code == 200, live.text
    future = _send("POST", "/admin/website/banners", {"message": "Coming soon",
                                                      "starts_on": (today + timedelta(days=5)).isoformat()})
    assert future.status_code == 200
    bad = _send("POST", "/admin/website/banners", {"message": "x", "starts_on": today.isoformat(),
                                                   "ends_on": (today - timedelta(days=1)).isoformat()})
    assert bad.status_code == 422

    boarding = _get("/public/website/pages/boarding").json()["banners"]
    assert len(boarding) == 1 and "$" in boarding[0]["message"] and boarding[0]["link"]["action"] == "meet_greet"
    assert _get("/public/website/pages/daycare").json()["banners"] == []
    admin = _get("/admin/website/banners", OWNER).json()["banners"]
    assert {b["message"]: b["showing_now"] for b in admin}["Coming soon"] is False

    assert _send("DELETE", f"/admin/website/banners/{live.json()['id']}").status_code == 200
    assert _get("/public/website/pages/boarding").json()["banners"] == []


# ---------------------------------------------------------------------------- photos

def test_photos_need_alt_text_are_served_as_webp_and_are_protected_while_used():
    r = _send("POST", "/admin/website/photos", {"data": _png_data_url(), "filename": "dog.png", "alt": ""})
    assert r.status_code == 422
    r = _send("POST", "/admin/website/photos", {"data": _png_data_url(), "filename": "dog.png",
                                                "alt": "A brown dog playing in the yard"})
    assert r.status_code == 200, r.text
    photo = r.json()
    img = _get(f"/public/website/photos/{photo['id']}/card")
    assert img.status_code == 200 and img.headers["content-type"] == "image/webp"
    assert _get(f"/public/website/photos/{photo['id']}/huge").status_code == 404
    etag = img.headers["etag"]
    assert run(_http.get(f"/api/public/website/photos/{photo['id']}/card",
                         headers={"If-None-Match": etag})).status_code == 304

    doc = _page("home")
    content = doc["draft"]
    content["hero"]["image_id"] = photo["id"]
    r = _send("PUT", "/admin/website/pages/home/draft", {"content": content, "base_revision": doc["revision"]})
    assert r.status_code == 200, r.text
    assert _page("home")["preview"]["hero"]["image"]["alt"] == "A brown dog playing in the yard"

    r = _send("DELETE", f"/admin/website/photos/{photo['id']}")
    assert r.status_code == 400 and "home" in r.json()["detail"]

    content["hero"]["image_id"] = "does-not-exist"
    r = _send("PUT", "/admin/website/pages/home/draft",
              {"content": content, "base_revision": _page("home")["revision"]})
    assert r.status_code == 422

    r = _send("PATCH", f"/admin/website/photos/{photo['id']}", {"alt": ""})
    assert r.status_code == 422


# ---------------------------------------------------------------------------- settings

@pytest.mark.parametrize("body", [
    {"canonical_base_url": "http://www.example.com"},
    {"booking_base_url": "https://app.example.com/path"},
    {"redirects": [{"from": "/dog-daycare", "to": "/"}]},
    {"redirects": [{"from": "/old", "to": "javascript:alert(1)"}]},
    {"redirects": [{"from": "/a", "to": "/"}, {"from": "/a", "to": "/b"}]},
    {"google_site_verification": "<script>"},
    {"price_services": {"daycare": "no-such-service"}},
])
def test_unsafe_or_broken_settings_are_refused(body):
    assert _send("PUT", "/admin/website/config", body).status_code == 422


def test_settings_save_and_reach_the_public_site():
    r = _send("PUT", "/admin/website/config", {"site_noindex": False, "hours_note": "Weekends by appointment",
                                               "google_site_verification": "abc_123-XYZ"})
    assert r.status_code == 200, r.text
    site = _get("/public/website/site").json()
    assert site["site_noindex"] is False and site["verification"]["google"] == "abc_123-XYZ"
    assert site["facts"]["hours_note"] == "Weekends by appointment"


def test_website_collections_are_backed_up():
    for c in WEBSITE_COLLECTIONS:
        assert c in server.BACKUP_COLLECTIONS, c
