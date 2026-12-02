"""GET /policies/stay tells the booking form both boarding pickup times.

The boarding form warns a client about a late pickup before they confirm. It
needs the free pickup time (after it the late-pickup charge applies) as well
as the extra-night time (after it one more night is billed). Only the second
was sent, so the form compared against the wrong one.
"""
import contextlib

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run


@contextlib.contextmanager
def _rules(**patch):
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    run(server.db.settings.update_one({"id": "global"}, {"$set": {f"booking_rules.{k}": v for k, v in patch.items()}}))
    try:
        yield
    finally:
        run(server.db.settings.replace_one({"id": "global"}, before))


def test_the_policy_sends_the_free_pickup_time_and_the_extra_night_time():
    with _rules(boarding_free_pickup_cutoff="13:00", boarding_full_day_pickup_cutoff="18:30",
                boarding_late_pickup_grace_minutes=20):
        boarding = run(server.pricing_domain_services.stay_policy_payload())["boarding"]
    assert boarding["free_pickup_time"] == "13:00"
    assert boarding["free_pickup_time_display"] == "1:00 PM"
    assert boarding["checkout_time"] == "18:30"          # the extra-night time, under its old name
    assert boarding["grace_minutes"] == 20
    # The written policy lines use the same two times.
    text = " ".join(boarding["lines"])
    assert "at or before 1:00 PM" in text and "between 1:00 PM and 6:30 PM" in text


def test_the_times_fall_back_to_noon_and_7_pm_when_nothing_is_saved():
    with _rules(boarding_free_pickup_cutoff="", boarding_full_day_pickup_cutoff=""):
        boarding = run(server.pricing_domain_services.stay_policy_payload())["boarding"]
    assert boarding["free_pickup_time"] == "12:00"
    assert boarding["checkout_time"] == "19:00"
