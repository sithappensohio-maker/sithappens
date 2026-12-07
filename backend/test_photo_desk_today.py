"""Front Desk's "Sell photos": which Photo Specials and events are on today.

  * GET /admin/events/today lists an event from the day it starts to the day
    it ends, by the business's calendar (an evening event is stored as the
    next day in UTC), and never one whose photos are switched off;
  * it is not swallowed by /admin/events/{event_id}, and only staff who run
    events may read it;
  * every OTHER special and event that has something to sell is listed too,
    the most recent first, because photos are also bought on a later day;
  * a Photo Special on today's list says whether it has a price list, and the
    desk can start and ring up an order from today's reservation through the
    special's own photo-order routes.
"""
import datetime as dt
import re
import uuid

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from test_photo_special_orders import PACKAGES, _auth, _cleanup, _create, _http, _reserve, _staff  # noqa: F401

TAG = "TEST_PHOTO_DESK"
DAY = "2031-10-24"


@pytest.fixture(autouse=True)
def _tidy():
    yield
    run(server.db.events.delete_many({"tag": TAG}))


def _event(start, end=None, **over):
    ev = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {uuid.uuid4().hex[:4]}",
          "published": True, "tag": TAG, "start_at": start, "end_at": end, "photos_enabled": True,
          "photos_title": "Booth photos", "photo_packages": [{"key": "one", "name": "1 Digital", "price": 15.0}]}
    ev.update(over)
    run(server.db.events.insert_one(dict(ev)))
    return ev


def _today(owner, day=DAY):
    r = run(_http.get(f"/api/admin/events/today?date={day}", headers=_auth(owner)))
    assert r.status_code == 200, r.text
    return r.json()


def _mine(out):
    return {e["id"]: e for e in out["events"] if e["name"].startswith(TAG)}


def test_an_event_is_on_from_the_day_it_starts_to_the_day_it_ends_by_ohio_s_calendar():
    owner = _staff()
    afternoon = _event(f"{DAY}T14:00:00-04:00", f"{DAY}T17:00:00-04:00")
    # 9 PM to 11 PM in Ohio is already the 25th in UTC. It is still the 24th's event.
    evening = _event("2031-10-25T01:00:00+00:00", "2031-10-25T03:00:00+00:00")
    weekend = _event("2031-10-23T10:00:00-04:00", "2031-10-25T16:00:00-04:00")
    no_end = _event(f"{DAY}T09:00:00-04:00")
    tomorrow = _event("2031-10-25T14:00:00-04:00", "2031-10-25T17:00:00-04:00")
    over = _event("2031-10-23T14:00:00-04:00", "2031-10-23T17:00:00-04:00")
    photos_off = _event(f"{DAY}T14:00:00-04:00", f"{DAY}T17:00:00-04:00", photos_enabled=False)
    no_list_yet = _event(f"{DAY}T14:00:00-04:00", f"{DAY}T17:00:00-04:00", photo_packages=[])

    out = _today(owner)
    assert out["date"] == DAY
    mine = _mine(out)
    assert set(mine) == {afternoon["id"], evening["id"], weekend["id"], no_end["id"], no_list_yet["id"]}
    for gone in (tomorrow, over, photos_off):
        assert gone["id"] not in mine
    assert mine[afternoon["id"]] == {"id": afternoon["id"], "name": afternoon["name"], "slug": afternoon["slug"],
                                     "photos_title": "Booth photos", "packages": 1, "first_day": DAY, "last_day": DAY}
    assert (mine[evening["id"]]["first_day"], mine[weekend["id"]]["first_day"], mine[weekend["id"]]["last_day"]) == (DAY, "2031-10-23", "2031-10-25")
    assert mine[no_list_yet["id"]]["packages"] == 0, "listed, so the desk is told it has no price list yet"

    # Every other event with something to sell can still be picked, the most recent first.
    others = [e for e in out["others"] if e["name"].startswith(TAG)]
    assert [e["id"] for e in others] == [tomorrow["id"], over["id"]]
    assert others[1] == {"id": over["id"], "name": over["name"], "slug": over["slug"], "photos_title": "Booth photos",
                         "packages": 1, "first_day": "2031-10-23", "last_day": "2031-10-23"}
    assert photos_off["id"] not in {e["id"] for e in out["others"]}, "photos switched off: an order would be refused"

    # The day after, only the weekend event and tomorrow's are on; the rest moved to the other list.
    next_day = _today(owner, "2031-10-25")
    assert set(_mine(next_day)) == {weekend["id"], tomorrow["id"]}
    later = {e["id"] for e in next_day["others"]}
    assert {afternoon["id"], evening["id"], no_end["id"], over["id"]} <= later
    assert no_list_yet["id"] not in later, "off its day, an event with no price list has nothing to offer"


def test_with_no_date_it_is_the_business_s_today():
    owner = _staff()
    now = dt.datetime.now(server.BUSINESS_TZ).replace(microsecond=0)
    on = _event(now.isoformat(), (now + dt.timedelta(hours=1)).isoformat())
    out = run(_http.get("/api/admin/events/today", headers=_auth(owner))).json()
    assert out["date"] == server.business_today().isoformat()
    assert on["id"] in _mine(out)


def test_only_staff_who_run_events_and_the_route_is_not_read_as_an_event_id():
    viewer = _staff(role="employee", staff_role="read_only")
    assert run(_http.get("/api/admin/events/today", headers=_auth(viewer))).status_code == 403
    assert run(_http.get("/api/admin/events/today")).status_code in (401, 403)
    ordered = [(getattr(r, "path", ""), set(r.methods or [])) for r in server.app.routes if hasattr(r, "methods")]
    paths = [p for p, _ in ordered]
    idx = paths.index("/api/admin/events/today")
    for earlier, methods in ordered[:idx]:
        if "{" in earlier and "GET" in methods:
            assert not re.match("^" + re.sub(r"\{[^}]+\}", "[^/]+", earlier) + "$", "/api/admin/events/today"), earlier


def test_the_desk_sells_from_today_s_special_through_the_special_s_own_routes():
    owner = _staff()
    sp = _create(owner)
    bare = _create(owner, dates=sp["dates"], photo_packages=[])
    day = sp["dates"][0]
    res = _reserve(sp)

    listed = run(_http.get(f"/api/admin/photo-specials/today?date={day}", headers=_auth(owner))).json()
    by_id = {x["special"]["id"]: x for x in listed["specials"]}
    assert by_id[sp["id"]]["special"]["packages"] == len(PACKAGES) and by_id[sp["id"]]["special"]["photos_title"] == "Howl-O-Ween Portraits"
    assert by_id[sp["id"]]["booked_count"] == 1 and by_id[sp["id"]]["date"] == day
    assert by_id[bare["id"]]["special"]["packages"] == 0
    assert (by_id[sp["id"]]["special"]["first_day"], by_id[sp["id"]]["special"]["last_day"]) == (day, day)
    assert not {sp["id"], bare["id"]} & {x["id"] for x in listed["others"]}

    # On any other day the special is still offered (someone comes back to buy), unless it has nothing to sell.
    off_day = run(_http.get("/api/admin/photo-specials/today?date=2019-01-01", headers=_auth(owner))).json()
    assert sp["id"] not in {x["special"]["id"] for x in off_day["specials"]}
    mine = {x["id"]: x for x in off_day["others"]}
    assert mine[sp["id"]] == {"id": sp["id"], "name": sp["name"], "slug": sp["slug"], "photos_title": "Howl-O-Ween Portraits",
                              "packages": len(PACKAGES), "first_day": day, "last_day": day}
    assert bare["id"] not in mine
    days = [x["last_day"] or "" for x in off_day["others"]]
    assert days == sorted(days, reverse=True), "the most recent first"
    newer = _create(owner)                      # runs on a later day than `sp`
    assert newer["dates"][0] > day
    order = [x["id"] for x in run(_http.get("/api/admin/photo-specials/today?date=2019-01-01", headers=_auth(owner))).json()["others"]]
    assert order.index(newer["id"]) < order.index(sp["id"]), "the most recent first"

    # What the window reads next: today's reservations, with how to reach the customer.
    rows = run(_http.get(f"/api/admin/photo-specials/{sp['id']}/reservations?date={day}", headers=_auth(owner))).json()
    row = next(r for r in rows["reservations"] if r["booking_id"] == res["booking_id"])
    assert row["client_email"] and row["photo_orders"] == []
    assert [p["key"] for p in rows["special"]["photo_packages"]] == [p["key"] for p in sp["photo_packages"]]

    # ...and the order it starts is the special's ordinary photo order, tied to that reservation.
    made = run(_http.post(f"/api/admin/photo-specials/{sp['id']}/photo-orders", headers=_auth(owner), json={
        "booking_id": row["booking_id"], "client_id": row["client_id"], "primary_contact": row["client_name"],
        "email": row["client_email"], "phone": row["client_phone"], "dogs": [row["dog_name"]],
        "package_key": sp["photo_packages"][0]["key"], "qty": 1}))
    assert made.status_code == 200, made.text
    again = run(_http.get(f"/api/admin/photo-specials/{sp['id']}/reservations?date={day}", headers=_auth(owner))).json()
    shown = next(r for r in again["reservations"] if r["booking_id"] == res["booking_id"])["photo_orders"]
    assert [(o["order_number"], o["status"]) for o in shown] == [(made.json()["order"]["order_number"], "ordered")]
