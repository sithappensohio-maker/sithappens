"""The daily booking limit counts each dog on its own (owner decision 2026-12-02).

Settings -> Booking Guardrails has a "max bookings per day" number. It counted
every booking the family had that day, across all their dogs, so a limit of 1
let a family's first dog in and refused the second. It now counts the dog
being booked: one dog can't be over-booked, and a family with several dogs
isn't blocked.

Disposable rows carry TAG and are removed after the module.
"""
import uuid
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run

TAG = "TEST_DAILY_LIMIT_DOG"
DAY = "2033-03-15"
LIMIT_1 = {"day_to_day": {"guardrails": {"max_bookings_per_client_per_day": 1}}}
LIMIT_2 = {"day_to_day": {"guardrails": {"max_bookings_per_client_per_day": 2}}}


def teardown_module():
    run(server.db.bookings.delete_many({"_tag": TAG}))


def _booked(client_id, dog_id, service="daycare", status="approved", day=DAY):
    run(server.db.bookings.insert_one({"id": str(uuid.uuid4()), "client_id": client_id, "dog_id": dog_id,
                                       "service_type": service, "date": day, "status": status, "_tag": TAG}))


def _try(settings, client_id, dog_id, *, staff=False):
    """Run the guardrails for one more booking of `dog_id` on DAY; returns the refusal or None."""
    body = SimpleNamespace(date=DAY, end_date=None, dog_id=dog_id, service_type="grooming")
    now = datetime.now(server.BUSINESS_TZ)
    try:
        run(server.booking_guards.enforce_day_to_day(
            server.db, settings, {}, body, client_id=client_id, is_admin=staff,
            start_local=now + timedelta(days=400), now_business=now))
    except HTTPException as e:
        return e
    return None


def _family():
    return str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())   # client, first dog, second dog


def test_a_familys_second_dog_is_not_refused_because_the_first_is_booked():
    client, rex, daisy = _family()
    _booked(client, rex)
    assert _try(LIMIT_1, client, daisy) is None
    assert _try(LIMIT_1, client, daisy, staff=True) is None


def test_the_same_dog_is_refused_once_it_has_the_limit_that_day():
    client, rex, _ = _family()
    _booked(client, rex)
    refused = _try(LIMIT_1, client, rex)
    assert refused is not None and refused.status_code == 400
    assert refused.block["code"] == "daily_limit_reached" and refused.block["action"] == "pick_date"
    assert "This dog already has 1 booking on that date" in str(refused.detail)
    staff = _try(LIMIT_1, client, rex, staff=True)
    assert staff is not None and "This dog already has 1 booking" in str(staff.detail)


def test_the_limit_is_a_number_per_dog_not_just_one():
    client, rex, daisy = _family()
    _booked(client, rex)
    _booked(client, daisy)
    _booked(client, daisy, service="training")
    assert _try(LIMIT_2, client, rex) is None          # Rex has 1 of 2
    assert _try(LIMIT_2, client, daisy) is not None    # Daisy has 2 of 2


def test_cancelled_and_rejected_bookings_and_other_days_do_not_count():
    client, rex, _ = _family()
    _booked(client, rex, status="cancelled")
    _booked(client, rex, status="rejected")
    _booked(client, rex, day="2033-03-16")
    assert _try(LIMIT_1, client, rex) is None


def test_no_limit_set_never_refuses():
    client, rex, _ = _family()
    for _ in range(3):
        _booked(client, rex)
    assert _try({"day_to_day": {"guardrails": {"max_bookings_per_client_per_day": 0}}}, client, rex) is None
    assert _try({}, client, rex) is None


def test_a_booking_with_no_dog_counts_the_familys_other_dogless_bookings():
    # A Meet & Greet has no dog yet: those are counted for the family, apart from its dogs.
    client, rex, _ = _family()
    _booked(client, rex)
    assert _try(LIMIT_1, client, None) is None
    _booked(client, None, service="meet_greet")
    refused = _try(LIMIT_1, client, None)
    assert refused is not None and "You already have 1 booking on that date" in str(refused.detail)
    assert _try(LIMIT_1, client, rex) is not None      # and Rex is still held to his own count
