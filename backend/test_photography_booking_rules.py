"""Photography session types: the rules a booking follows.

  * setup and cleanup time around a session holds the operator's time like
    the session itself: other appointments can't be booked into it, and the
    time picker greys the same slots the booking would refuse;
  * a session takes at most the session type's number of pets;
  * a private session type is booked by staff: clients are not offered it and
    can't book it by asking for it directly;
  * the price covers the included pets, and each extra pet adds its fee.
"""
import datetime as dt
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import service_fields

TAG = "TEST_PHOTO_RULES"
ADMIN = {"id": "photo-rules-admin", "role": "admin", "name": "Pat Owner"}
VACCINES = {"rabies": "2035-01-01", "dhpp": "2035-01-01", "bordetella": "2035-01-01"}
_days = iter(range(6, 200))


def _open_day():
    """A day of its own for each test, on which photography is open."""
    settings = run(server.get_settings())
    closed = set(settings.get("closed_dates") or [])
    while True:
        day = server.business_today() + dt.timedelta(days=next(_days))
        row = server._service_hours_for_date(settings, "photography", day)
        if not row.get("closed") and day.isoformat() not in closed and row.get("open", "09:00") <= "09:00" and row.get("close", "17:00") >= "16:00":
            return day.isoformat()


def _service(name, minutes=30, **photo):
    doc = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {name}",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": minutes, "capacity_per_slot": 1,
           "active": True, "tag": TAG}
    if photo:
        doc["photo"] = service_fields.clean(service_fields.PhotoServiceIn(**photo).model_dump(), "photography")
    run(server.db.services.insert_one(dict(doc)))
    return doc


@pytest.fixture(scope="module")
def family():
    cid = str(uuid.uuid4())
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Client", "email": f"{uuid.uuid4().hex[:8]}@example.invalid", "tag": TAG}))
    dogs = []
    for name in ("Arlo", "Bella", "Coco", "Duke"):
        dog = {"id": str(uuid.uuid4()), "name": f"{TAG} {name}", "owner_id": cid, "vaccines": VACCINES, "tag": TAG}
        run(server.db.dogs.insert_one(dict(dog)))
        dogs.append(dog)
    yield {"client_id": cid, "dogs": dogs, "user": {"id": f"u-{cid}", "role": "client", "client_id": cid, "name": "Dana"}}
    keys = [b.get("group_id") or b["id"] for b in run(server.db.bookings.find({"client_id": cid}, {"_id": 0, "id": 1, "group_id": 1}).to_list(500))]
    run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))          # a fee session's fee, and its emails
    run(server.db.notification_log.delete_many({"session_key": {"$in": keys}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.session_key": {"$in": keys}}))
    run(server.db.bookings.delete_many({"client_id": cid}))
    for coll in ("dogs", "clients", "services", "waiver_signatures"):
        run(server.db[coll].delete_many({"tag": TAG}))


def _book(dog, svc, day, time, user=ADMIN):
    body = server.BookingIn(dog_id=dog["id"], date=day, service_type="photography", service_id=svc["id"], time=time)
    return run(server.create_booking(body=body, user=user))


def _slots(svc, day):
    grid = run(server.list_time_slots(date_str=day, service_type="photography", duration=None, service_id=svc["id"], user=ADMIN))
    return {s["time"]: s["available"] for s in grid["slots"]}


def _refused(fn, code):
    with pytest.raises(HTTPException) as err:
        fn()
    assert getattr(err.value, "block", {}).get("code") == code, err.value.detail
    return err.value


def _taken(fn):
    """The booking was refused because that time is not free."""
    with pytest.raises(HTTPException) as err:
        fn()
    detail = err.value.detail
    assert err.value.status_code == 409 and isinstance(detail, dict), detail
    assert (detail.get("code"), detail.get("resource")) == ("capacity_full", "time_slot"), detail


def test_setup_and_cleanup_time_is_kept_clear_around_a_session(family):
    studio = _service("Studio with buffers", buffer_before_minutes=15, buffer_after_minutes=15)
    plain = _service("Plain session")
    day = _open_day()
    arlo, bella, coco = family["dogs"][:3]
    made = _book(arlo, studio, day, "11:00")
    assert (made["buffer_before_minutes"], made["buffer_after_minutes"], made["duration_minutes"]) == (15, 15, 30)

    # The session is 11:00-11:30 and holds 10:45-11:45. Another service's slots around it:
    grid = _slots(plain, day)
    assert (grid["10:00"], grid["10:30"], grid["11:00"], grid["11:30"], grid["12:00"]) == (True, False, False, False, True)
    # ...and the booking refuses exactly what the picker greys out.
    _taken(lambda: _book(bella, plain, day, "11:30"))
    _taken(lambda: _book(bella, plain, day, "10:30"))
    assert _book(bella, plain, day, "12:00")["time"] == "12:00"

    # The other way round: a session WITH buffers needs them free on both sides too.
    # Bella holds 12:00-12:30, so a buffered 12:30 would need 12:15 onwards.
    buffered = _slots(studio, day)
    assert (buffered["12:30"], buffered["13:00"]) == (False, True)
    _taken(lambda: _book(coco, studio, day, "12:30"))
    assert _book(coco, studio, day, "13:00")["time"] == "13:00"


def test_a_session_type_without_buffers_books_back_to_back_as_before(family):
    plain = _service("Back to back")
    day = _open_day()
    arlo, bella = family["dogs"][:2]
    made = _book(arlo, plain, day, "10:00")
    assert "buffer_before_minutes" not in made
    assert _book(bella, plain, day, "10:30")["time"] == "10:30"


def _group(family, svc, day, how_many, user=ADMIN, time="14:00"):
    body = server.BookingGroupIn(dogs=[{"dog_id": d["id"]} for d in family["dogs"][:how_many]], date=day,
                                 service_type="photography", service_id=svc["id"], time=time)
    return run(server.create_booking_group(body=body, user=user))


def test_a_session_takes_at_most_its_number_of_pets(family):
    pair = _service("Two pets", max_pets=2, included_pets=1, extra_pet_fee=15)
    day = _open_day()
    err = _refused(lambda: _group(family, pair, day, 3), "too_many_pets")
    assert "up to 2 pets" in err.detail and err.block["max_pets"] == 2
    assert run(server.db.bookings.count_documents({"client_id": family["client_id"], "date": day})) == 0, "nothing half booked"
    made = _group(family, pair, day, 2)
    assert len(made["bookings"]) == 2 and {b["group_id"] for b in made["bookings"]} == {made["group_id"]}
    # A session type with no photography fields sets no limit, as before.
    assert _group(family, _service("No limit"), _open_day(), 3)["group_id"]


def test_the_price_covers_the_included_pets_and_each_extra_pet_adds_its_fee():
    svc = {"base_price": 50.0, "photo": {"included_pets": 2, "max_pets": 4, "extra_pet_fee": 15.0}}
    assert [service_fields.fee_for(svc, n) for n in (1, 2, 3, 4)] == [50.0, 50.0, 65.0, 80.0]
    assert service_fields.fee_for({"base_price": 50.0}, 3) == 50.0, "no photography fields: one price"


def test_a_private_session_type_is_booked_by_staff_only(family):
    private = _service("Private commission", visibility="private")
    public = _service("Open to book")
    day = _open_day()
    as_client = {s["id"] for s in run(server.list_services(user=family["user"]))}
    assert private["id"] not in as_client and public["id"] in as_client
    assert private["id"] in {s["id"] for s in run(server.list_services(user=ADMIN))}
    on_website = {s["id"] for s in run(server.public_list_services())}
    assert private["id"] not in on_website and public["id"] in on_website
    # Asking for it by id is refused too: the list is not what keeps it private.
    err = _refused(lambda: _book(family["dogs"][0], private, day, "10:00", user=family["user"]), "service_not_online")
    assert "isn't booked online" in err.detail
    assert _book(family["dogs"][0], private, day, "10:00")["service_id"] == private["id"]


def test_a_seasonal_session_type_is_only_booked_by_clients_inside_its_dates(family):
    first, last, after = _open_day(), _open_day(), _open_day()
    seasonal = _service("Holiday Mini", available_from=first, available_until=last)
    dog, client = family["dogs"][0], family["user"]
    run(server.db.waiver_signatures.insert_one({"id": f"{TAG}-w-{uuid.uuid4().hex[:8]}", "client_id": family["client_id"],
                                                "waiver_version": 99, "signed_at": server.now_iso(), "tag": TAG}))
    about = server.photo_fee.describe(seasonal)
    assert (about["available_from"], about["available_until"]) == (first, last) and " to " in about["available_words"]

    err = _refused(lambda: _book(dog, seasonal, after, "10:00", user=client), "not_offered_then")
    assert "Holiday Mini is offered" in err.detail and err.block["action"] == "pick_date"
    assert run(server.db.bookings.count_documents({"client_id": family["client_id"], "date": after})) == 0
    # The time picker greys the same day the booking refuses (one rule for both).
    off = run(server.list_time_slots(date_str=after, service_type="photography", duration=None, service_id=seasonal["id"], user=client))
    assert off["slots"] and not any(s["available"] for s in off["slots"]) and {s["blocked_by"] for s in off["slots"]} == {"not_offered_then"}
    on = run(server.list_time_slots(date_str=last, service_type="photography", duration=None, service_id=seasonal["id"], user=client))
    assert any(s["available"] for s in on["slots"])
    assert _book(dog, seasonal, last, "10:00", user=client)["date"] == last
    # Staff can still book outside the dates (a reshoot, a favour).
    assert _book(family["dogs"][1], seasonal, after, "10:00")["date"] == after


def test_a_seasonal_session_type_whose_last_day_has_gone_is_no_longer_offered(family):
    yesterday = (server.business_today() - dt.timedelta(days=1)).isoformat()
    over = _service("Last Year's Mini", available_from="2020-11-01", available_until=yesterday)
    running = _service("Still Running", available_until=server.business_today().isoformat())
    as_client = {s["id"] for s in run(server.list_services(user=family["user"]))}
    assert over["id"] not in as_client and running["id"] in as_client
    assert over["id"] in {s["id"] for s in run(server.list_services(user=ADMIN))}, "the owner still sees it, to reuse next year"
    on_website = {s["id"] for s in run(server.public_list_services())}
    assert over["id"] not in on_website and running["id"] in on_website
    page = {t["id"] for t in run(server.public_photography_page())["session_types"]}
    assert over["id"] not in page and running["id"] in page


def test_the_dates_of_a_seasonal_session_type_are_checked_when_it_is_saved():
    clean = lambda **kw: service_fields.clean(service_fields.PhotoServiceIn(**kw).model_dump(), "photography")  # noqa: E731
    assert (clean()["available_from"], clean()["available_until"]) == (None, None)
    assert clean(available_from="2031-12-01", available_until="")["available_from"] == "2031-12-01"
    for bad, words in (({"available_from": "soon"}, "must be a date"),
                       ({"available_from": "2031-12-20", "available_until": "2031-12-01"}, "can't be before")):
        with pytest.raises(HTTPException) as err:
            clean(**bad)
        assert err.value.status_code == 422 and words in err.value.detail
    assert service_fields.window_words({"photo": {"available_from": "2031-12-01"}}).startswith("from ")
    assert service_fields.window_words({"photo": {}}) == ""


def test_a_fifteen_minute_session_type_is_offered_every_fifteen_minutes(family):
    mini, plain, legacy = _service("Quick Mini", minutes=15, max_pets=1), _service("Half Hour", max_pets=1), _service("Old Fifteen", minutes=15)
    day = _open_day()
    times = list(_slots(mini, day))
    assert {"10:00", "10:15", "10:30", "10:45"} <= set(times)
    assert "10:15" not in _slots(plain, day), "a half-hour session keeps the half hour"
    assert "10:15" not in _slots(legacy, day), "a service with no photography fields is unchanged"
    # Back to back at 15 minutes, and the grid shows the one that is taken.
    arlo, bella = family["dogs"][:2]
    _book(arlo, mini, day, "10:15")
    assert _book(bella, mini, day, "10:30")["time"] == "10:30"
    grid = _slots(mini, day)
    assert (grid["10:00"], grid["10:15"], grid["10:30"], grid["10:45"]) == (True, False, False, True)
