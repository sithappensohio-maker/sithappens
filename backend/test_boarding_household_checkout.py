"""A family's boarding dogs check out together, like daycare (owner, 2026-12-19).

Daycare lists a family's dogs here today on one checkout. Boarding only did that
when the dogs' stays started the same day (or were booked as one group), so two
dogs booked apart — one dropped off a day after the other — had to be checked
out one by one even though they went home together.

Now a family's checked-in boarding dogs that go home the same day (same
end_date) leave on one checkout and one bill, each still priced on its own
nights, its own late-pickup daycare day and the one "stayed extra nights /
missed check out" answer (shared end day = same nights late for every dog).
A dog going home another day is not swept in.
"""
import contextlib
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`, see its docstring
import server
from _test_loop import run

TAG = "TEST_BOARD_HOUSEHOLD"
ADMIN = {"id": "board-household-admin", "name": "Household QA", "display_name": "Household QA",
         "email": "bh@test", "role": "admin"}
NIGHT = 50.0
DAYCARE = 40.0   # the default daycare price the late-pickup day is billed at

_SETTINGS = {"day_to_day.seasonal.holiday_surcharges": [],
             "day_to_day.seasonal.peak_season_ranges": [],
             "day_to_day.money.late_pickup_fee_per_15min": 0,
             "booking_rules.stay_pricing_enabled": False,
             "booking_rules.boarding_late_pickup_mode": "full_daycare_day",
             "booking_rules.boarding_late_pickup_grace_minutes": 0,
             "booking_rules.boarding_full_day_pickup_cutoff": "17:00"}


@pytest.fixture(autouse=True)
def _open_register(monkeypatch):
    async def _open(_date):
        return None
    monkeypatch.setattr(server, "_require_register_day_open", _open)


@pytest.fixture(autouse=True)
def _settings():
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    run(server.db.settings.update_one({"id": "global"}, {"$set": _SETTINGS}))
    yield
    run(server.db.settings.replace_one({"id": "global"}, before))


@pytest.fixture(autouse=True)
def _services():
    """This file's own default boarding ($50/night) and daycare ($40) services."""
    parked = run(server.db.services.find({"service_type": {"$in": ["boarding", "daycare"]}},
                                         {"_id": 0, "id": 1, "active": 1, "is_default": 1}).to_list(500))
    run(server.db.services.update_many({"id": {"$in": [p["id"] for p in parked]}}, {"$set": {"is_default": False}}))
    ids = []
    for kind, price in (("boarding", NIGHT), ("daycare", DAYCARE)):
        sid = f"{TAG}-{kind}-{uuid.uuid4().hex[:6]}"
        run(server.db.services.insert_one({"id": sid, "name": f"{TAG} {kind}", "service_type": kind,
                                           "base_price": price, "active": True, "is_default": True}))
        ids.append(sid)
    yield
    run(server.db.services.delete_many({"id": {"$in": ids}}))
    for p in parked:
        run(server.db.services.update_one({"id": p["id"]}, {"$set": {"is_default": p.get("is_default", False)}}))


def _et(day_iso, hhmm):
    from datetime import datetime, timezone
    return (datetime.fromisoformat(f"{day_iso}T{hhmm}:00")
            .replace(tzinfo=server.BUSINESS_TZ).astimezone(timezone.utc).isoformat())


@contextlib.contextmanager
def _family(stays, pickup="09:00"):
    """One family; each stay (name, start offset, end offset from today) booked on
    its own — no group_id — and checked in on its own first day."""
    cid = str(uuid.uuid4())
    today = server.business_today()
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} family", "email": f"{cid}@example.com",
                                      "credits": 0, "boarding_credits": 0, "account_balance": 0.0}))
    ids = {}
    for i, (name, start_off, end_off) in enumerate(stays):
        did, bid = str(uuid.uuid4()), str(uuid.uuid4())
        start, end = (today + timedelta(days=start_off)).isoformat(), (today + timedelta(days=end_off)).isoformat()
        nights = end_off - start_off
        run(server.db.dogs.insert_one({"id": did, "owner_id": cid, "name": name, "vaccines": {"rabies": "2099-01-01"}}))
        run(server.db.bookings.insert_one({
            "id": bid, "client_id": cid, "client_name": f"{TAG} family", "dog_id": did, "dog_name": name,
            "service_type": "boarding", "date": start, "end_date": end, "status": "approved",
            "dropoff_time": "08:00", "pickup_time": pickup, "time": "",
            "estimated_price": NIGHT * nights, "unit_price": NIGHT, "pricing_snapshot": {"unit_price": NIGHT},
            "credit_units_required": nights, "checked_in_at": _et(start, "08:00"), "checked_in_by": "test",
            "checked_out_at": None, "created_at": f"2026-01-01T00:00:0{i}+00:00"}))
        ids[name] = bid
    try:
        yield ids
    finally:
        async def go():
            bids = list(ids.values())
            for c in ("bookings", "invoices", "payments", "payment_ledger", "booking_financial_events", "checkout_groups"):
                await server.db[c].delete_many({"client_id": cid})
            await server.db.booking_financial_events.delete_many({"booking_id": {"$in": bids}})
            await server.db.invoices.delete_many({"booking_ids": {"$in": bids}})
            await server.db.dogs.delete_many({"owner_id": cid})
            await server.db.clients.delete_many({"id": cid})
        run(go())


def _row(bid):
    return run(server.db.bookings.find_one({"id": bid}, {"_id": 0}))


def _charged_before_discount(row):
    """What the dog was priced at before the additional-dog discount came off."""
    return round(float(row.get("actual_price") or 0) + float((row.get("multi_dog_discount") or {}).get("amount") or 0), 2)


def test_dogs_that_arrived_on_different_days_but_go_home_together_are_one_checkout():
    # Moss came 3 nights ago, Pip (booked separately) 2 nights ago; both go home today.
    with _family([("Moss", -3, 0), ("Pip", -2, 0)]) as ids:
        preview = run(server.checkout_group_preview(ids["Pip"], ADMIN))
        assert preview["count"] == 2, "the family's two boarding dogs going home today should be one checkout"
        assert {r["id"] for r in preview["bookings"]} == set(ids.values())

        out = run(server.check_out_group(ids["Pip"], server.CheckoutIn(payment_method="card", payment_status="paid"), user=ADMIN))
        assert out["count"] == 2
        moss, pip = _row(ids["Moss"]), _row(ids["Pip"])
        assert moss.get("checked_out_at") and pip.get("checked_out_at"), "both dogs should leave together"
        assert moss["checkout_group_id"] == pip["checkout_group_id"] == out["checkout_group_id"]
        bills = run(server.db.invoices.find({"booking_ids": {"$in": list(ids.values())}}, {"_id": 0, "booking_ids": 1}).to_list(10))
        assert len(bills) == 1 and set(bills[0]["booking_ids"]) == set(ids.values()), "one bill for the family"
        # Each dog on its own nights (nights-only pricing), not the other dog's.
        assert _charged_before_discount(moss) == round(3 * NIGHT, 2)
        assert _charged_before_discount(pip) == round(2 * NIGHT, 2)


def test_each_dog_picked_up_late_owes_its_own_late_pickup_daycare_day():
    # 2 PM: past the free pickup time, before the 5 PM checkout -> one daycare day each.
    with _family([("Moss", -3, 0), ("Pip", -2, 0)], pickup="14:00") as ids:
        preview = run(server.checkout_group_preview(ids["Moss"], ADMIN))
        assert preview["count"] == 2
        cid = _row(ids["Moss"])["client_id"]
        fee = float(run(server._boarding_late_pickup_daycare_fee(cid, "14:00", "17:00")).get("amount") or 0)
        assert fee > 0, "set-up: a 2 PM pickup should owe the late-pickup daycare day"
        assert all(round(r["late_pickup_fee_cash"], 2) == round(fee, 2) for r in preview["bookings"])
        run(server.check_out_group(ids["Moss"], server.CheckoutIn(payment_method="card", payment_status="paid"), user=ADMIN))
        moss, pip = _row(ids["Moss"]), _row(ids["Pip"])
        assert moss.get("checked_out_at") and pip.get("checked_out_at")
        assert _charged_before_discount(moss) == round(3 * NIGHT + fee, 2)
        assert _charged_before_discount(pip) == round(2 * NIGHT + fee, 2)


def test_each_dog_picked_up_after_the_5pm_checkout_owes_one_more_night_of_its_own():
    with _family([("Moss", -3, 0), ("Pip", -2, 0)], pickup="18:00") as ids:
        assert run(server.checkout_group_preview(ids["Pip"], ADMIN))["count"] == 2
        run(server.check_out_group(ids["Pip"], server.CheckoutIn(payment_method="card", payment_status="paid"), user=ADMIN))
        moss, pip = _row(ids["Moss"]), _row(ids["Pip"])
        assert moss.get("checked_out_at") and pip.get("checked_out_at")
        assert _charged_before_discount(moss) == round(4 * NIGHT, 2)
        assert _charged_before_discount(pip) == round(3 * NIGHT, 2)


def test_a_dog_going_home_another_day_is_not_swept_in():
    with _family([("Moss", -3, 0), ("Pip", -2, 0), ("Bolt", -2, 2)]) as ids:
        preview = run(server.checkout_group_preview(ids["Moss"], ADMIN))
        assert {r["id"] for r in preview["bookings"]} == {ids["Moss"], ids["Pip"]}
        run(server.check_out_group(ids["Moss"], server.CheckoutIn(payment_method="card", payment_status="paid"), user=ADMIN))
        assert not _row(ids["Bolt"]).get("checked_out_at"), "Bolt goes home in two days and must stay checked in"


def test_late_stay_question_covers_every_dog_and_one_answer_adds_the_nights_to_each():
    # Both were due home yesterday (Moss came 4 nights before that, Pip 3) and are still here.
    with _family([("Moss", -5, -1), ("Pip", -4, -1)]) as ids:
        with pytest.raises(HTTPException) as asked:
            run(server.check_out_group(ids["Moss"], server.CheckoutIn(payment_method="card", payment_status="paid"), user=ADMIN))
        assert asked.value.status_code == 409
        assert asked.value.detail["code"] == "late_stay_checkout_resolution_required"
        assert set(asked.value.detail["booking_ids"]) == set(ids.values())

        run(server.check_out_group(ids["Moss"], server.CheckoutIn(
            payment_method="card", payment_status="paid", late_stay_resolution="stayed", extra_nights=1), user=ADMIN))
        moss, pip = _row(ids["Moss"]), _row(ids["Pip"])
        assert moss.get("checked_out_at") and pip.get("checked_out_at")
        assert (moss.get("late_stay_checkout") or {}).get("resolution") == "stayed"
        assert (pip.get("late_stay_checkout") or {}).get("resolution") == "stayed"
