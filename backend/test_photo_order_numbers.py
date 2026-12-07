"""Photo orders — photo numbers are written down AFTER the sale.

Photos are paid for before they are taken, so an order starts with no photo
numbers. The contract these pin:

  * a paid order with no photo numbers is "waiting for photos"; an unpaid one
    is not (it has to be paid first), and neither is one already marked ready,
    sent or refunded;
  * the waiting list is a line: whoever paid first is first;
  * typing the numbers in takes the order off the list and records who did it;
    clearing them puts a paid order back on it;
  * the count on the summary is the same rule as the list;
  * the numbers stay searchable.
"""
import _test_env  # noqa: F401 — must run before `import server`
import datetime as dt
import uuid
from unittest.mock import patch

import httpx
import pytest
import server
from _test_loop import run
from domains.photo_orders import engine

TAG = "TEST_PO_NUMBERS"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
_day_seq = iter(range(705, 900, 3))
PACKAGES = [{"name": "3 Edited Digitals", "price": 30, "digitals": 3}]


def _email():
    return f"{TAG.lower()}-{uuid.uuid4().hex[:8]}@example.com"


def _staff(role="admin", staff_role=None):
    u = {"id": str(uuid.uuid4()), "email": _email(), "name": f"{TAG} {staff_role or role}", "role": role,
         "password_hash": "x", "active": True}
    if staff_role:
        u["staff_role"] = staff_role
    run(server.db.users.insert_one(dict(u)))
    return u


def _auth(u):
    token = server.create_access_token(u["id"], u["email"], u["role"], server._token_version(u))
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(scope="module", autouse=True)
def _cleanup():
    yield
    ids = [s["id"] for s in run(server.db.photo_specials.find({"name": {"$regex": f"^{TAG}"}}, {"_id": 0, "id": 1}).to_list(100))]
    sales = [o["pos_sale_id"] for o in run(server.db.photo_special_orders.find({"photo_special_id": {"$in": ids}}, {"_id": 0, "pos_sale_id": 1}).to_list(500)) if o.get("pos_sale_id")]
    run(server.db.pos_sales.delete_many({"id": {"$in": sales}}))
    run(server.db.photo_special_orders.delete_many({"photo_special_id": {"$in": ids}}))
    run(server.db.pos_products.delete_many({"photo_special_package.photo_special_id": {"$in": ids}}))
    run(server.db.event_counters.delete_many({"_id": {"$in": [f"{i}:photo" for i in ids]}}))
    run(server.db.photo_specials.delete_many({"id": {"$in": ids}}))
    run(server.db.cash_drawer_sessions.delete_many({"opened_by": TAG}))
    run(server.db.users.delete_many({"email": {"$regex": f"^{TAG.lower()}"}}))


def _special(owner):
    day = (dt.date.today() + dt.timedelta(days=next(_day_seq))).isoformat()
    body = {"name": f"{TAG} Portraits {uuid.uuid4().hex[:6]}", "dates": [day], "start_time": "09:00", "end_time": "10:00",
            "slot_minutes": 15, "booking_open": True, "published": True, "photos_title": "Portraits", "order_prefix": "NUM",
            "photo_packages": PACKAGES}
    r = run(_http.post("/api/admin/photo-specials", json=body, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    return r.json()


def _order(base, who, name, **over):
    body = {"primary_contact": name, "email": _email(), "dogs": ["Biscuit"], "package_key": "3-edited-digitals", **over}
    r = run(_http.post(base, json=body, headers=_auth(who)))
    assert r.status_code == 200, r.text
    return r.json()["order"]


def _pay(base, who, order):
    if not run(server.db.cash_drawer_sessions.find_one({"date": server.business_today().isoformat(), "opened_by": TAG})):
        run(server.db.cash_drawer_sessions.insert_one({"date": server.business_today().isoformat(), "opened_by": TAG,
                                                       "opening_cash": 100.0, "opened_at": server.now_iso()}))
    total = run(_http.post(f"{base}/{order['id']}/preview", headers=_auth(who))).json()["total"]

    async def _noop(*a, **k):
        return None
    with patch.object(server, "_issue_pos_token", new=_noop):
        r = run(_http.post(f"{base}/{order['id']}/checkout", headers=_auth(who),
                           json={"tenders": [{"method": "cash", "amount": total, "tendered_amount": total}],
                                 "idempotency_key": f"num-{uuid.uuid4().hex}"}))
    assert r.status_code == 200, r.text
    return r.json()["order"]


def _waiting(base, who, **params):
    r = run(_http.get(base, params={"status": engine.WAITING_FOR_PHOTOS, **params}, headers=_auth(who)))
    assert r.status_code == 200, r.text
    return [o["order_number"] for o in r.json()["orders"]]


def _count(base, who):
    return run(_http.get(f"{base}/summary", headers=_auth(who))).json()["waiting_photos"]


def test_paying_first_puts_the_order_on_the_waiting_list_in_the_order_people_paid():
    owner = _staff()
    front = _staff(role="employee", staff_role="front_desk")
    base = f"/api/admin/photo-specials/{_special(owner)['id']}/photo-orders"

    first = _order(base, front, "Pat First")
    second = _order(base, front, "Sam Second")
    unpaid = _order(base, front, "Uma Unpaid")
    assert first["shot_ref"] == "" and first["waiting_for_photos"] is False, "not paid yet, so not waiting for the camera"
    assert _waiting(base, front) == [] and _count(base, front) == 0

    # Sam pays before Pat: Sam is first in line, whatever order they were typed in.
    assert _pay(base, front, second)["waiting_for_photos"] is True
    run(server.db.photo_special_orders.update_one({"id": second["id"]}, {"$set": {"paid_at": "2020-01-01T10:00:00+00:00"}}))
    _pay(base, front, first)
    assert _waiting(base, front) == [second["order_number"], first["order_number"]]
    assert unpaid["order_number"] not in _waiting(base, front)
    assert _count(base, front) == 2
    # the everyday list is unchanged: newest first, everything on it
    everything = [o["order_number"] for o in run(_http.get(base, headers=_auth(front))).json()["orders"]]
    assert everything == [unpaid["order_number"], second["order_number"], first["order_number"]]


def test_typing_the_photo_numbers_in_takes_the_order_off_the_list_and_clearing_puts_it_back():
    owner = _staff()
    front = _staff(role="employee", staff_role="front_desk")
    ro = _staff(role="employee", staff_role="read_only")
    base = f"/api/admin/photo-specials/{_special(owner)['id']}/photo-orders"
    # a fixed email, so the search below can only match on the photo numbers
    o = _pay(base, front, _order(base, front, "Pat Numbers", email=f"{TAG.lower()}-pat@example.com"))
    assert _waiting(base, front) == [o["order_number"]]

    assert run(_http.patch(f"{base}/{o['id']}", json={"shot_ref": "0412-0418"}, headers=_auth(ro))).status_code == 403
    r = run(_http.patch(f"{base}/{o['id']}", json={"shot_ref": "  0412-0418 "}, headers=_auth(front)))
    assert r.status_code == 200, r.text
    saved = r.json()
    assert saved["order"]["shot_ref"] == "0412-0418" and saved["order"]["waiting_for_photos"] is False
    assert saved["order"]["status"] == "paid", "writing the numbers down changes nothing else about the order"
    assert saved["order"]["shot_ref_by"]["id"] == front["id"] and saved["order"]["shot_ref_at"]
    assert saved["summary"]["waiting_photos"] == 0
    assert _waiting(base, front) == []

    # the numbers find the order again
    found = run(_http.get(base, params={"q": "0415"}, headers=_auth(front))).json()["orders"]
    assert found == []   # a range is text, not arithmetic: only what was typed is searchable
    found = run(_http.get(base, params={"q": "0412"}, headers=_auth(front))).json()["orders"]
    assert [x["id"] for x in found] == [o["id"]]

    # saving the same numbers again is not a new entry
    stamp = saved["order"]["shot_ref_at"]
    again = run(_http.patch(f"{base}/{o['id']}", json={"shot_ref": "0412-0418"}, headers=_auth(owner))).json()["order"]
    assert again["shot_ref_at"] == stamp and again["shot_ref_by"]["id"] == front["id"]

    # cleared (a reshoot, a mistake): a paid order waits again
    cleared = run(_http.patch(f"{base}/{o['id']}", json={"shot_ref": ""}, headers=_auth(front))).json()
    assert cleared["order"]["waiting_for_photos"] is True and cleared["summary"]["waiting_photos"] == 1
    assert _waiting(base, front) == [o["order_number"]]


def test_an_order_that_has_moved_on_is_not_waiting_even_with_no_numbers():
    owner = _staff()
    base = f"/api/admin/photo-specials/{_special(owner)['id']}/photo-orders"
    o = _pay(base, owner, _order(base, owner, "Pat Ready"))
    ready = run(_http.patch(f"{base}/{o['id']}", json={"status": "ready"}, headers=_auth(owner))).json()
    assert ready["order"]["status"] == "ready" and ready["order"]["waiting_for_photos"] is False
    assert _waiting(base, owner) == [] and ready["summary"]["waiting_photos"] == 0
    # numbers given when the order was made (photos already taken) never wait
    done = _pay(base, owner, _order(base, owner, "Pat Already", shot_ref="IMG_2001"))
    assert done["waiting_for_photos"] is False and _waiting(base, owner) == []


def test_the_list_the_count_and_the_flag_are_one_rule():
    assert engine.waiting_for_photos({"status": "paid"}) is True
    assert engine.waiting_for_photos({"status": "paid", "shot_ref": None}) is True
    assert engine.waiting_for_photos({"status": "paid", "shot_ref": "   "}) is True
    assert engine.waiting_for_photos({"status": "paid", "shot_ref": "12"}) is False
    for status in ("ordered", "ready", "sent", "refunded"):
        assert engine.waiting_for_photos({"status": status, "shot_ref": ""}) is False
    assert engine.WAITING_FOR_PHOTOS not in engine.PHOTO_ORDER_STATUSES, "a list filter, never a status an order can be saved with"
    assert engine.WAITING_FOR_PHOTOS_QUERY == {"status": "paid", "shot_ref": {"$in": ["", None]}}
