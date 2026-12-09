"""May Sit Happens post this family's dog photos? Asked at events.

What these pin:
  * a preregistration records a yes only when the box was ticked, with the
    words agreed to and that the customer gave it;
  * staff record a yes at the door for a walk-in, and can change the answer
    later (someone changes their mind), recorded as staff;
  * a photo order carries the registration's answer as the customer gave it,
    and staff can change it on the order;
  * the registrations export says it;
  * the words on the screens are the words the server stores.
"""
import csv
import io
import os

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import photo_use
from test_events import (  # noqa: F401 — the two fixtures set the event up and tidy after this file too
    _auth, _email, _event, _fresh_rate_limit_window, _http, _module_setup_and_cleanup, _register, _staff,
)


def _stored(rid):
    return run(server.db.event_registrations.find_one({"id": rid}, {"_id": 0}))


def test_a_registration_says_yes_only_when_the_box_was_ticked():
    no = _register(_email()).json()["registration"]
    assert "photo_use" not in _stored(no["id"]), "an unticked box is not an answer"
    yes = _register(_email(), photo_use=True, primary_contact="Tick Family").json()["registration"]
    got = _stored(yes["id"])["photo_use"]
    assert got["given"] is True and got["by_role"] == "customer" and got["by_name"] == "Tick Family"
    assert got["text"] == photo_use.EVENT_TEXT and got["at"]


def test_staff_record_a_walk_ins_yes_and_can_change_any_answer_later():
    ev, owner = _event(), _staff()
    r = run(_http.post(f"/api/admin/events/{ev['id']}/walk-in", headers=_auth(owner),
                       json={"primary_contact": "Door Family", "phone": "330-555-7777", "dogs": [{"name": "Moose"}], "photo_use": True}))
    assert r.status_code == 200, r.text
    reg = r.json()["registration"]
    assert reg["photo_use_ok"] is True and reg["photo_use"]["by_role"] == "staff" and reg["photo_use"]["by_name"] == owner["name"]

    # A preregistered yes, then they change their mind at the door.
    online = _register(_email(), photo_use=True).json()["registration"]
    url = f"/api/admin/events/{ev['id']}/registrations/{online['id']}"
    r = run(_http.patch(url, json={"photo_use": False}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    after = r.json()["registration"]
    assert after["photo_use_ok"] is False and after["photo_use"]["given"] is False and after["photo_use"]["by_role"] == "staff"
    # Saying the same again changes nothing, not even when it was said.
    run(_http.patch(url, json={"photo_use": False}, headers=_auth(owner)))
    assert _stored(online["id"])["photo_use"]["at"] == after["photo_use"]["at"]
    # A patch about something else leaves the answer alone.
    run(_http.patch(url, json={"admin_notes": "brought a friend"}, headers=_auth(owner)))
    assert _stored(online["id"])["photo_use"]["given"] is False


def test_an_order_carries_the_registrations_answer_and_staff_can_change_it_there():
    ev, owner = _event(), _staff()
    reg = _register(_email(), photo_use=True, primary_contact="Order Family").json()["registration"]
    base = f"/api/admin/events/{ev['id']}/photo-orders"
    body = {"registration_id": reg["id"], "primary_contact": "Order Family", "email": reg["email"], "package_key": "bundle-3-5x7"}
    o = run(_http.post(base, json={**body, "photo_use": True}, headers=_auth(owner))).json()["order"]
    assert o["photo_use_ok"] is True and o["photo_use"] == _stored(reg["id"])["photo_use"], "their own yes, as they gave it"
    # An older screen that doesn't ask still brings the answer across.
    o2 = run(_http.post(base, json=body, headers=_auth(owner))).json()["order"]
    assert o2["photo_use_ok"] is True and o2["photo_use"]["by_role"] == "customer"
    # Staff untick it on the order: that is staff's answer now.
    o3 = run(_http.post(base, json={**body, "photo_use": False}, headers=_auth(owner))).json()["order"]
    assert o3["photo_use_ok"] is False and o3["photo_use"]["by_role"] == "staff"
    # A walk-up nobody asked has no answer at all.
    walk = run(_http.post(base, json={"primary_contact": "Walk Up", "email": _email(), "package_key": "bundle-3-5x7", "photo_use": False},
                          headers=_auth(owner))).json()["order"]
    assert walk["photo_use_ok"] is False and "photo_use" not in walk
    # Changed later on the order (the Edit window).
    r = run(_http.patch(f"{base}/{walk['id']}", json={"photo_use": True}, headers=_auth(owner)))
    assert r.status_code == 200 and r.json()["order"]["photo_use_ok"] is True
    assert r.json()["order"]["photo_use"]["by_name"] == owner["name"]
    # And the orders export says it.
    text = run(_http.get(f"{base}.csv", headers=_auth(owner))).text
    rows = {r["Order #"]: r for r in csv.DictReader(io.StringIO(text))}
    assert rows[walk["order_number"]]["Photo use OK"] == "yes" and rows[o3["order_number"]]["Photo use OK"] == "no"


def test_the_registrations_export_says_who_may_have_photos_posted():
    ev, owner = _event(), _staff()
    yes = _register(_email(), photo_use=True).json()["registration"]
    no = _register(_email()).json()["registration"]
    text = run(_http.get(f"/api/admin/events/{ev['id']}/export.csv", headers=_auth(owner))).text
    rows = {r["Confirmation #"]: r for r in csv.DictReader(io.StringIO(text))}
    assert rows[yes["confirmation_number"]]["Photo use OK"] == "yes"
    assert rows[no["confirmation_number"]]["Photo use OK"] == "no"


def test_the_screens_show_the_words_the_server_stores():
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "..", "frontend", "src", "lib", "photoUse.js"), encoding="utf-8") as f:
        js = f.read()
    for words in photo_use.TEXTS.values():
        assert f'"{words}"' in js, f"frontend/src/lib/photoUse.js must say exactly: {words}"
