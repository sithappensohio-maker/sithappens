"""Photography Studio: the public Photography page (/photography).

Read without signing in, so what these pin is mostly what is NOT there:

  * only session types a client could be offered (never a private one, an
    inactive one, an add-on, or the Photo Specials' own service), each with
    how it is priced and paid and what the fee does not include;
  * only the owner's showcase photos that are switched on, served as real
    web-sized images; one switched off stops being served at once;
  * nothing from a customer's private gallery, ever;
  * a session type's cover picture: only someone with the photography
    settings permission may change it, only a real picture is accepted, a
    private type's cover stays with staff, and saving the service from
    another screen never loses it;
  * published Photo Specials with a day still ahead are listed for the page.
"""
import base64
import datetime as dt
import io
import uuid

import httpx
import jwt
import pytest
from fastapi import HTTPException
from PIL import Image

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import galleries, public_page, service_fields
from test_photo_specials import _special  # noqa: F401

TAG = "TEST_PHOTO_PUBLIC"
G = vars(server)
OWNER = {"id": "photo-owner", "name": "Pat Owner", "email": "owner@example.invalid", "role": "admin"}
TODAY = server.business_today()


def _picture(color=(200, 120, 40), size=(1400, 900)):
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, "JPEG", quality=80)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def _service(name="Studio Portrait", **over):
    photo = over.pop("photo", {"included_pets": 1, "max_pets": 2, "extra_pet_fee": 15})
    doc = {"id": str(uuid.uuid4()), "slug": f"pub-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {name}", "description": "A calm studio session.",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "capacity_per_slot": 1, "active": True,
           "tag": TAG, **over}
    if photo is not None:
        doc["photo"] = service_fields.clean(service_fields.PhotoServiceIn(**photo).model_dump(), "photography")
    run(server.db.services.insert_one(dict(doc)))
    return doc


def _showcase(title, **over):
    doc = {"id": str(uuid.uuid4()), "mime": "image/jpeg", "data": _picture(), "filename": "p.jpg", "size_bytes": 1,
           "title": title, "caption": None, "sort_order": 0, "featured": False, "active": True,
           "created_at": server.now_iso(), "tag": TAG, **over}
    run(server.db.photography_gallery.insert_one(dict(doc)))
    return doc


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    ids = [s["id"] for s in run(server.db.services.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.photo_service_covers.delete_many({"service_id": {"$in": ids}}))
    for coll in ("services", "photography_gallery", "bookings", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))
    public_page._web_cache.clear()


def _login(role, staff_role=None, **more):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": f"{TAG} {staff_role or role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
           "password_hash": "x", "active": True, "token_version": 0, **more}
    if staff_role:
        doc["staff_role"] = staff_role
    run(server.db.users.insert_one(dict(doc)))
    now = dt.datetime.now(dt.timezone.utc)
    return jwt.encode({"sub": uid, "email": doc["email"], "role": role, "ver": 0, "iat": now,
                       "exp": now + dt.timedelta(hours=2), "type": "access"}, server.JWT_SECRET, algorithm=server.JWT_ALG)


def _call(method, path, token=None, json_body=None, headers=None):
    async def _go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test") as http:
            h = {**({"Authorization": f"Bearer {token}"} if token else {}), **(headers or {})}
            return await http.request(method, f"/api{path}", headers=h, json=json_body)
    return run(_go())


def _types():
    return {t["name"]: t for t in run(public_page.page(G))["session_types"] if t["name"].startswith(TAG)}


# ------------------------------------------------------------ session types

def test_only_session_types_a_client_could_book_are_on_the_public_page():
    shown = _service("Shown")
    _service("Private", photo={"visibility": "private"})
    _service("Retired", active=False)
    _service("Extra", is_addon=True)
    _service("Special", photo_special_only=True)
    _service("Older", photo=None, base_price=85.0)
    _service("Daycare", service_type="daycare", photo=None)

    res = _call("GET", "/public/photography")          # no sign-in
    assert res.status_code == 200
    names = {t["name"].replace(f"{TAG} ", "") for t in res.json()["session_types"] if t["name"].startswith(TAG)}
    assert names == {"Shown", "Older"}

    card = _types()[shown["name"]]
    fee = card["session_fee"]
    assert (card["base_price"], card["duration_minutes"], card["kind_label"], card["cover_version"]) == (50.0, 30, "Studio portraits", None)
    assert (fee["base_price"], fee["extra_pet_fee"], fee["max_pets"], fee["pay_when"]) == (50.0, 15.0, 2, "online")
    assert "not included" in fee["notice"] and fee["payment"]["short"] == "Pay online to book"
    # An older session type has no fee of its own: priced and paid at check-out, as before.
    assert _types()[f"{TAG} Older"]["session_fee"] is None
    assert set(card) == {"id", "name", "description", "base_price", "duration_minutes", "kind_label", "session_fee", "cover_version", "cover_focus",
                         "category", "eligibility_note"}
    assert (card["category"], card["eligibility_note"]) == ("studio", "")
    studio = res.json()["studio"]
    assert studio["gallery_days"] >= 1 and "not included" in studio["fee_notice"]


# ------------------------------------------------------------ showcase photos

def test_showcase_photos_are_served_as_web_sized_images_and_only_while_switched_on():
    first, starred = _showcase("Plain", sort_order=1), _showcase("Starred", sort_order=9, featured=True)
    hidden = _showcase("Hidden", active=False)
    listed = [p for p in run(public_page.page(G))["photos"] if p["id"] in (first["id"], starred["id"], hidden["id"])]
    assert [p["title"] for p in listed] == ["Starred", "Plain"], "featured first; a switched-off photo is not listed"
    assert set(listed[0]) == {"id", "title", "caption"}, "no picture bytes in the page data"

    res = _call("GET", f"/public/photography/photos/{first['id']}")
    assert res.status_code == 200 and res.headers["content-type"] == "image/webp"
    assert "public" in res.headers["cache-control"] and res.headers["etag"]
    im = Image.open(io.BytesIO(res.content))
    assert max(im.size) == 900, "a web-sized copy, not the 1400px original"
    again = _call("GET", f"/public/photography/photos/{first['id']}", headers={"If-None-Match": res.headers["etag"]})
    assert again.status_code == 304 and again.content == b""

    assert _call("GET", f"/public/photography/photos/{hidden['id']}").status_code == 404
    assert _call("GET", f"/public/photography/photos/{uuid.uuid4()}").status_code == 404
    # Switched off after it was fetched once: gone at once, not when a cache runs out.
    run(server.db.photography_gallery.update_one({"id": first["id"]}, {"$set": {"active": False}}))
    assert _call("GET", f"/public/photography/photos/{first['id']}").status_code == 404


def test_a_customers_private_gallery_never_reaches_the_public_page():
    customer = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "name": "Private Person", "email": "p@example.invalid", "tag": TAG}
    run(server.db.clients.insert_one(dict(customer)))
    booking = {"id": str(uuid.uuid4()), "client_id": customer["id"], "client_name": customer["name"], "dog_id": "d", "dog_name": "Secretdog",
               "service_type": "photography", "date": TODAY.isoformat(), "time": "10:00", "status": "approved", "tag": TAG}
    run(server.db.bookings.insert_one(dict(booking)))
    link = "https://sithappens.pixieset.com/secretdog-private/"
    gal = run(galleries.attach(G, booking["id"], {"gallery_link": link, "gallery_pin": "9911", "cover_image": _picture((1, 2, 3), (60, 40))}, OWNER))
    run(galleries.publish(G, gal["id"], OWNER))
    try:
        text = _call("GET", "/public/photography").text
        for secret in ("pixieset", "Secretdog", "Private Person", "9911", gal["id"]):
            assert secret not in text, secret
        assert _call("GET", f"/public/photography/photos/{gal['id']}").status_code == 404
        assert _call("GET", "/portal/photography/galleries").status_code == 401
    finally:
        run(server.db.photo_galleries.delete_many({"id": gal["id"]}))
        run(server.db.photo_sessions.delete_many({"session_key": booking["id"]}))


# ------------------------------------------------------------ cover pictures

def test_a_session_types_cover_picture():
    svc = _service("Covered")
    owner, desk = _login("admin"), _login("employee", "front_desk")
    path = f"/admin/photography/services/{svc['id']}/cover"
    for token, code in ((desk, 403), (_login("client", client_id="nobody"), 403), (None, 401)):
        assert _call("POST", path, token, {"data": _picture()}).status_code == code
        assert _call("DELETE", path, token).status_code == code
    assert _call("GET", f"/public/photography/covers/{svc['id']}").status_code == 404, "none yet"

    not_a_picture = "data:image/jpeg;base64," + base64.b64encode(b"<script>alert(1)</script>" * 20).decode()
    assert _call("POST", path, owner, {"data": not_a_picture}).status_code == 400
    assert _call("POST", f"/admin/photography/services/{uuid.uuid4()}/cover", owner, {"data": _picture()}).status_code == 404

    first = _call("POST", path, owner, {"data": _picture()})
    assert first.status_code == 200 and first.json()["cover_version"]
    assert _types()[svc["name"]]["cover_version"] == first.json()["cover_version"]
    shown = _call("GET", f"/public/photography/covers/{svc['id']}")
    assert shown.status_code == 200 and shown.headers["content-type"] == "image/webp"
    assert max(Image.open(io.BytesIO(shown.content)).size) == 900

    second = _call("POST", path, owner, {"data": _picture((10, 90, 200))})
    assert second.json()["cover_version"] != first.json()["cover_version"], "a new address, so browsers fetch the new picture"
    assert run(server.db.photo_service_covers.count_documents({"service_id": svc["id"]})) == 1, "the old one is not kept"
    assert _call("GET", f"/public/photography/covers/{svc['id']}").content != shown.content

    # Saving the session type from any screen keeps its cover (and its other photography fields).
    body = server.ServiceIn(name=svc["name"], service_type="photography", base_price=55.0, duration_minutes=30)
    run(server.update_service(svc["id"], body, OWNER))
    kept = run(server.db.services.find_one({"id": svc["id"]}, {"_id": 0}))
    assert kept["base_price"] == 55.0 and kept["photo_cover_id"] and kept["photo"]["max_pets"] == 2

    # Made private: its cover is staff-only from then on.
    run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"photo.visibility": "private"}}))
    assert _call("GET", f"/public/photography/covers/{svc['id']}").status_code == 404
    assert _call("GET", path, owner).status_code == 200 and _call("GET", path).status_code == 401
    run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"photo.visibility": "public"}}))

    assert _call("DELETE", path, owner).json() == {"ok": True, "cover_version": None}
    assert _call("GET", f"/public/photography/covers/{svc['id']}").status_code == 404
    assert "photo_cover_id" not in run(server.db.services.find_one({"id": svc["id"]}, {"_id": 0}))

    # Deleting the session type takes its cover with it.
    _call("POST", path, owner, {"data": _picture()})
    run(server.delete_service(svc["id"], force=True, _=OWNER))
    assert run(server.db.photo_service_covers.count_documents({"service_id": svc["id"]})) == 0
    assert "photo_service_covers" in server.BACKUP_COLLECTIONS


def test_the_part_of_a_cover_the_cards_keep_in_view():
    svc = _service("Focused")
    owner, desk = _login("admin"), _login("employee", "front_desk")
    cover = f"/admin/photography/services/{svc['id']}/cover"
    focus = f"{cover}/focus"

    def stored():
        return run(server.db.services.find_one({"id": svc["id"]}, {"_id": 0})).get("photo_cover_focus")

    # The same people who may change the picture, and nobody else.
    for token, code in ((desk, 403), (_login("client", client_id="nobody"), 403), (None, 401)):
        assert _call("PUT", focus, token, {"x": 20, "y": 30}).status_code == code
    # No picture yet: there is nothing to choose a spot on.
    assert _call("PUT", focus, owner, {"x": 20, "y": 30}).status_code == 409 and stored() is None
    assert _call("PUT", f"/admin/photography/services/{uuid.uuid4()}/cover/focus", owner, {"x": 20, "y": 30}).status_code == 404

    _call("POST", cover, owner, {"data": _picture()})
    assert _types()[svc["name"]]["cover_focus"] is None, "the middle until a spot is chosen"
    for bad in ({"x": 101, "y": 10}, {"x": -1, "y": 10}, {"x": 10}, {"x": "left", "y": 10}):
        assert _call("PUT", focus, owner, bad).status_code == 422
    assert stored() is None

    done = _call("PUT", focus, owner, {"x": 20.4, "y": 80})
    assert done.status_code == 200 and done.json()["cover_focus"] == {"x": 20, "y": 80}
    assert stored() == {"x": 20, "y": 80}
    # Both card views are told: the public page, and the services list the client portal reads.
    assert _types()[svc["name"]]["cover_focus"] == {"x": 20, "y": 80}
    listed = {s["id"]: s for s in _call("GET", "/services", owner).json()}
    assert listed[svc["id"]]["photo_cover_focus"] == {"x": 20, "y": 80}

    # Saving the session type from any screen keeps the spot, like the picture itself.
    body = server.ServiceIn(name=svc["name"], service_type="photography", base_price=55.0, duration_minutes=30)
    run(server.update_service(svc["id"], body, OWNER))
    assert stored() == {"x": 20, "y": 80}

    # The middle is "no spot": nothing is kept for it.
    assert _call("PUT", focus, owner, {"x": 50, "y": 50}).json()["cover_focus"] is None and stored() is None

    # A spot belongs to its picture: a new picture starts from the middle again...
    _call("PUT", focus, owner, {"x": 10, "y": 10})
    assert _call("POST", cover, owner, {"data": _picture((1, 2, 3))}).json()["cover_focus"] is None and stored() is None
    # ...unless one is sent with it.
    sent = _call("POST", cover, owner, {"data": _picture((4, 5, 6)), "focus_x": 70, "focus_y": 25})
    assert sent.json()["cover_focus"] == {"x": 70, "y": 25} and stored() == {"x": 70, "y": 25}
    assert _call("POST", cover, owner, {"data": _picture(), "focus_x": 170, "focus_y": 25}).status_code == 422

    # Removing the picture removes its spot, and a stray spot with no picture is never reported.
    _call("DELETE", cover, owner)
    assert stored() is None
    run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"photo_cover_focus": {"x": 5, "y": 5}}}))
    assert _types()[svc["name"]]["cover_focus"] is None


# ------------------------------------------------------------ Photo Specials

def test_published_photo_specials_with_a_day_ahead_are_listed_for_the_page():
    live = _special(name=f"{TAG} Santa Paws {uuid.uuid4().hex[:5]}")
    draft = _special(name=f"{TAG} Draft {uuid.uuid4().hex[:5]}", published=False)
    over = _special(name=f"{TAG} Over {uuid.uuid4().hex[:5]}")
    past = [(TODAY - dt.timedelta(days=9)).isoformat(), (TODAY - dt.timedelta(days=8)).isoformat()]
    run(server.db.photo_specials.update_one({"id": over["id"]}, {"$set": {"dates": past}}))
    try:
        res = _call("GET", "/public/photo-specials")
        assert res.status_code == 200
        mine = {s["name"]: s for s in res.json()["specials"] if s["name"].startswith(TAG)}
        assert set(mine) == {live["name"]}
        card = mine[live["name"]]
        assert card["slug"] == live["slug"] and card["days"] == 2 and card["first_date"] < card["last_date"]
        assert card["booking_open"] is True and card["has_hero_image"] is False
        assert set(card) == {"slug", "name", "headline", "location_name", "first_date", "last_date", "days", "booking_open",
                             "has_hero_image", "hero_version"}, "a short card, nothing internal"
        dates = [s["first_date"] for s in res.json()["specials"]]
        assert dates == sorted(dates), "soonest first"
    finally:
        for sp in (live, draft, over):
            run(server.db.photo_specials.delete_many({"id": sp["id"]}))
