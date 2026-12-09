"""The Photography Studio's report for a period (domains/photography/report.py).

  * sessions are counted on the day they take place: photographed, cancelled,
    no-shows, and the ones whose day went by without anyone marking them; a
    hold a client is still paying for is not a session;
  * galleries: delivered on time or late (by the business's own calendar day,
    not the server's), still waiting, overdue, and the average wait;
  * money is counted on the day it moved: fees taken and given back by how
    they were paid, what is unpaid or waived, Pixieset gross / income / net /
    paid out, and one total with nothing counted twice;
  * a fee paid in the period for a session held in another one is still
    filed under its session type;
  * "to check" lists a gallery that reached its customer with no Pixieset
    order recorded, until an order for that session or customer is recorded,
    and lists orders tied to no customer;
  * someone who may not see photography money gets the work and none of the money;
  * Photo Special and event photo orders are in it too: counted by the day
    they were paid, their money on the day it moved, before sales tax, with
    a refund on the day it was given and the tax never counted as income.
"""
import datetime as dt
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import fee as fees, report, service_fields, sessions

TAG = "TEST_PHOTO_REPORT"
OWNER = {"id": "photo-report-owner", "role": "admin", "name": "Pat Owner"}
SHOOTER = {"id": "photo-report-staff", "role": "employee", "staff_role": "trainer", "name": "Sam Shooter",
           "permission_overrides": {"photo_sessions": True}}
START, END = "2019-03-01", "2019-04-30"      # long ago: nothing else in the test database lives here


async def _no_settings():
    return {}                                 # no "income before the app" cutoff, the studio's default 10-day delivery


G = {**vars(server), "get_settings": _no_settings}


def _family(name):
    cid = f"{TAG}-{uuid.uuid4().hex[:8]}"
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} {name}", "tag": TAG}))
    return cid


def _session(dog, day, *, client=None, status="approved", kind="Studio", stage=None, fee=None, **over):
    doc = {"id": str(uuid.uuid4()), "client_id": client or f"{TAG}-nobody", "client_name": f"{TAG} Family",
           "dog_id": str(uuid.uuid4()), "dog_name": dog, "service_type": "photography", "service_name": f"{TAG} {kind}",
           "date": day, "time": "10:00", "duration_minutes": 30, "status": status, "tag": TAG, **over}
    row = {"id": str(uuid.uuid4()), "session_key": doc["id"], "tag": TAG}
    if fee is not None:
        doc[fees.FLAG] = True
        row["fee"] = {"price": 50.0, "pets": 1, "pay_when": service_fields.PAY_AT_SESSION, **fee}
    if stage:
        row["stage"] = stage
    run(server.db.photo_sessions.insert_one(row))
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _money(session, day, amount, how="cash"):
    run(server.db.retail_sales.insert_one({
        "id": str(uuid.uuid4()), "date": day, "amount": amount, "payment_method": how, "photo_session_key": session["id"],
        "source_kind": "photo_session_fee" if amount > 0 else "refund", "description": f"{TAG} fee"}))


def _gallery(session, delivered_at, client):
    run(server.db.photo_galleries.insert_one({
        "id": str(uuid.uuid4()), "session_key": session["id"], "booking_id": session["id"], "client_id": client,
        "title": f"{TAG} gallery", "status": "published", "delivered_at": delivered_at, "published_at": delivered_at,
        "url": "https://sithappens.pixieset.com/private/", "gallery_pin": "4411", "tag": TAG}))


def _order(ref, day, gross, **over):
    doc = {"id": str(uuid.uuid4()), "provider": "pixieset", "order_ref": f"{TAG}-{ref}", "order_ref_key": f"{TAG}-{ref}",
           "order_date": day, "gross": gross, "discounts": 0.0, "sales_tax": 0.0, "costs": 0.0, "fees": 0.0, "refunds": 0.0,
           "paid_out_on": None, "client_id": None, "session_key": None, "booking_id": None, "customer_name": "", **over}
    run(server.db.photo_external_sales.insert_one(dict(doc)))
    return doc


def _report(**kw):
    return run(report.build(G, START, END, with_money=True, **kw))


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    for coll in ("bookings", "photo_sessions", "photo_galleries", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.retail_sales.delete_many({"description": {"$regex": f"^{TAG}"}}))
    run(server.db.photo_external_sales.delete_many({"order_ref": {"$regex": f"^{TAG}"}}))
    for coll in ("photo_specials", "events", "photo_special_orders", "event_photo_orders"):
        run(server.db[coll].delete_many({"tag": TAG}))


def test_the_report_counts_sessions_galleries_and_money_each_on_its_own_day():
    before = _report()
    assert before["sessions"]["booked"] == 0 and before["money"]["income"] == 0, "the window starts empty"
    bella_family, cooper_family = _family("Jones"), _family("Smith")

    editing = _session("Ace", "2019-03-05", stage="editing", fee={"paid": True, "paid_amount": 50.0})
    _money(editing, "2019-03-05", 50.0)
    on_time = _session("Bella", "2019-03-06", client=bella_family, stage="gallery_delivered", fee={"paid": True, "paid_amount": 65.0})
    _money(on_time, "2019-03-01", 65.0, "stripe_online")
    # 02:30 UTC on the 17th is still the evening of the 16th in Ohio: the day it was due.
    _gallery(on_time, "2019-03-17T02:30:00+00:00", bella_family)
    late = _session("Cooper", "2019-03-07", client=cooper_family, stage="gallery_delivered", fee={"waived": True, "waived_reason": "Gift"})
    _gallery(late, "2019-04-02T16:00:00+00:00", cooper_family)
    cancelled = _session("Dot", "2019-03-08", status="cancelled", fee={"paid": True, "paid_amount": 50.0, "refunded": "x"})
    _money(cancelled, "2019-03-08", 50.0, "venmo")
    _money(cancelled, "2019-03-09", -50.0, "venmo")
    _session("Echo", "2019-03-11", status="cancelled", no_show=True)
    _session("Finn", "2019-04-10", fee={})                                           # its day went by, nobody marked it
    far = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=10)).isoformat()
    _session("Gus", "2019-04-11", fee={}, **{fees.HOLD: far})                        # a client's unpaid hold
    mini = _session("Hazel", "2019-04-12", kind="Mini", stage="completed", fee={"paid": True, "paid_amount": 30.0})
    _money(mini, "2019-04-12", 30.0)
    # Paid in March for a session held before the period.
    earlier = _session("Ivy", "2018-12-01", kind="Elsewhere", stage="completed", fee={"paid": True, "paid_amount": 40.0})
    _money(earlier, "2019-03-20", 40.0)

    _order("1001", "2019-03-15", 200.0, discounts=20.0, sales_tax=12.0, costs=40.0, fees=8.0, paid_out_on="2019-03-20",
           session_key=on_time["id"], booking_id=on_time["id"], client_id=bella_family)
    walk_in = _order("1002", "2019-04-05", 100.0, customer_name="Walk In")

    out = _report()
    assert out["sessions"] == {"booked": 7, "upcoming": 0, "unmarked": 1, "photographed": 4, "canceled": 1, "no_show": 1}
    assert out["galleries"] == {"delivered": 2, "on_time": 1, "late": 1, "waiting": 1, "overdue": 1, "average_days": 18.0,
                                "added_directly": {"delivered": 0, "drafts": 0}}

    money = out["money"]
    assert money["fees"] == {"taken": 235.0, "given_back": 50.0, "net": 185.0, "sessions_paid": 5,
                             "by_method": [{"method": "Cash", "amount": 120.0}, {"method": "Online", "amount": 65.0},
                                           {"method": "Venmo", "amount": 50.0}]}
    assert money["unpaid"] == {"count": 1, "amount": 50.0} and money["waived"] == {"count": 1, "amount": 50.0}
    px = money["pixieset"]
    assert (px["count"], px["gross"], px["discounts"], px["sales_tax"], px["costs"], px["fees"]) == (2, 300.0, 20.0, 12.0, 40.0, 8.0)
    assert (px["income"], px["net_proceeds"], px["paid_out"], px["awaiting_payout"]) == (280.0, 244.0, 144.0, 100.0)
    assert money["income"] == 465.0, "fees after refunds, plus Pixieset income; sales tax and payouts are never added in"

    months = {m["month"]: m for m in out["by_month"]}
    assert list(months) == ["2019-03", "2019-04"]
    assert (months["2019-03"]["sessions"], months["2019-03"]["photographed"], months["2019-03"]["canceled"], months["2019-03"]["no_show"]) == (5, 3, 1, 1)
    assert (months["2019-03"]["fee_income"], months["2019-03"]["pixieset_income"], months["2019-03"]["income"]) == (155.0, 180.0, 335.0)
    assert (months["2019-04"]["sessions"], months["2019-04"]["fee_income"], months["2019-04"]["pixieset_income"]) == (2, 30.0, 100.0)
    assert round(sum(m["income"] for m in out["by_month"]), 2) == money["income"]

    types = {t["name"]: t for t in out["by_type"]}
    assert (types[f"{TAG} Studio"]["sessions"], types[f"{TAG} Studio"]["photographed"], types[f"{TAG} Studio"]["fee_income"]) == (6, 3, 115.0)
    assert (types[f"{TAG} Mini"]["sessions"], types[f"{TAG} Mini"]["fee_income"]) == (1, 30.0)
    assert (types[f"{TAG} Elsewhere"]["sessions"], types[f"{TAG} Elsewhere"]["fee_income"]) == (0, 40.0), "filed under its own session type"
    assert round(sum(t["fee_income"] for t in out["by_type"]), 2) == money["fees"]["net"]

    # To check: Cooper's gallery reached the customer and no order is recorded for it.
    check = out["to_check"]
    assert check["galleries_delivered"] == 2 and check["galleries_without_order_count"] == 1
    row = check["galleries_without_order"][0]
    assert (row["booking_id"], row["client_name"], row["pets"], row["delivered_on"], row["session_date"]) == (
        late["id"], f"{TAG} Smith", "Cooper", "2019-04-02", "2019-03-07")
    assert "pixieset.com" not in str(check) and "4411" not in str(check), "never a gallery's link or PIN"
    assert [(o["order_ref"], o["customer_name"], o["income"]) for o in check["unlinked_orders"]] == [(walk_in["order_ref"], "Walk In", 100.0)]

    # An order for that customer from BEFORE the gallery reached them is not this gallery's order...
    _order("1003", "2019-03-02", 30.0, client_id=cooper_family)
    assert _report()["to_check"]["galleries_without_order_count"] == 1
    # ...one recorded on or after that day is.
    _order("1004", "2019-04-03", 45.0, client_id=cooper_family)
    assert _report()["to_check"]["galleries_without_order"] == []


def test_someone_who_may_not_see_photography_money_gets_the_work_and_none_of_the_money():
    full = run(server.admin_photo_report(START, END, OWNER))
    plain = run(server.admin_photo_report(START, END, SHOOTER))
    assert full["with_money"] is True and "money" in full and "to_check" in full
    assert plain["with_money"] is False and "money" not in plain and "to_check" not in plain
    assert plain["sessions"] == full["sessions"] and plain["galleries"] == full["galleries"]
    assert all("fee_income" not in row for row in plain["by_type"] + plain["by_month"])


def test_the_two_days_are_checked():
    for start, end, words in (("2019-04-30", "2019-03-01", "can't be before"), ("2018-01-01", "2019-06-01", "a year or less"),
                              ("soon", "2019-03-01", "must be a date")):
        with pytest.raises(HTTPException) as err:
            run(report.build(G, start, end, with_money=True))
        assert err.value.status_code == 400 and words in str(err.value.detail)


# ------------------------------------------------------------ Photo Special and event photo orders

def _photo_order(coll, field, owner_id, *, paid_at, status="paid", shot_ref="", digitals=3, print_="", print_status="none", sale=None, sent_at=None):
    doc = {"id": str(uuid.uuid4()), field: owner_id, "status": status, "shot_ref": shot_ref, "paid_at": paid_at, "sent_at": sent_at, "tag": TAG,
           "package": {"digitals": digitals, "print": print_}, "print_status": print_status, "pos_sale_id": sale or str(uuid.uuid4())}
    run(server.db[coll].insert_one(dict(doc)))
    return doc


def _register(sale, day, amount, tax):
    """The register's income row for a photo package sale (or, negative, money given back on it)."""
    run(server.db.retail_sales.insert_one({"id": str(uuid.uuid4()), "date": day, "amount": amount, "tax_amount": tax,
                                           "pre_tax_amount": round(amount - tax, 2), "pos_sale_id": sale, "category": "POS",
                                           "description": f"{TAG} photo package"}))


def test_photo_special_and_event_orders_are_in_the_report_each_on_its_own_day():
    before = _report()
    special = {"id": f"{TAG}-ps", "name": f"{TAG} Santa Paws", "dates": ["2019-03-16", "2019-03-17"], "tag": TAG}
    trunk = {"id": f"{TAG}-ev", "name": f"{TAG} Trunk or Treat", "start_at": "2019-04-13T14:00:00-04:00", "tag": TAG}
    run(server.db.photo_specials.insert_one(dict(special)))
    run(server.db.events.insert_one(dict(trunk)))

    # Paid on the Photo Special's day (16:30 in Ohio = 20:30 UTC): still waiting for photos.
    waiting = _photo_order("photo_special_orders", "photo_special_id", special["id"], paid_at="2019-03-16T20:30:00+00:00")
    _register(waiting["pos_sale_id"], "2019-03-16", 32.03, 2.03)
    # Sent, with a framed print still to make.
    sent = _photo_order("photo_special_orders", "photo_special_id", special["id"], paid_at="2019-03-17T15:00:00+00:00", status="sent",
                        shot_ref="0412", print_="8x10", print_status="pending", sent_at="2019-03-21T02:00:00+00:00")   # the 20th, Ohio time
    _register(sent["pos_sale_id"], "2019-03-17", 64.05, 4.05)
    # At the event: paid, photo numbers in, not sent yet; then refunded in full on the 20th.
    ev = _photo_order("event_photo_orders", "event_id", trunk["id"], paid_at="2019-04-13T19:00:00+00:00", status="refunded", shot_ref="22")
    _register(ev["pos_sale_id"], "2019-04-13", 21.35, 1.35)
    _register(ev["pos_sale_id"], "2019-04-20", -21.35, -1.35)
    # Not counted: an order nobody paid, and one paid a year before the window (its refund in the window IS counted).
    run(server.db.event_photo_orders.insert_one({"id": str(uuid.uuid4()), "event_id": trunk["id"], "status": "ordered", "paid_at": None, "tag": TAG}))
    old = _photo_order("event_photo_orders", "event_id", trunk["id"], paid_at="2018-04-01T15:00:00+00:00")
    _register(old["pos_sale_id"], "2019-04-02", -10.68, -0.68)

    r = _report()
    assert r["event_photos"]["counts"] == {"orders": 3, "waiting_photos": 1, "to_send": 1, "sent": 1, "refunded": 1, "prints_pending": 1,
                                           "average_days_to_send": 3.0}, "paid on the 17th, sent on the 20th (Ohio days)"
    assert r["event_photos"]["by_event"] == [
        {"kind": "Event", "name": f"{TAG} Trunk or Treat", "date": "2019-04-13", "orders": 1, "sent": 0, "income": -10.0},
        {"kind": "Photo Special", "name": f"{TAG} Santa Paws", "date": "2019-03-16", "orders": 2, "sent": 1, "income": 90.0},
    ]
    # Before sales tax: 30 + 60 + 20 taken; 20 + 10 given back. Tax 2.03 + 4.05 + 1.35, less 1.35 and 0.68 given back = 5.40,
    # shown on its own and not counted as income.
    assert r["money"]["events"] == {"taken": 110.0, "given_back": 30.0, "net": 80.0, "sales_tax": 5.4}
    assert round(r["money"]["income"] - before["money"]["income"], 2) == 80.0, "in the one photography total"
    months = {m["month"]: m for m in r["by_month"]}
    assert (months["2019-03"]["event_income"], months["2019-04"]["event_income"]) == (90.0, -10.0)
    assert months["2019-03"]["income"] == round(months["2019-03"]["fee_income"] + months["2019-03"]["pixieset_income"] + 90.0, 2)

    # Someone who may not see money still sees the orders, with no money in them.
    plain = run(server.admin_photo_report(START, END, SHOOTER))
    assert plain["event_photos"]["counts"] == r["event_photos"]["counts"]
    assert all("income" not in row for row in plain["event_photos"]["by_event"])


def test_galleries_added_on_the_galleries_tab_are_counted_beside_the_sessions():
    def standalone(**over):
        run(server.db.photo_galleries.insert_one({"id": str(uuid.uuid4()), "standalone": True, "session_key": "", "booking_id": "",
                                                  "client_id": f"{TAG}-nobody", "title": f"{TAG} gallery", "tag": TAG, **over}))
    before = _report()["galleries"]["added_directly"]
    standalone(status="published", created_at="2019-03-02T15:00:00+00:00", delivered_at="2019-03-03T15:00:00+00:00")
    standalone(status="published", created_at="2019-02-01T15:00:00+00:00", delivered_at="2019-05-01T03:00:00+00:00")   # Apr 30 in Ohio: in
    standalone(status="draft", created_at="2019-04-10T15:00:00+00:00", delivered_at=None)
    standalone(status="draft", created_at="2019-02-10T15:00:00+00:00", delivered_at=None)                              # added before: out
    after = _report()["galleries"]["added_directly"]
    assert (after["delivered"] - before["delivered"], after["drafts"] - before["drafts"]) == (2, 1)
    # They are not studio sessions: the session numbers don't move.
    assert _report()["galleries"]["delivered"] == run(report.build(G, START, END, with_money=False))["galleries"]["delivered"]
