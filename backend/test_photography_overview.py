"""The Photography Studio's overview numbers.

Each tile is counted from the same reads as the list it opens, so they agree:
today's and upcoming sessions (never a cancelled one, never an unpaid hold),
unpaid fees, the two production queues, overdue galleries, and (only for
someone who may see photography money) this month's session and Pixieset income.
"""
import datetime as dt
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import fee as fees, service_fields, sessions

TAG = "TEST_PHOTO_OVERVIEW"
G = vars(server)
OWNER = {"id": "photo-overview-owner", "role": "admin", "name": "Pat Owner"}
SHOOTER = {"id": "photo-overview-staff", "role": "employee", "staff_role": "trainer", "name": "Sam Shooter",
           "permission_overrides": {"photo_sessions": True}}
TODAY = server.business_today()


def _day(offset=0):
    return (TODAY + dt.timedelta(days=offset)).isoformat()


def _booking(name, *, day, status="approved", fee=None, hold=None, **over):
    doc = {"id": str(uuid.uuid4()), "client_id": f"{TAG}-c", "client_name": f"{TAG} Family", "dog_id": str(uuid.uuid4()),
           "dog_name": name, "service_type": "photography", "date": day, "time": "10:00", "duration_minutes": 30,
           "status": status, "tag": TAG, **over}
    if fee is not None:
        doc[fees.FLAG] = True
        run(server.db.photo_sessions.insert_one({"id": str(uuid.uuid4()), "session_key": doc["id"], "tag": TAG,
                                                 "fee": {"price": 50.0, "pets": 1, "pay_when": service_fields.PAY_AT_SESSION, **fee}}))
    if hold:
        doc[fees.HOLD] = hold
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def teardown_module():
    run(server.db.bookings.delete_many({"tag": TAG}))
    run(server.db.photo_sessions.delete_many({"$or": [{"tag": TAG}, {"session_key": {"$regex": f"^{TAG}"}}]}))
    run(server.db.retail_sales.delete_many({"description": {"$regex": f"^{TAG}"}}))
    run(server.db.photo_external_sales.delete_many({"order_ref": {"$regex": f"^{TAG}"}}))


def test_the_tiles_count_what_the_lists_show_and_money_is_only_for_those_who_may_see_it():
    before = run(server.admin_photo_overview(OWNER))
    far = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=10)).isoformat()
    paid = _booking("Paid Today", day=_day(0), fee={"paid": True, "paid_amount": 50.0})
    owing = _booking("Owing Today", day=_day(0), fee={})
    _booking("Next Week", day=_day(7))
    _booking("Cancelled", day=_day(3), status="cancelled", fee={})                 # nothing owed, not coming
    _booking("Still Paying", day=_day(4), fee={}, hold=far)                         # a client's unpaid hold
    _booking("Too Far", day=_day(45))
    editing = _booking("In Editing", day=_day(0), time="11:00")
    run(sessions.set_stage(G, editing["id"], "editing", OWNER))
    late = _booking("Late Gallery", day=_day(0), time="12:00")
    run(sessions.set_stage(G, late["id"], "ready_for_upload", OWNER))
    run(sessions.set_deadline(G, late["id"], _day(-1), OWNER))
    run(server.db.retail_sales.insert_many([
        {"id": str(uuid.uuid4()), "date": _day(0), "amount": 50.0, "source_kind": "photo_session_fee",
         "photo_session_key": paid["id"], "description": f"{TAG} fee"},
        {"id": str(uuid.uuid4()), "date": _day(0), "amount": -20.0, "source_kind": "refund",
         "photo_session_key": paid["id"], "description": f"{TAG} part back"}]))

    after = run(server.admin_photo_overview(OWNER))
    grew = {k: after["counts"][k] - before["counts"][k] for k in after["counts"]}
    assert grew == {"today": 4, "upcoming": 1, "unpaid_fees": 1, "awaiting_editing": 1, "awaiting_gallery": 1,
                    "overdue_galleries": 1, "completed_this_month": 0}
    names = [s["pets"][0]["dog_name"] for s in after["today_sessions"]]
    assert {"Paid Today", "Owing Today", "In Editing", "Late Gallery"} <= set(names)
    assert "Cancelled" not in names and "Still Paying" not in [s["pets"][0]["dog_name"] for s in after["upcoming_sessions"]]
    row = next(s for s in after["today_sessions"] if s["booking_id"] == owing["id"])
    assert (row["fee_state"], row["fee_price"], row["status"]) == ("unpaid", 50.0, "confirmed"), "paid-or-not is apart from the photo status"
    assert next(s for s in after["today_sessions"] if s["booking_id"] == paid["id"])["fee_state"] == "paid"

    assert round(after["unpaid_fees_total"] - before["unpaid_fees_total"], 2) == 50.0
    assert round(after["money"]["session_income"] - before["money"]["session_income"], 2) == 30.0, "fees in, less what went back"
    assert after["dashboard_url"].startswith("https://")

    # Someone who runs sessions but may not see photography money gets the work, not the totals.
    plain = run(server.admin_photo_overview(SHOOTER))
    assert plain["counts"] == after["counts"] and "money" not in plain and "unpaid_fees_total" not in plain
