"""Making a session's gallery in ShootProof (domains/photography/shootproof_galleries.py).

ShootProof itself is faked. What these pin:

  * one press finds the customer in ShootProof by email (or adds them, name
    and email only), makes a private gallery with no password that is
    SWITCHED OFF, attaches the customer, and saves it here as an ordinary
    draft gallery with the link ShootProof gave;
  * a second press gets the first press's gallery, not a second one;
  * the gallery is for sale with the price sheet the owner chose, and for
    viewing only when none is chosen;
  * delivering it here switches it on there first. If ShootProof can't, or
    the gallery has no photos yet, it is NOT delivered and nobody is emailed;
  * nothing is made when it can't be finished: no email address, a session
    that can't have a gallery, not connected. A gallery ShootProof made that
    could not be finished is removed again, and a guessed link is never saved;
  * a pasted gallery behaves exactly as before, connected or not.
"""
import asyncio
import base64
import datetime as dt
import io
import uuid

import httpx
import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import galleries, report, shootproof, shootproof_galleries
from test_photography_gallery_emails import _mail
from test_photography_shootproof import APP_ID, _FakeShootProof, _Reply

TAG = "TEST_PHOTO_SP_GALLERY"
G = vars(server)
OWNER = {"id": "sp-gallery-owner", "name": "Pat Owner", "email": "owner@example.invalid", "role": "admin"}
TODAY = server.business_today()
BRAND = "500"
# The studio's gallery defaults in ShootProof, as its API gives them: what every gallery needs (the first four),
# other choices of the studio's, and things this app must NOT take from them (see COPIED_SETTINGS).
PRESET = {"brandThemeId": 4411, "viewType": "vmason", "landingLayoutType": "full-bottom", "languageCode": "en-US",
          "pickupOptions": ["dropship"], "allowCropping": False, "requireEmail": True, "checkoutText": "Thank you!", "headline": None,
          "eventStatus": "active", "eventAccessLevel": "public-no-password", "priceSheetId": 99, "enableStore": True,
          "emailAutomationGroupId": 8, "brandTheme": {"id": 4411, "name": "Dark"}}
NEEDED = ("brandThemeId", "viewType", "landingLayoutType", "languageCode", "eventDate")


class _Studio(_FakeShootProof):
    """The fake, with the parts of a studio a gallery needs: contacts, galleries ("events") and price sheets."""

    def __init__(self):
        super().__init__()
        self.brands = [{"id": 500, "name": "Sit Happens Photography", "isDefault": True}]
        self.contacts, self.events = {}, {}
        self.sheets = [{"id": 71, "name": "Studio Portraits"}, {"id": 72, "name": "Holiday Minis"}]
        self.next_id = 9000
        self.link_in_post, self.link_at_all, self.photos = True, True, 12
        self.calls = []   # (method, path, body) of everything a gallery press does
        self.echo_contact = False   # whether a gallery's answer shows its contactId
        self.presets = [{"id": 31, "name": "Minis", "isDefault": False, **PRESET, "viewType": "hmason"},
                        {"id": 30, "name": "Studio", "isDefault": True, **PRESET}]
        self.short_lists = False    # whether a list gives only each row's id and name
        self.cover = None           # the cover photo chosen in ShootProof for every gallery (a picture's name), or None
        self.cover_status = "active"
        self.first_photo = "first-photo"   # the gallery's first photo (None = ShootProof lists none)
        self.fetched = []           # picture addresses asked of ShootProof's picture servers
        self.rules = {}             # gallery id -> its free-download rules
        self.starting_rules = []    # the rules ShootProof gives a brand-new gallery by itself
        self.attach_reply = _Reply(409, {"status": 409, "title": "Conflict", "detail": "Event already has a contact."})

    def _event_view(self, ev, *, full):
        out = {k: v for k, v in ev.items() if k != "contactId" or self.echo_contact}
        links = {"self": {"href": f"https://api.shootproof.com/studio/brand/{BRAND}/event/{ev['id']}"}}
        if self.link_at_all and (full or self.link_in_post):
            links["client"] = {"href": f"https://sithappens.shootproof.com/gallery/{ev['id']}/"}
            links["client-admin"] = {"href": f"https://studio.shootproof.com/v2/{BRAND}/gallery/{ev['id']}"}
        cover = ({"type": "cover-photo", "coverPhotoStatus": self.cover_status, "focalPointPercentages": {"x": 50, "y": 50},
                  "displayUrl": {"thumb": f"https://img.shootproof.example/{self.cover}/thumb.jpg", "large": f"https://img.shootproof.example/{self.cover}/large.jpg"}}
                 if self.cover and full else None)
        return {**out, "links": links, "photosCount": self.photos if full else 0, "coverPhoto": cover}

    async def fetch_image(self, url):
        """ShootProof's picture servers: a real (tiny, sideways-tall) picture for any address."""
        from PIL import Image
        self.fetched.append(url)
        if "broken" in url:
            return b"this is not a picture"
        out = io.BytesIO()
        Image.new("RGB", (2400, 1600), (200, 120, 40)).save(out, "JPEG")
        return out.getvalue()

    async def send(self, method, url, token, *, params=None, body=None):
        path = url.replace(shootproof.API_URL, "")
        if not path.startswith(f"/brand/{BRAND}/") and path != "/price-sheet":
            return await super().send(method, url, token, params=params, body=body)
        self.calls.append((method, path, body))
        if self.offline:
            raise __import__("httpx").ConnectError("offline")
        if token not in self.access_tokens:
            return _Reply(401, {"status": 401, "title": "Unauthorized"})
        if (method, path) in self.fail_api:
            return self.fail_api[(method, path)]
        tail = path.replace(f"/brand/{BRAND}", "")
        if path == "/price-sheet":
            return _Reply(200, {"items": self.sheets})
        if tail == "/event-defaults" and method == "GET":
            rows = [x for x in self.presets if x["isDefault"]] if (params or {}).get("filterDefault") else self.presets
            return _Reply(200, {"items": [{"id": x["id"], "name": x["name"], "isDefault": x["isDefault"]} for x in rows] if self.short_lists else rows})
        if tail.startswith("/event-defaults/") and method == "GET":
            return _Reply(200, next(x for x in self.presets if str(x["id"]) == tail.split("/")[2]))
        if tail == "/event" and method == "GET":   # the newest gallery
            newest = [self.events[k] for k in sorted(self.events, reverse=True)][:1]
            return _Reply(200, {"items": [{"id": e["id"], "name": e["name"]} if self.short_lists else self._event_view(e, full=True) for e in newest]})
        if tail == "/contact" and method == "GET":
            return _Reply(200, {"items": [c for c in self.contacts.values() if c["email"].lower() == (params or {}).get("searchEmail", "").lower()]})
        if tail == "/contact" and method == "POST":
            self.next_id += 1
            self.contacts[self.next_id] = {**body, "id": self.next_id}
            return _Reply(201, self.contacts[self.next_id])
        if tail == "/event" and method == "POST":
            missing = [k for k in NEEDED if body.get(k) in (None, "")]
            if missing:   # word for word what the real ShootProof answered the first real try
                return _Reply(400, {"type": "https://developer.shootproof.com/errors#error-bad-request", "title": "Bad Request", "status": 400,
                                    "detail": "There was a problem with your request. Please see `info` for more information.",
                                    "info": {"errors": {k: {"isEmpty": "Value is required and can't be empty"} for k in missing}}})
            self.next_id += 1
            self.events[self.next_id] = {**body, "id": self.next_id}
            self.rules[self.next_id] = [dict(r) for r in self.starting_rules]
            return _Reply(201, self._event_view(self.events[self.next_id], full=False))
        if tail.startswith("/event/"):
            parts = tail.split("/")
            ev = self.events.get(int(parts[2]))
            if not ev:
                return _Reply(404, {"status": 404, "title": "Not Found", "detail": "No such event."})
            if len(parts) == 3 and method == "GET":
                return _Reply(200, self._event_view(ev, full=True))
            if len(parts) == 3 and method == "PATCH":
                ev.update(body)
                return _Reply(200, self._event_view(ev, full=True))
            if len(parts) == 3 and method == "DELETE":
                del self.events[int(parts[2])]
                return _Reply(204)
            if len(parts) == 4 and parts[3] == "digital-rule" and method == "GET":
                return _Reply(200, {"items": self.rules.get(int(parts[2]), [])})
            if len(parts) == 4 and parts[3] == "digital-rule" and method == "POST":
                if not body.get("name") or "resolution" not in body or "downloadAll" not in body:
                    return _Reply(400, {"status": 400, "title": "Bad Request", "detail": "There was a problem with your request.",
                                        "info": {"errors": {"name": {"isEmpty": "Value is required and can't be empty"}}}})
                self.next_id += 1
                self.rules.setdefault(int(parts[2]), []).append({**body, "id": self.next_id})
                return _Reply(201, {**body, "id": self.next_id})
            if len(parts) == 4 and parts[3] == "photo" and method == "GET":
                listed = [] if not self.first_photo or not self.photos else [
                    {"id": 1, "name": "IMG_0001.jpg", "displayUrl": {"medium": f"https://img.shootproof.example/{self.first_photo}/medium.jpg", "original": None}}]
                return _Reply(200, {"items": listed})
            if len(parts) == 5 and parts[3] == "contact" and method == "PUT":
                return self.attach_reply
        return _Reply(404, {"status": 404, "title": "Not Found", "detail": "Nothing here."})


@pytest.fixture
def sp(monkeypatch):
    fake = _Studio()
    monkeypatch.setattr(shootproof, "_post_form", fake.post_form)
    monkeypatch.setattr(shootproof, "_send", fake.send)
    monkeypatch.setattr(shootproof_galleries, "_fetch_image", fake.fetch_image)
    monkeypatch.setenv("SHOOTPROOF_CLIENT_ID", APP_ID)
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    run(server.db[shootproof.COLLECTION].delete_many({}))
    # Connected, as the owner's Connect leaves it.
    owner = {"id": str(uuid.uuid4()), "role": "admin", "name": f"{TAG} admin", "email": f"{uuid.uuid4().hex[:8]}@example.test",
             "password_hash": "x", "active": True, "token_version": 0}
    run(server.db.users.insert_one(dict(owner)))
    state = run(server.admin_photo_shootproof_connect(owner))["url"].split("state=")[1]
    run(server.photo_shootproof_callback(code="good-code", state=state, error=""))
    fake.owner = owner
    fake.calls.clear()
    yield fake
    run(server.db[shootproof.COLLECTION].delete_many({}))
    ids = [x["id"] for x in run(server.db.photo_galleries.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.notification_log.delete_many({"gallery_id": {"$in": ids}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.gallery_id": {"$in": ids}}))
    keys = [b["id"] for b in run(server.db.bookings.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    people = [c["id"] for c in run(server.db.clients.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    alone = [x["id"] for x in run(server.db.photo_galleries.find({"client_id": {"$in": people}}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.notification_log.delete_many({"gallery_id": {"$in": alone}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.gallery_id": {"$in": alone}}))
    run(server.db.dogs.delete_many({"tag": TAG}))
    run(server.db.photo_specials.delete_many({"tag": TAG}))
    run(server.db.photo_special_orders.delete_many({"tag": TAG}))
    run(server.db.photo_galleries.delete_many({"$or": [{"tag": TAG}, {"session_key": {"$in": keys}}, {"client_id": {"$in": people}}]}))
    run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))
    for coll in ("services", "bookings", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))
    shootproof_galleries._making.clear()


def _customer(name="Sarah Jones", email=True):
    doc = {"id": str(uuid.uuid4()), "name": name, "tag": TAG, "email": f"{uuid.uuid4().hex[:10]}@example.test" if email else ""}
    run(server.db.clients.insert_one(dict(doc)))
    return doc


def _session(customer, dog="Bella", **over):
    svc = {"id": str(uuid.uuid4()), "slug": f"studio-{uuid.uuid4().hex[:6]}", "name": "The Sit Pretty Session",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "active": True, "tag": TAG}
    run(server.db.services.insert_one(dict(svc)))
    doc = {"id": str(uuid.uuid4()), "client_id": customer["id"], "client_name": customer["name"],
           "dog_id": str(uuid.uuid4()), "dog_name": dog, "service_type": "photography", "service_id": svc["id"],
           "date": TODAY.isoformat(), "time": "10:00", "duration_minutes": 30, "status": "completed", "tag": TAG, **over}
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _make(booking, **body):
    return run(server.admin_photo_gallery_make(booking["id"], server.PhotoShootProofGalleryIn(**body), OWNER))


def _refused(code, call):
    with pytest.raises(HTTPException) as err:
        call()
    assert err.value.status_code == code, err.value.detail
    return str(err.value.detail)


def _row(gallery_id):
    return run(server.db.photo_galleries.find_one({"id": gallery_id}, {"_id": 0}))


# ───────────────────────────── making one

def test_one_press_makes_a_private_gallery_switched_off_for_the_customer_and_saves_it_here_as_a_draft(sp):
    sarah = _customer()
    booking = _session(sarah)
    run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id="71"), sp.owner))
    sp.calls.clear()

    made = _make(booking)

    # In ShootProof: the customer was looked up by email and, not being there, added with name and email only.
    def call(method, tail):
        return next(c for c in sp.calls if (c[0], c[1]) == (method, f"/brand/{BRAND}{tail}"))
    looked, added, created = call("GET", "/contact"), call("POST", "/contact"), call("POST", "/event")
    assert (looked[0], looked[1]) == ("GET", f"/brand/{BRAND}/contact")
    assert added[2] == {"type": "contact", "email": sarah["email"], "name": "Sarah Jones", "firstName": "Sarah", "lastName": "Jones",
                        "thirdPartyId": sarah["id"]}
    contact_id = next(iter(sp.contacts))
    # ...and the gallery: private with no password, switched off, hers, for sale with the chosen price sheet.
    assert (created[0], created[1]) == ("POST", f"/brand/{BRAND}/event")
    sent = created[2]
    assert sent["name"].startswith("Bella - Sarah Jones - ") and len(sent["name"]) <= 100
    assert (sent["type"], sent["eventAccessLevel"], sent["eventStatus"], sent["contactId"], sent["priceSheetId"]) == \
        ("event", "private-no-password", "inactive", contact_id, 71), "ids go back to ShootProof as numbers"
    assert sent["eventDate"].startswith(f"{TODAY.isoformat()}T10:00:00") and "expirationDate" not in sent
    assert "eventPassword" not in sent
    event_id = next(iter(sp.events))

    # Here: an ordinary draft gallery with ShootProof's own link, not yet shown to the customer.
    assert (made["status"], made["provider"], made["provider_label"], made["title"]) == ("draft", "shootproof", "ShootProof", "Bella's photos")
    assert made["url"] == f"https://sithappens.shootproof.com/gallery/{event_id}/"
    assert made["shootproof"] == {"status": "inactive", "price_sheet_name": "Studio Portraits", "for_sale": True,
                                  "admin_url": f"https://studio.shootproof.com/v2/{BRAND}/gallery/{event_id}"}
    assert made["made"] == {"again": False, "for_sale": True, "price_sheet": "Studio Portraits"}
    row = _row(made["id"])
    assert row["shootproof"]["event_id"] == str(event_id) and row["shootproof"]["contact_id"] == str(contact_id)
    assert run(server.portal_photo_galleries({"role": "client", "client_id": sarah["id"]}))["galleries"] == [], "a draft is not shown"
    # The session's history says it was made, and its status did NOT jump to "gallery uploaded": the photos aren't in it yet.
    page = run(server.admin_photo_session(booking["id"], OWNER))
    assert "gallery_attached" in [e["kind"] for e in page["timeline"]] and page["status"] != "gallery_uploaded"
    assert page["shootproof"] == {"ready": True, "for_sale": True, "price_sheet_name": "Studio Portraits"}
    assert [g["id"] for g in page["galleries"]] == [made["id"]]

    # ShootProof's answer here doesn't show the customer on the gallery, so the app attaches them too; whatever
    # ShootProof says to that (here: "already has a contact"), the gallery that was made is kept.
    assert [c[0] for c in sp.calls if c[1].endswith(f"/event/{event_id}/contact/{contact_id}")] == ["PUT"]

    # A second press (an impatient double click) gets the same gallery: nothing more is made in ShootProof.
    again = _make(booking)
    assert again["id"] == made["id"] and again["made"]["again"] is True
    assert len(sp.events) == 1 and len(sp.contacts) == 1

    # A customer already in ShootProof is found, not added twice (another session of hers, later).
    run(server.db.photo_galleries.update_one({"id": made["id"]}, {"$set": {"created_at": "2020-01-01T00:00:00+00:00"}}))
    second = _make(_session(sarah, dog="Arlo"), expires_on=(TODAY + dt.timedelta(days=30)).isoformat())
    assert len(sp.contacts) == 1 and len(sp.events) == 2 and second["id"] != made["id"]
    newest = sp.events[max(sp.events)]
    assert newest["expirationDate"].startswith((TODAY + dt.timedelta(days=30)).isoformat() + "T23:59:59")
    assert newest["name"].startswith("Arlo - Sarah Jones - ")


def test_with_no_price_sheet_chosen_the_gallery_is_for_viewing_only_and_the_owner_chooses_from_their_own_sheets(sp):
    booking = _session(_customer())
    made = _make(booking)
    assert sp.events[max(sp.events)]["priceSheetId"] is None
    assert made["made"]["for_sale"] is False and made["shootproof"]["for_sale"] is False

    listed = run(server.admin_photo_shootproof_price_sheets(sp.owner))["price_sheets"]
    assert listed == [{"id": "71", "name": "Studio Portraits"}, {"id": "72", "name": "Holiday Minis"}]
    assert "isn't in your ShootProof account" in _refused(400, lambda: run(server.admin_photo_shootproof_price_sheet(
        server.PhotoShootProofPriceSheetIn(price_sheet_id="999"), sp.owner)))
    chosen = run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id="72"), sp.owner))
    assert chosen["price_sheet"] == {"id": "72", "name": "Holiday Minis"} and chosen["ready"] is True
    assert run(server.admin_photo_shootproof(sp.owner))["price_sheet"] == {"id": "72", "name": "Holiday Minis"}
    cleared = run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id=""), sp.owner))
    assert cleared["price_sheet"] is None
    # Choosing prices is the owner's, like the connection itself.
    staff = {"id": "sp-staff", "role": "employee", "staff_role": "manager", "name": "Sam"}
    assert "Only the owner's login" in _refused(403, lambda: run(server.admin_photo_shootproof_price_sheets(staff)))


# ───────────────────────────── delivering it

def test_delivering_switches_the_gallery_on_first_and_an_empty_or_unreachable_one_is_not_delivered(sp):
    sarah = _customer()
    booking = _session(sarah)
    made = _make(booking)
    event_id = int(_row(made["id"])["shootproof"]["event_id"])
    assert sp.events[event_id]["eventStatus"] == "inactive"

    # No photos in it yet: not delivered, nothing switched on, the customer sees nothing.
    sp.photos = 0
    assert "no photos in ShootProof yet" in _refused(409, lambda: run(server.admin_photo_gallery_publish(made["id"], OWNER)))
    assert sp.events[event_id]["eventStatus"] == "inactive" and _row(made["id"])["status"] == "draft"

    # ShootProof unreachable: not delivered either, and it says why.
    sp.photos = 12
    sp.offline = True
    assert "couldn't be switched on in ShootProof, so it was not delivered" in _refused(424, lambda: run(server.admin_photo_gallery_publish(made["id"], OWNER)))
    assert _row(made["id"])["status"] == "draft"
    sp.offline = False

    # Renamed in ShootProof meanwhile: switching it on keeps the new name and date.
    sp.events[event_id]["name"] = "Bella's studio portraits"
    sp.calls.clear()
    shown = run(server.admin_photo_gallery_publish(made["id"], OWNER))
    patch = next(c for c in sp.calls if c[0] == "PATCH")
    assert patch[2] == {"type": "event", "name": "Bella's studio portraits", "eventDate": sp.events[event_id]["eventDate"], "eventStatus": "active"}
    assert sp.events[event_id]["eventStatus"] == "active"
    assert (shown["status"], shown["shootproof"]["status"]) == ("published", "active")
    mine = run(server.portal_photo_galleries({"role": "client", "client_id": sarah["id"]}))["galleries"]
    assert [(m["url"], m["provider_label"]) for m in mine] == [(made["url"], "ShootProof")]

    # Unpublishing takes it out of the portal and leaves ShootProof alone; publishing again sends nothing it doesn't need to.
    run(server.admin_photo_gallery_unpublish(made["id"], OWNER))
    assert sp.events[event_id]["eventStatus"] == "active"
    sp.calls.clear()
    run(server.admin_photo_gallery_publish(made["id"], OWNER))
    assert {c[0] for c in sp.calls} == {"GET"}, "already on: read (and its cover looked up), nothing changed in ShootProof"

    # Archived in ShootProof: a customer could not open it, so it is not delivered.
    run(server.admin_photo_gallery_unpublish(made["id"], OWNER))
    sp.events[event_id]["eventStatus"] = "archived"
    assert "archived in ShootProof" in _refused(409, lambda: run(server.admin_photo_gallery_publish(made["id"], OWNER)))


def test_a_pasted_gallery_is_untouched_by_all_of_this(sp):
    booking = _session(_customer())
    pasted = run(galleries.attach(G, booking["id"], {"gallery_link": "https://sithappens.pixieset.com/bella/"}, OWNER))
    run(server.db.photo_galleries.update_one({"id": pasted["id"]}, {"$set": {"tag": TAG}}))
    assert (pasted["provider"], pasted["shootproof"]) == ("pixieset", None)
    sp.calls.clear()
    assert run(server.admin_photo_gallery_publish(pasted["id"], OWNER))["status"] == "published"
    assert sp.calls == [], "ShootProof is not asked about a gallery it did not make"
    # A pasted link still has to be on one of the owner's gallery sites; ShootProof's own answer does not.
    assert "not on one of your gallery sites" in _refused(400, lambda: run(galleries.attach(
        G, booking["id"], {"gallery_link": "https://gallery.elsewhere.example/x/"}, OWNER)))


# ───────────────────────────── nothing half made

def test_nothing_is_made_when_it_cant_be_finished(sp):
    # No email address: ShootProof would not know whose gallery it is.
    nobody = _session(_customer("No Email", email=False))
    assert "no email address on file" in _refused(400, lambda: _make(nobody))
    # A session that can't have a gallery (cancelled) is refused before ShootProof is asked for anything.
    gone = _session(_customer("Gone Away"), status="cancelled")
    assert "cancelled or missed" in _refused(409, lambda: _make(gone))
    # A customer who is not part of the session.
    assert "part of this session" in _refused(400, lambda: _make(_session(_customer()), client_id="someone-else"))
    assert sp.events == {} and sp.contacts == {} and sp.calls == []

    # ShootProof makes the gallery but gives no link for customers: it is removed again, and nothing is saved here.
    sp.link_at_all = False
    booking = _session(_customer("Link Less"))
    assert "didn't say where customers open it" in _refused(424, lambda: _make(booking))
    assert sp.events == {} and run(server.db.photo_galleries.count_documents({"session_key": booking["id"]})) == 0
    assert [c[0] for c in sp.calls if "/event" in c[1] and "event-defaults" not in c[1]] == ["POST", "GET", "DELETE"]
    sp.link_at_all = True

    # A brief answer to the create (no link in it) is followed by reading the gallery, and then it works.
    sp.link_in_post = False
    assert _make(booking)["url"].startswith("https://sithappens.shootproof.com/gallery/")
    sp.link_in_post = True

    # ShootProof refuses to make it: said in its own words, nothing saved.
    sp.fail_api[("POST", f"/brand/{BRAND}/event")] = _Reply(400, {"status": 400, "title": "Bad Request", "detail": "There was a problem with your request.",
                                                                    "info": {"eventDate": "must be a date-time"}})
    other = _session(_customer("Refused Twice"))
    said = _refused(424, lambda: _make(other))
    assert said.startswith("The gallery wasn't made.") and "error 400" in said and "problem with your request" in said
    assert 'Details: {"eventDate": "must be a date-time"}' in said, "which part ShootProof refused is said, not swallowed"
    assert run(server.db.photo_galleries.count_documents({"session_key": other["id"]})) == 0
    sp.fail_api.clear()

    # Not connected, or no studio chosen: said plainly, with the other way to add a gallery.
    run(server.db[shootproof.COLLECTION].update_one({"id": shootproof.ROW_ID}, {"$set": {"brand_id": None}}))
    assert "Choose which ShootProof studio" in _refused(409, lambda: _make(other))
    assert run(server.admin_photo_session(other["id"], OWNER))["shootproof"]["ready"] is False
    run(server.admin_photo_shootproof_disconnect(sp.owner))
    assert "ShootProof isn't connected" in _refused(409, lambda: _make(other))


def test_two_presses_at_the_very_same_moment_make_one_gallery(sp):
    booking = _session(_customer())

    async def both():
        body = server.PhotoShootProofGalleryIn().model_dump()
        return await asyncio.gather(shootproof_galleries.create_for_session(G, booking["id"], body, OWNER),
                                    shootproof_galleries.create_for_session(G, booking["id"], body, OWNER))
    first, second = run(both())
    assert first["id"] == second["id"] and len(sp.events) == 1 and len(sp.contacts) == 1
    assert sorted([first["made"]["again"], second["made"]["again"]]) == [False, True]


def test_a_failed_attach_never_unmakes_the_gallery_and_an_answer_that_shows_the_customer_needs_no_attach(sp):
    # ShootProof refuses the separate "attach" outright: the gallery was made naming the customer, so it is kept.
    sp.attach_reply = _Reply(400, {"status": 400, "title": "Bad Request", "detail": "Not like that."})
    first = _make(_session(_customer("Kept Anyway")))
    assert first["status"] == "draft" and len(sp.events) == 1
    # When the answer shows the customer on the gallery, nothing more is asked.
    sp.echo_contact = True
    sp.calls.clear()
    _make(_session(_customer("Shown Already"), dog="Arlo"))
    assert not [c for c in sp.calls if c[0] == "PUT"] and len(sp.events) == 2


# ───────────────────────────── a gallery for a customer with no session here (photos from before the app)

def _make_alone(customer, **body):
    return run(server.admin_photo_client_gallery_make(server.PhotoClientShootProofGalleryIn(client_id=customer["id"], **body), OWNER))


def test_a_gallery_for_a_customer_with_no_session_is_made_in_shootproof_and_delivered_like_any_other(sp):
    sarah = _customer()
    made = _make_alone(sarah, pet_names="  Bella  and Arlo ", taken_on="2025-06-14", request_id="press-1")

    # In ShootProof: named from what was typed, dated the day the photos were taken, switched off, hers.
    sent = next(c[2] for c in sp.calls if (c[0], c[1]) == ("POST", f"/brand/{BRAND}/event"))
    assert sent["name"] == "Bella and Arlo - Sarah Jones - Sat, Jun 14, 2025"
    assert sent["eventDate"].startswith("2025-06-14T12:00:00") and (sent["eventStatus"], sent["eventAccessLevel"]) == ("inactive", "private-no-password")
    assert sent["contactId"] == next(iter(sp.contacts))
    event_id = max(sp.events)

    # Here: a draft tied to the customer and to no session.
    assert (made["status"], made["standalone"], made["booking_id"], made["session_key"]) == ("draft", True, "", "")
    assert (made["title"], made["pet_names"], made["taken_on"], made["client_name"]) == ("Bella and Arlo's photos", "Bella and Arlo", "2025-06-14", "Sarah Jones")
    assert made["url"] == f"https://sithappens.shootproof.com/gallery/{event_id}/" and made["shootproof"]["status"] == "inactive"
    assert made["made"]["again"] is False

    # The same press arriving twice is one gallery; a second, separate press is a second gallery (both can be meant).
    assert _make_alone(sarah, pet_names="Bella and Arlo", taken_on="2025-06-14", request_id="press-1")["id"] == made["id"]
    assert len(sp.events) == 1
    other = _make_alone(sarah, pet_names="Bella", request_id="press-2")
    assert other["id"] != made["id"] and len(sp.events) == 2 and len(sp.contacts) == 1
    # No date given: ShootProof refuses a gallery without one, so it is dated today; its name says no date.
    assert sp.events[max(sp.events)]["eventDate"].startswith(TODAY.isoformat()) and sp.events[max(sp.events)]["name"] == "Bella - Sarah Jones"
    assert other["taken_on"] is None, "nothing is made up about when the photos were taken"

    # The studio's list shows them, newest first, with whose they are.
    listed = run(server.admin_photo_client_galleries(OWNER))
    mine = [x for x in listed["galleries"] if x["client_id"] == sarah["id"]]
    assert [x["id"] for x in mine] == [other["id"], made["id"]] and {x["client_name"] for x in mine} == {"Sarah Jones"}
    assert listed["shootproof"]["ready"] is True

    # Delivered like any other: switched on there first, the email says what was typed, and it reaches her portal.
    assert run(server.portal_photo_galleries({"role": "client", "client_id": sarah["id"]}))["galleries"] == []
    with _mail() as mail:
        out = run(server.admin_photo_gallery_deliver(made["id"], OWNER))
        assert (out["status"], out["shootproof"]["status"], out["notification"]["state"]) == ("published", "active", "sent")
        assert sp.events[event_id]["eventStatus"] == "active"
        assert len(mail) == 1 and mail[0]["to"] == [sarah["email"]] and "Bella and Arlo" in mail[0]["subject"]
        # She has no portal login (most studio customers don't), so the button is the gallery itself.
        assert f'href="https://sithappens.shootproof.com/gallery/{event_id}/"' in mail[0]["html"]
    seen = run(server.portal_photo_galleries({"role": "client", "client_id": sarah["id"]}))["galleries"]
    assert [(x["id"], x["session_name"], x["session_date"], x["pets"], x["provider_label"]) for x in seen] == \
        [(made["id"], "Photography", "2025-06-14", ["Bella and Arlo"], "ShootProof")]

    # The report's "delivered with no order" list and the closing-soon reminder both cope with a gallery that has no session.
    today = TODAY.isoformat()
    check = run(report._to_check(G, today, today, []))
    row = next(x for x in check["galleries_without_order"] if x["gallery_id"] == made["id"])
    assert (row["booking_id"], row["pets"], row["client_name"], row["session_date"]) == (None, "Bella and Arlo", "Sarah Jones", "2025-06-14")
    run(galleries.update(G, made["id"], {"expires_on": (TODAY + dt.timedelta(days=5)).isoformat()}, OWNER))
    run(server.db.photo_galleries.update_one({"id": made["id"]}, {"$set": {"published_at": "2020-01-01T00:00:00+00:00"}}))
    with _mail() as mail:
        run(galleries.run_expiry_reminders(G))
        assert [m["to"] for m in mail if m["to"] == [sarah["email"]]] == [[sarah["email"]]]
        assert "Bella and Arlo" in next(m for m in mail if m["to"] == [sarah["email"]])["subject"]

    # Taken back and removed without a session to step back.
    assert run(server.admin_photo_gallery_unpublish(made["id"], OWNER))["status"] == "draft"
    assert run(server.admin_photo_gallery_remove(made["id"], OWNER)) == {"ok": True}
    assert _row(made["id"]) is None and event_id in sp.events, "removing the link here deletes nothing in ShootProof"


def test_a_gallery_with_no_session_can_be_pasted_too_and_nothing_is_made_when_it_cant_be_finished(sp):
    old = _customer("Old Timer")
    pasted = run(server.admin_photo_client_gallery_add(server.PhotoClientGalleryIn(
        client_id=old["id"], gallery_link="https://sithappens.pixieset.com/rex-2024/", pet_names="Rex", gallery_pin="4411"), OWNER))
    assert (pasted["provider"], pasted["standalone"], pasted["shootproof"], pasted["title"], pasted["gallery_pin"]) == ("pixieset", True, None, "Rex's photos", "4411")
    assert run(server.admin_photo_gallery_publish(pasted["id"], OWNER))["status"] == "published"
    assert sp.calls == [], "ShootProof is not asked about a pasted gallery"
    # Edited like any other; but it is one customer's and stays theirs.
    assert run(galleries.update(G, pasted["id"], {"title": "Rex, summer 2024"}, OWNER))["title"] == "Rex, summer 2024"
    someone = _customer("Someone Else")
    assert "remove it and add it for them" in _refused(400, lambda: run(galleries.update(G, pasted["id"], {"client_id": someone["id"]}, OWNER)))
    assert run(galleries.update(G, pasted["id"], {"client_id": old["id"]}, OWNER))["client_id"] == old["id"]   # unchanged: fine
    # A pasted link is still held to the owner's gallery sites, and a wrong date is said.
    assert "not on one of your gallery sites" in _refused(400, lambda: run(server.admin_photo_client_gallery_add(server.PhotoClientGalleryIn(
        client_id=old["id"], gallery_link="https://gallery.elsewhere.example/x/"), OWNER)))
    assert "date the photos were taken" in _refused(400, lambda: run(server.admin_photo_client_gallery_add(server.PhotoClientGalleryIn(
        client_id=old["id"], gallery_link="https://sithappens.pixieset.com/rex-2024/", taken_on="last June"), OWNER)))

    # Made in ShootProof: refused before ShootProof is asked for anything when there is nobody to make it for.
    assert "Choose the customer" in _refused(400, lambda: run(server.admin_photo_client_gallery_make(
        server.PhotoClientShootProofGalleryIn(client_id="nobody-at-all"), OWNER)))
    assert "no email address on file" in _refused(400, lambda: _make_alone(_customer("No Email", email=False)))
    assert sp.calls == [] and sp.events == {}
    # ShootProof gives no customer link: what it made is removed again and nothing is saved here.
    sp.link_at_all = False
    assert "didn't say where customers open it" in _refused(424, lambda: _make_alone(someone, request_id="press-9"))
    assert sp.events == {} and run(server.db.photo_galleries.count_documents({"client_id": someone["id"]})) == 0
    sp.link_at_all = True
    run(server.admin_photo_shootproof_disconnect(sp.owner))
    assert "ShootProof isn't connected" in _refused(409, lambda: _make_alone(someone))
    assert run(server.admin_photo_client_galleries(OWNER))["shootproof"]["ready"] is False


def test_choosing_the_customer_searches_names_and_never_shows_an_email_address(sp):
    zed = _customer("Zedekiah Quillfeather")
    run(server.db.dogs.insert_many([{"id": str(uuid.uuid4()), "owner_id": zed["id"], "name": n, "tag": TAG} for n in ("Pip", "Arlo")]))
    quiet = _customer("Zedekiah Noaddress", email=False)
    found = run(server.admin_photo_client_search(q="zedekiah", user=OWNER))["clients"]
    assert [(c["id"], c["name"], c["has_email"], c["pets"]) for c in found] == \
        [(quiet["id"], "Zedekiah Noaddress", False, []), (zed["id"], "Zedekiah Quillfeather", True, ["Arlo", "Pip"])]
    assert zed["email"] not in str(found) and all(set(c) == {"id", "name", "has_email", "pets"} for c in found)
    assert run(server.admin_photo_client_search(q="z", user=OWNER))["clients"] == [], "one letter is not a search"
    assert run(server.admin_photo_client_search(q=".*", user=OWNER))["clients"] == [], "typed text is text, not a pattern"


def test_no_refusal_is_answered_with_a_status_the_live_sites_front_door_swallows():
    """Cloudflare replaces the body of a 502 or 504 from the server with its own page, so a sentence sent
    with either never reaches the person. Nothing in the photography code may answer with them."""
    import pathlib
    import re
    assert shootproof_galleries.UPSTREAM_REFUSED not in (502, 504)
    assert shootproof_galleries._refuse(shootproof.ShootProofError("no"), "x").status_code == 424
    folder = pathlib.Path(shootproof_galleries.__file__).parent
    for path in folder.glob("*.py"):
        code = chr(10).join(line.split("#")[0] for line in path.read_text(encoding="utf-8").splitlines())
        assert not re.search(r"status_code\s*=\s*(502|504)(?!\d)|else (502|504)(?!\d)", code), f"{path.name} answers with a status Cloudflare swallows"


# ───────────────────────────── what a new gallery must carry (found on the first real try)

def test_a_new_gallery_carries_the_studios_own_gallery_defaults_and_this_apps_own_decisions(sp):
    run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id="71"), sp.owner))
    sp.calls.clear()
    _make(_session(_customer()))
    sent = next(c[2] for c in sp.calls if (c[0], c[1]) == ("POST", f"/brand/{BRAND}/event"))
    # The studio's choices, from the set of defaults marked as the default (not the other one).
    assert {k: sent[k] for k in ("brandThemeId", "viewType", "landingLayoutType", "languageCode")} == \
        {"brandThemeId": 4411, "viewType": "vmason", "landingLayoutType": "full-bottom", "languageCode": "en-US"}
    assert (sent["pickupOptions"], sent["allowCropping"], sent["requireEmail"], sent["checkoutText"]) == (["dropship"], False, True, "Thank you!")
    assert "headline" not in sent, "an empty default is left for ShootProof to fill"
    # This app's own decisions win over the defaults: switched off, private, the price sheet chosen HERE.
    assert (sent["eventStatus"], sent["eventAccessLevel"], sent["priceSheetId"], sent["enableStore"]) == ("inactive", "private-no-password", 71, True)
    # Never taken from the defaults: ShootProof's automatic emails, and its read-only echoes.
    assert "emailAutomationGroupId" not in sent and "brandTheme" not in sent
    # The defaults are read before anything is made.
    assert [c[1].split("/")[-1] for c in sp.calls][:1] == ["event-defaults"]

    # No price sheet chosen here: no shopping cart, whatever the defaults say.
    run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id=""), sp.owner))
    _make(_session(_customer("View Only"), dog="Arlo"))
    newest = sp.events[max(sp.events)]
    assert (newest["priceSheetId"], newest["enableStore"]) == (None, False)

    # A list that gives only names: the chosen set of defaults is read in full.
    sp.short_lists = True
    sp.calls.clear()
    _make(_session(_customer("Short Lists"), dog="Pip"))
    assert ("GET", f"/brand/{BRAND}/event-defaults/30") in [(c[0], c[1]) for c in sp.calls]
    assert sp.events[max(sp.events)]["brandThemeId"] == 4411


def test_with_no_gallery_defaults_the_newest_gallery_is_copied_and_with_neither_nothing_is_made(sp):
    # Nothing to copy from at all: said plainly, and nothing is made in ShootProof, not even the contact.
    sp.presets = []
    booking = _session(_customer("No Defaults"))
    said = _refused(424, lambda: _make(booking))
    assert said.startswith("The gallery wasn't made.") and "no gallery defaults to take the theme and layout from" in said
    assert sp.events == {} and sp.contacts == {}
    assert run(server.db.photo_galleries.count_documents({"session_key": booking["id"]})) == 0

    # A gallery the studio made by hand in ShootProof: its settings are what new ones get.
    sp.events[77] = {"id": 77, "name": "Made by hand", "eventDate": "2026-01-02T12:00:00-05:00", "eventStatus": "active",
                     **{**PRESET, "brandThemeId": 5522, "landingLayoutType": "split"}}
    for short in (False, True):
        sp.short_lists = short
        made = _make(_session(_customer(f"Copies {short}"), dog="Arlo"))
        newest = sp.events[max(sp.events)]
        assert (newest["brandThemeId"], newest["landingLayoutType"], newest["eventStatus"]) == (5522, "split", "inactive")
        assert made["status"] == "draft"


def test_the_pretend_shootproof_refuses_what_the_real_one_refused():
    """The first real try sent no theme, layouts, language or date and was refused. These tests would
    not have caught it while the pretend ShootProof accepted anything: it now refuses the same way."""
    fake = _Studio()
    fake.access_tokens.add("t")
    reply = run(fake.send("POST", f"{shootproof.API_URL}/brand/{BRAND}/event", "t", body={"type": "event", "name": "x", "eventDate": None}))
    assert reply.status_code == 400 and sorted(reply.json()["info"]["errors"]) == sorted(NEEDED)


# ───────────────────────────── its cover picture (the customer's portal card)

def _picture(data_url):
    from PIL import Image
    assert data_url.startswith("data:image/jpeg;base64,")
    blob = base64.b64decode(data_url.split(",", 1)[1])
    return Image.open(io.BytesIO(blob)), len(blob)


def test_delivering_a_shootproof_gallery_brings_its_cover_picture_to_the_customers_portal(sp):
    sarah = _customer()
    made = _make(_session(sarah))
    assert made["cover_image"] is None and sp.fetched == [], "nothing is fetched while it is an empty draft"

    # No cover chosen in ShootProof: its first photo is used, made small, and kept on the gallery here.
    shown = run(server.admin_photo_gallery_publish(made["id"], OWNER))
    assert sp.fetched == ["https://img.shootproof.example/first-photo/medium.jpg"], "one size that is offered, never a missing one"
    picture, size = _picture(shown["cover_image"])
    assert max(picture.size) == 900 and size <= galleries.MAX_COVER_BYTES
    assert _row(made["id"])["cover_source"] == "shootproof"
    mine = run(server.portal_photo_galleries({"role": "client", "client_id": sarah["id"]}))["galleries"]
    assert mine[0]["cover_image"] == shown["cover_image"], "the customer's card shows it"

    # A cover chosen in ShootProof later: the button fetches that one, in a card-sized version.
    sp.cover = "chosen-cover"
    again = run(server.admin_photo_gallery_cover_from_shootproof(made["id"], OWNER))
    assert sp.fetched[-1] == "https://img.shootproof.example/chosen-cover/large.jpg" and again["cover_image"]
    # A cover removed in ShootProof (still echoed, marked deleted) is not used: back to the first photo.
    sp.cover_status = "deleted"
    run(server.admin_photo_gallery_cover_from_shootproof(made["id"], OWNER))
    assert sp.fetched[-1].endswith("/first-photo/medium.jpg")
    sp.cover_status = "active"

    # A cover staff uploaded themselves is theirs: delivering again does not replace it, the button does.
    tiny = again["cover_image"]
    run(galleries.update(G, made["id"], {"cover_image": tiny}, OWNER))
    assert _row(made["id"])["cover_source"] == "staff"
    run(server.admin_photo_gallery_unpublish(made["id"], OWNER))
    before = len(sp.fetched)
    run(server.admin_photo_gallery_publish(made["id"], OWNER))
    assert len(sp.fetched) == before and _row(made["id"])["cover_source"] == "staff"
    run(server.admin_photo_gallery_cover_from_shootproof(made["id"], OWNER))
    assert len(sp.fetched) == before + 1 and _row(made["id"])["cover_source"] == "shootproof"


def test_a_cover_that_cant_be_fetched_never_stops_a_delivery_and_the_button_says_why(sp):
    booking = _session(_customer())
    made = _make(booking)
    # The picture ShootProof serves can't be read: the gallery is still delivered, just without a cover.
    sp.first_photo = "broken"
    shown = run(server.admin_photo_gallery_publish(made["id"], OWNER))
    assert shown["status"] == "published" and shown["cover_image"] is None
    said = _refused(424, lambda: run(server.admin_photo_gallery_cover_from_shootproof(made["id"], OWNER)))
    assert said.startswith("The cover picture wasn't changed.") and "couldn't be read" in said
    # ShootProof lists no photos: there is nothing to use.
    sp.first_photo = None
    assert "no photos in ShootProof yet" in _refused(409, lambda: run(server.admin_photo_gallery_cover_from_shootproof(made["id"], OWNER)))
    # A pasted gallery has no ShootProof gallery to ask.
    pasted = run(galleries.attach(G, booking["id"], {"gallery_link": "https://sithappens.pixieset.com/bella/"}, OWNER))
    assert "Add a cover picture with Edit" in _refused(400, lambda: run(server.admin_photo_gallery_cover_from_shootproof(pasted["id"], OWNER)))
    # Only a real web address on a named server is ever fetched.
    for bad in ("http://img.shootproof.example/a.jpg", "https://127.0.0.1/a.jpg", "https://localhost/a.jpg", "", None):
        assert shootproof_galleries._picture_url({"displayUrl": {"large": bad}}) == ""


# ───────────────────────────── a photo ORDER's own gallery (Photo Specials and events)

_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")


def _auth(user):
    return {"Authorization": f"Bearer {server.create_access_token(user['id'], user['email'], user['role'], server._token_version(user))}"}


def _order(status="paid", **over):
    """A Photo Special with one photo order on it, as the register leaves a paid one (no client record: a walk-up)."""
    special = run(server.db.photo_specials.find_one({"tag": TAG}, {"_id": 0}))
    if not special:
        special = {"id": str(uuid.uuid4()), "name": f"{TAG} Santa Paws", "photos_title": "Santa Paws 2026", "photos_enabled": True, "tag": TAG,
                   "photo_packages": [{"key": "three", "name": "3 Edited Digitals", "price": 30.0, "digitals": 3, "print": ""}]}
        run(server.db.photo_specials.insert_one(dict(special)))
    n = run(server.db.photo_special_orders.count_documents({"tag": TAG})) + 1
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    order = {"id": str(uuid.uuid4()), "photo_special_id": special["id"], "order_number": f"SH-PS-P{n:04d}", "client_id": None,
             "primary_contact": "Sarah Jones", "email": f"{uuid.uuid4().hex[:10]}@example.test", "phone": "", "dogs": ["Bella"],
             "shot_ref": "0412-0414", "notes": "", "package_key": "three", "package_name": "3 Edited Digitals", "package_price": 30.0,
             "package": {"digitals": 3, "print": "", "product_id": None}, "qty": 1, "status": status, "print_status": "none",
             "pos_sale_id": None, "total": 32.03, "paid_at": now if status != "ordered" else None, "delivery_link": "", "sent_at": None,
             "created_at": now, "updated_at": now, "tag": TAG, **over}
    run(server.db.photo_special_orders.insert_one(dict(order)))
    return order


def _press(sp, order, tail="shootproof-gallery", json=None):
    return run(_http.post(f"/api/admin/photo-specials/{order['photo_special_id']}/photo-orders/{order['id']}/{tail}", headers=_auth(sp.owner), json=json))


def _saved(order):
    return run(server.db.photo_special_orders.find_one({"id": order["id"]}, {"_id": 0}))


def test_a_paid_photo_order_gets_its_own_gallery_of_free_downloads_and_send_switches_it_on(sp, monkeypatch):
    import email_service
    mailed = []

    async def capture(*, to_email, event, order, link, message=""):
        mailed.append({"to": to_email, "link": link})
        return True
    monkeypatch.setattr(email_service, "send_event_photos_ready", capture)
    run(server.admin_photo_shootproof_price_sheet(server.PhotoShootProofPriceSheetIn(price_sheet_id="71"), sp.owner))
    order = _order()
    sp.calls.clear()

    r = _press(sp, order)
    assert r.status_code == 200, r.text
    out = r.json()
    # In ShootProof: the order's own customer (a walk-up, so no id of ours is sent), a gallery named for the
    # order, switched off, with free downloads ON and prints for sale from the price sheet chosen in Settings.
    contact = next(c[2] for c in sp.calls if (c[0], c[1]) == ("POST", f"/brand/{BRAND}/contact"))
    assert contact == {"type": "contact", "email": order["email"], "name": "Sarah Jones", "firstName": "Sarah", "lastName": "Jones"}
    sent = next(c[2] for c in sp.calls if (c[0], c[1]) == ("POST", f"/brand/{BRAND}/event"))
    assert sent["name"] == f"Bella - Sarah Jones - Santa Paws 2026 ({order['order_number']})" and len(sent["name"]) <= 100
    assert (sent["allowFreeDigitals"], sent["allowFreeDigitalsDownloadAll"], sent["eventStatus"], sent["eventAccessLevel"]) == \
        (True, True, "inactive", "private-no-password")
    assert (sent["priceSheetId"], sent["enableStore"], sent["brandThemeId"]) == (71, True, 4411)
    event_id = max(sp.events)
    # ...and a rule that makes those downloads every photo, full size, with no PIN.
    assert [{k: v for k, v in rule.items() if k != "id"} for rule in sp.rules[event_id]] == \
        [{"type": "digital-rule", "name": "Purchased photos (full size)", "resolution": None, "downloadAll": True}]

    # Here: the gallery is on the order, and its link is what Send will email.
    link = f"https://sithappens.shootproof.com/gallery/{event_id}/"
    assert out["made"] == {"again": False, "for_sale": True, "price_sheet": "Studio Portraits"}
    kept = out["order"]["shootproof"]
    assert (kept["event_id"], kept["status"], kept["client_url"], kept["free_downloads"]) == (str(event_id), "inactive", link, True)
    assert kept["admin_url"] == f"https://studio.shootproof.com/v2/{BRAND}/gallery/{event_id}"
    assert out["order"]["delivery_link"] == link and out["order"]["status"] == "paid"
    listed = run(_http.get(f"/api/admin/photo-specials/{order['photo_special_id']}/photo-orders", headers=_auth(sp.owner))).json()
    assert listed["shootproof"] == {"ready": True, "for_sale": True, "price_sheet_name": "Studio Portraits"}

    # One gallery per order: a second press gets the first.
    assert _press(sp, order).json()["made"]["again"] is True and len(sp.events) == 1

    # Send while it is still empty: refused, nobody emailed, the order is not marked sent.
    sp.photos = 0
    r = _press(sp, order, "send", {"delivery_link": link})
    assert r.status_code == 409 and "no photos in ShootProof yet. Upload them there first, then send it" in r.json()["detail"]
    assert mailed == [] and _saved(order)["status"] == "paid" and sp.events[event_id]["eventStatus"] == "inactive"
    # ShootProof unreachable: the same.
    sp.photos, sp.offline = 12, True
    r = _press(sp, order, "send", {"delivery_link": link})
    assert r.status_code == 424 and "so the photos were not sent" in r.json()["detail"] and mailed == []
    sp.offline = False

    # Photos uploaded: Send switches the gallery on, THEN emails its link and marks the order sent.
    r = _press(sp, order, "send", {"delivery_link": link})
    assert r.status_code == 200, r.text
    assert sp.events[event_id]["eventStatus"] == "active" and mailed == [{"to": order["email"], "link": link}]
    after = _saved(order)
    assert (after["status"], after["shootproof"]["status"], after["delivery_link"]) == ("sent", "active", link)


def test_a_photo_orders_gallery_is_all_or_nothing_and_any_other_link_is_left_alone(sp, monkeypatch):
    import email_service

    async def sent_ok(**kw):
        return True
    monkeypatch.setattr(email_service, "send_event_photos_ready", sent_ok)

    # Not paid, or refunded: no gallery of free downloads, and ShootProof is asked for nothing.
    assert "Take payment first" in _press(sp, _order("ordered")).json()["detail"]
    assert "refunded at the register" in _press(sp, _order("refunded")).json()["detail"]
    assert sp.events == {} and sp.contacts == {}

    # ShootProof refuses the free-download rule: the gallery it just made is removed again and the order has none.
    order = _order()
    sp.fail_api[("POST", f"/brand/{BRAND}/event/9002/digital-rule")] = _Reply(
        400, {"status": 400, "title": "Bad Request", "detail": "There was a problem with your request.", "info": {"errors": {"resolution": {"notInt": "x"}}}})
    r = _press(sp, order)
    assert r.status_code == 424 and r.json()["detail"].startswith("The gallery wasn't made.") and "resolution" in r.json()["detail"]
    assert sp.events == {} and "shootproof" not in _saved(order) and _saved(order)["delivery_link"] == ""
    sp.fail_api.clear()

    # A new gallery that already comes with a full-size, download-everything rule is not given a second one.
    sp.starting_rules = [{"id": 5, "type": "digital-rule", "name": "Studio default", "resolution": None, "downloadAll": True}]
    assert _press(sp, order).status_code == 200
    event_id = max(sp.events)
    assert [rule["name"] for rule in sp.rules[event_id]] == ["Studio default"]
    # ...but a small or PIN-locked one is not what was paid for, so the full-size rule is added.
    sp.starting_rules = [{"id": 6, "type": "digital-rule", "name": "Web size", "resolution": 2048, "downloadAll": True},
                         {"id": 7, "type": "digital-rule", "name": "Locked", "resolution": None, "downloadAll": True, "requireDownloadPin": True}]
    other = _order()
    assert _press(sp, other).status_code == 200
    assert [rule["name"] for rule in sp.rules[max(sp.events)]] == ["Web size", "Locked", "Purchased photos (full size)"]

    # A link staff typed themselves (Drive, Dropbox) is still theirs: it is kept, and sending it asks ShootProof nothing.
    mine = _order(delivery_link="https://drive.example/folder/abc")
    assert _press(sp, mine).json()["order"]["delivery_link"] == "https://drive.example/folder/abc"
    sp.calls.clear()
    sp.photos = 0   # would refuse a ShootProof send
    r = _press(sp, mine, "send", {"delivery_link": "https://drive.example/folder/abc"})
    assert r.status_code == 200 and sp.calls == [] and _saved(mine)["status"] == "sent"
    assert _saved(mine)["shootproof"]["status"] == "inactive", "its ShootProof gallery was not the thing sent"

    # Not connected: said plainly; the orders list says the button can't be offered.
    run(server.admin_photo_shootproof_disconnect(sp.owner))
    r = _press(sp, _order())
    assert r.status_code == 409 and "ShootProof isn't connected" in r.json()["detail"]
    listed = run(_http.get(f"/api/admin/photo-specials/{order['photo_special_id']}/photo-orders", headers=_auth(sp.owner))).json()
    assert listed["shootproof"]["ready"] is False
