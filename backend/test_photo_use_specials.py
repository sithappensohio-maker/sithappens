"""May Sit Happens post this customer's dog photos? Asked when booking a
Photo Special.

What these pin:
  * a reservation records a yes only when the box was ticked, with the words
    agreed to;
  * the appointment list tells staff, so they know whose photos may be posted;
  * a photo order made for the reservation carries that answer across.
"""
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import photo_use
from test_photo_special_orders import _Req, _auth, _cleanup, _create, _email, _http, _staff  # noqa: F401 — _cleanup tidies this file's rows too


def _reserve(sp, time, **over):
    body = server.PhotoSpecialReserveIn(date=sp["dates"][0], time=time, first_name="Pat", last_name="Post",
                                        email=_email(), phone=f"330555{uuid.uuid4().int % 10_000:04d}", dog_name="Biscuit", **over)
    return run(server.public_photo_special_reserve(sp["slug"], body, _Req()))["reservation"]


def test_a_reservation_says_yes_only_when_ticked_and_staff_see_it():
    owner = _staff()
    sp = _create(owner)
    yes = _reserve(sp, "09:00", photo_use=True)
    no = _reserve(sp, "09:15")
    stored = run(server.db.bookings.find_one({"id": yes["booking_id"]}, {"_id": 0}))["photo_use"]
    assert stored["given"] is True and stored["by_role"] == "customer" and stored["by_name"] == "Pat Post"
    assert stored["text"] == photo_use.SPECIAL_TEXT
    assert "photo_use" not in run(server.db.bookings.find_one({"id": no["booking_id"]}, {"_id": 0}))
    r = run(_http.get(f"/api/admin/photo-specials/{sp['id']}/reservations", params={"date": sp["dates"][0]}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    rows = {x["booking_id"]: x for x in r.json()["reservations"]}
    assert rows[yes["booking_id"]]["photo_use_ok"] is True and rows[no["booking_id"]]["photo_use_ok"] is False


def test_an_order_for_the_reservation_carries_their_answer():
    owner = _staff()
    sp = _create(owner)
    res = _reserve(sp, "09:30", photo_use=True)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    r = run(_http.post(base, json={"booking_id": res["booking_id"], "primary_contact": "Pat Post", "email": _email(),
                                    "package_key": "3-edited-digitals", "photo_use": True}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    o = r.json()["order"]
    assert o["photo_use_ok"] is True and o["photo_use"]["by_role"] == "customer" and o["photo_use"]["text"] == photo_use.SPECIAL_TEXT
