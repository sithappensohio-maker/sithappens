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
import datetime as dt
import uuid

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
        self.attach_reply = _Reply(409, {"status": 409, "title": "Conflict", "detail": "Event already has a contact."})

    def _event_view(self, ev, *, full):
        out = {k: v for k, v in ev.items() if k != "contactId" or self.echo_contact}
        links = {"self": {"href": f"https://api.shootproof.com/studio/brand/{BRAND}/event/{ev['id']}"}}
        if self.link_at_all and (full or self.link_in_post):
            links["client"] = {"href": f"https://sithappens.shootproof.com/gallery/{ev['id']}/"}
            links["client-admin"] = {"href": f"https://studio.shootproof.com/v2/{BRAND}/gallery/{ev['id']}"}
        return {**out, "links": links, "photosCount": self.photos if full else 0}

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
        if tail == "/contact" and method == "GET":
            return _Reply(200, {"items": [c for c in self.contacts.values() if c["email"].lower() == (params or {}).get("searchEmail", "").lower()]})
        if tail == "/contact" and method == "POST":
            self.next_id += 1
            self.contacts[self.next_id] = {**body, "id": self.next_id}
            return _Reply(201, self.contacts[self.next_id])
        if tail == "/event" and method == "POST":
            self.next_id += 1
            self.events[self.next_id] = {**body, "id": self.next_id}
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
            if len(parts) == 5 and parts[3] == "contact" and method == "PUT":
                return self.attach_reply
        return _Reply(404, {"status": 404, "title": "Not Found", "detail": "Nothing here."})


@pytest.fixture
def sp(monkeypatch):
    fake = _Studio()
    monkeypatch.setattr(shootproof, "_post_form", fake.post_form)
    monkeypatch.setattr(shootproof, "_send", fake.send)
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
    looked, added, created = sp.calls[0], sp.calls[1], sp.calls[2]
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
    assert [c[0] for c in sp.calls] == ["GET"], "already on: read, not changed"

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
    assert [c[0] for c in sp.calls if "/event" in c[1]] == ["POST", "GET", "DELETE"]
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
    assert sp.events[max(sp.events)]["eventDate"] is None and sp.events[max(sp.events)]["name"] == "Bella - Sarah Jones"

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
        assert "shootproof.com" not in mail[0]["html"], "the private link stays out of email"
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
