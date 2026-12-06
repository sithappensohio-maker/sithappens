"""One shared gallery for everyone who came to a Photo Special or an event
(domains/photo_orders/shared_gallery.py).

  * the link must be on one of the studio's gallery sites, and saving it
    emails nobody;
  * it is never on a public page: not the special's, not the list's;
  * Send emails each person who came once, with the link and the PIN; a
    cancelled reservation, a no-show and a day still ahead are not "came";
    one family is told once however many dogs or reservations it had;
  * pressing Send again reaches only someone not yet told; a changed link or
    PIN is told to everyone again; "again" is a deliberate second email;
  * an email still waiting is dropped when the gallery is removed first;
  * the same engine serves events, where "came" is "was checked in";
  * only staff who run events can see or send it.
"""
import datetime as dt
import uuid

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from test_photo_special_orders import _auth, _cleanup, _create, _email, _http, _reserve, _staff  # noqa: F401
from test_photography_gallery_emails import _mail

TAG = "TEST_SHARED_GALLERY"
LINK = "https://sithappens.pixieset.com/santa-paws-2031/"
YESTERDAY = (server.business_today() - dt.timedelta(days=1)).isoformat()


@pytest.fixture(autouse=True)
def _tidy():
    yield
    ids = [g["id"] for g in run(server.db.photo_shared_galleries.find({}, {"_id": 0, "id": 1}).to_list(500))]
    gone = [r["gallery_id"] for r in run(server.db.notification_log.find({"kind": "photo_shared_gallery"}, {"_id": 0, "gallery_id": 1}).to_list(5000))]
    run(server.db.notification_log.delete_many({"kind": "photo_shared_gallery", "gallery_id": {"$in": ids + gone}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.kind": "photo_shared_gallery"}))
    run(server.db.photo_shared_galleries.delete_many({"id": {"$in": ids}}))
    run(server.db.events.delete_many({"tag": TAG}))
    run(server.db.event_registrations.delete_many({"tag": TAG}))


def _arrived(res):
    """The reservation's day has arrived. Nobody has seen them yet."""
    run(server.db.bookings.update_one({"id": res["booking_id"]}, {"$set": {"date": YESTERDAY}}))
    return run(server.db.bookings.find_one({"id": res["booking_id"]}, {"_id": 0}))


def _came(res):
    """The reservation's day has arrived and the desk checked them in."""
    _arrived(res)
    run(server.db.bookings.update_one({"id": res["booking_id"]}, {"$set": {"checked_in_at": server.now_iso()}}))
    return run(server.db.bookings.find_one({"id": res["booking_id"]}, {"_id": 0}))


def _address(booking):
    return run(server.db.clients.find_one({"id": booking["client_id"]}, {"_id": 0, "email": 1}))["email"]


def _to(sent, address):
    return [m for m in sent if m["to"] == [address]]


def test_a_special_s_shared_gallery_reaches_everyone_who_came_once():
    owner, viewer = _staff(), _staff(role="employee", staff_role="read_only")
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/gallery"
    a, b, missed, later = (_reserve(sp, time=t) for t in ("09:00", "09:15", "09:30", "09:45"))
    a, b = _came(a), _came(b)
    missed = _arrived(missed)
    assert run(_http.post(f"/api/admin/photo-specials/{sp['id']}/reservations/{missed['id']}/no-show", headers=_auth(owner))).status_code == 200

    # Only staff who run events; and the link must be on one of the studio's gallery sites.
    assert run(_http.get(base, headers=_auth(viewer))).status_code == 403
    assert run(_http.put(base, json={"gallery_link": LINK}, headers=_auth(viewer))).status_code == 403
    for bad in ("https://example.com/album", "http://sithappens.pixieset.com/x/", "https://user:pw@sithappens.pixieset.com/x/"):
        assert run(_http.put(base, json={"gallery_link": bad}, headers=_auth(owner))).status_code == 400, bad
    assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).status_code == 409, "nothing to send yet"

    with _mail() as sent:
        saved = run(_http.put(base, json={"gallery_link": LINK + "#top", "gallery_pin": " 4411 ", "message": "Thank you for coming!"},
                              headers=_auth(owner))).json()
        assert saved["gallery"]["url"] == LINK and saved["gallery"]["gallery_pin"] == "4411" and saved["gallery"]["version"] == 1
        assert saved["people"] == {"came": 2, "no_email": 0, "sent": 0, "queued": 0, "to_tell": 2}
        assert sent == [], "saving the link emails nobody"

        # Never on a public page.
        public = run(_http.get(f"/api/public/photo-specials/{sp['slug']}")).text + run(_http.get("/api/public/photo-specials")).text
        assert "pixieset" not in public and "4411" not in public

        out = run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()
        assert out["emailed_now"] == 2 and out["people"] == {"came": 2, "no_email": 0, "sent": 2, "queued": 0, "to_tell": 0}
        for booking in (a, b):
            mine = _to(sent, _address(booking))
            assert len(mine) == 1 and LINK in mine[0]["html"] and "4411" in mine[0]["html"] and "Thank you for coming!" in mine[0]["html"]
            assert "Biscuit" in mine[0]["html"]
        assert _to(sent, _address(missed)) == [], "a no-show did not come"
        assert _to(sent, _address(run(server.db.bookings.find_one({"id": later["booking_id"]}, {"_id": 0})))) == [], "a day still ahead has not happened"

        # Pressing it again tells nobody twice...
        assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()["emailed_now"] == 0
        # ...but someone who came since is told.
        late = _came(later)
        assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()["emailed_now"] == 1
        assert len(_to(sent, _address(late))) == 1 and len(_to(sent, _address(a))) == 1

        # A corrected PIN is a new version: everyone is told the right one.
        fixed = run(_http.put(base, json={"gallery_link": LINK, "gallery_pin": "9920"}, headers=_auth(owner))).json()
        assert fixed["gallery"]["version"] == 2 and fixed["people"]["to_tell"] == 3 and fixed["people"]["sent"] == 0
        assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()["emailed_now"] == 3
        assert "9920" in _to(sent, _address(a))[-1]["html"] and len(_to(sent, _address(a))) == 2
        # Saving the same link and PIN again (a new title) is not a new version.
        same = run(_http.put(base, json={"gallery_link": LINK, "gallery_pin": "9920", "title": "Santa Paws"}, headers=_auth(owner))).json()
        assert same["gallery"]["version"] == 2 and same["people"]["to_tell"] == 0
        # "Again" is a deliberate second email to everyone, once.
        assert run(_http.post(f"{base}/send", json={"again": True}, headers=_auth(owner))).json()["emailed_now"] == 3
        assert len(_to(sent, _address(a))) == 3


def test_one_family_is_told_once_and_someone_with_no_email_is_counted_not_emailed():
    owner = _staff()
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/gallery"
    first, second, quiet = _came(_reserve(sp, time="09:00")), _came(_reserve(sp, time="09:15")), _came(_reserve(sp, time="09:30"))
    # The same family came twice (two dogs, two reservations); a third family has no email on file.
    run(server.db.bookings.update_one({"id": second["id"]}, {"$set": {"client_id": first["client_id"], "dog_name": "Clover"}}))
    run(server.db.clients.update_one({"id": quiet["client_id"]}, {"$set": {"email": ""}}))
    with _mail() as sent:
        run(_http.put(base, json={"gallery_link": LINK}, headers=_auth(owner)))
        out = run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()
        assert out["emailed_now"] == 1 and out["people"] == {"came": 2, "no_email": 1, "sent": 1, "queued": 0, "to_tell": 0}
        mine = _to(sent, _address(first))
        assert len(mine) == 1 and "Biscuit, Clover" in mine[0]["html"]


def test_a_waiting_email_is_dropped_when_the_gallery_is_removed_first_and_a_past_last_day_is_refused():
    owner = _staff()
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/gallery"
    came = _came(_reserve(sp))
    run(_http.put(base, json={"gallery_link": LINK}, headers=_auth(owner)))
    with _mail(quiet=True) as sent:
        out = run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()
        assert sent == [] and out["people"]["queued"] == 1 and out["people"]["to_tell"] == 0
        assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()["emailed_now"] == 0, "waiting once"
        gone = run(_http.delete(base, headers=_auth(owner))).json()
        assert gone["gallery"] is None
    with _mail() as sent:
        run(server.db.email_outbox.update_many({"on_success.meta.kind": "photo_shared_gallery"}, {"$set": {"next_attempt_at": "2000-01-01T00:00:00+00:00"}}))
        run(email_service.process_email_outbox(server.db))
        assert _to(sent, _address(came)) == [], "the link was taken away before it went"
    # A last day that has gone is refused when saved, and a gallery past its last day is not emailed.
    assert run(_http.put(base, json={"gallery_link": LINK, "expires_on": "2020-01-01"}, headers=_auth(owner))).status_code == 400
    run(_http.put(base, json={"gallery_link": LINK}, headers=_auth(owner)))
    run(server.db.photo_shared_galleries.update_one({"owner_id": sp["id"]}, {"$set": {"expires_on": "2020-01-01"}}))
    refused = run(_http.post(f"{base}/send", json={}, headers=_auth(owner)))
    assert refused.status_code == 409 and "last day has passed" in refused.json()["detail"]


def test_an_event_s_shared_gallery_goes_to_the_households_that_were_checked_in():
    owner = _staff()
    event = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} Trunk or Treat", "published": True, "tag": TAG}
    run(server.db.events.insert_one(dict(event)))
    here, away = _email(), _email()
    for email, checked_in, dog in ((here, True, "Waffles"), (away, False, "Pickles")):
        run(server.db.event_registrations.insert_one({
            "id": str(uuid.uuid4()), "event_id": event["id"], "status": "registered", "checked_in": checked_in, "tag": TAG,
            "confirmation_number": f"T-{uuid.uuid4().hex[:8]}", "primary_contact": "Robin Vale", "email": email, "dogs": [{"name": dog}]}))
    base = f"/api/admin/events/{event['id']}/gallery"
    with _mail() as sent:
        saved = run(_http.put(base, json={"gallery_link": LINK}, headers=_auth(owner))).json()
        assert saved["gallery"]["title"] == f"{TAG} Trunk or Treat photos" and saved["people"]["came"] == 1
        out = run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()
        assert out["emailed_now"] == 1
        assert len(_to(sent, here)) == 1 and "Waffles" in _to(sent, here)[0]["html"] and LINK in _to(sent, here)[0]["html"]
        assert _to(sent, away) == [], "registered but never checked in"
    # The public event page never carries it.
    assert "pixieset" not in run(_http.get(f"/api/public/events/{event['slug']}")).text
    # One special's gallery is not another owner's: a special with the same id space sees nothing.
    other = _create(owner)
    assert run(_http.get(f"/api/admin/photo-specials/{other['id']}/gallery", headers=_auth(owner))).json()["gallery"] is None


def test_a_reservation_anyone_could_make_is_not_enough_to_be_sent_the_gallery():
    """The public form needs no account, so a reservation whose day has come
    proves nothing. Only someone staff saw is sent the link and PIN: checked
    in, checked out, or with a photo order taken at the desk."""
    owner = _staff()
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/gallery"
    stranger = _arrived(_reserve(sp, time="09:00"))          # reserved online, never seen, never marked a no-show
    checked_in = _came(_reserve(sp, time="09:15"))
    checked_out = _arrived(_reserve(sp, time="09:30"))
    run(server.db.bookings.update_one({"id": checked_out["id"]}, {"$set": {"status": "completed"}}))
    bought = _arrived(_reserve(sp, time="09:45"))
    order = run(_http.post(f"/api/admin/photo-specials/{sp['id']}/photo-orders", headers=_auth(owner), json={
        "booking_id": bought["id"], "primary_contact": "Pat Order", "email": _email(), "dogs": ["Biscuit"], "shot_ref": "IMG_9",
        "package_key": "3-edited-digitals"}))
    assert order.status_code == 200, order.text
    with _mail() as sent:
        saved = run(_http.put(base, json={"gallery_link": LINK, "gallery_pin": "4411"}, headers=_auth(owner))).json()
        assert saved["people"]["came"] == 3 and saved["people"]["to_tell"] == 3
        # Staff can read exactly who Send reaches, before pressing it. Names and dogs, never an address.
        assert len(saved["who"]) == 3 and {w["state"] for w in saved["who"]} == {"to_tell"} and saved["who_more"] == 0
        assert "@" not in str(saved["who"])
        assert run(_http.post(f"{base}/send", json={}, headers=_auth(owner))).json()["emailed_now"] == 3
        for booking in (checked_in, checked_out, bought):
            assert len(_to(sent, _address(booking))) == 1
        assert _to(sent, _address(stranger)) == [], "a reservation nobody saw is never sent the gallery"
        assert not any(LINK in m["html"] for m in _to(sent, _address(stranger)))
    # The special's own numbers use the same rule: three came, one day passed unmarked.
    stats = run(_http.get(f"/api/admin/photo-specials/{sp['id']}/reservations", headers=_auth(owner))).json()["stats"]
    assert (stats["came"], stats["unmarked"]) == (3, 1)
