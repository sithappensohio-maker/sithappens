"""Photography money in Finance.

Owner's instruction (2026-12-06): Pixieset sales are tracked AND counted as
income. These pin that, and that nothing is counted twice:

  * a recorded Pixieset order has exactly one income row, filed as "Pixieset
    Sales", and it is in the week's total, the range total and the P&L;
  * editing the order rewrites that row, a refund lowers it, an order refunded
    in full or deleted has none;
  * an order dated before the app was in use has none (bank-statement income
    already covers it), and moving that date puts the rows back in step;
  * it never touches the register: no drawer, no register day, not the retail
    sales list, and no sales tax on the Ohio tracker;
  * a session fee is on its own "Photography Sessions" line.
"""
import datetime as dt
import uuid

import _test_env  # noqa: F401 — must run before `import server`
import pl_report
import server
from _test_loop import run
from domains.photography import external_sales

TAG = "TEST_PHOTO_FINANCE"
G = vars(server)
OWNER = {"id": "photo-finance-owner", "role": "admin", "name": "Pat Owner"}
CUTOFF = external_sales.BEFORE_APP_CUTOFF_KEY


def _day(offset=0):
    return (server.business_today() + dt.timedelta(days=offset)).isoformat()


def _sale(**over):
    body = {"order_ref": f"{TAG}-{uuid.uuid4().hex[:8]}", "order_date": _day(-1), "gross": 120.0, "discounts": 20.0,
            "sales_tax": 7.25, "costs": 30.0, "fees": 4.5, "customer_name": "Sarah Jones", **over}
    return run(server.admin_photo_external_sale_create(server.PhotoExternalSaleIn(**body), OWNER))


def _edit(sale, **over):
    body = {k: sale[k] for k in ("order_ref", "order_date", "gross", "discounts", "sales_tax", "costs", "fees", "refunds",
                                 "customer_name")}
    return run(server.admin_photo_external_sale_edit(sale["id"], server.PhotoExternalSaleIn(**{**body, **over}), OWNER))


def _rows(sale):
    return run(server.db.retail_sales.find({external_sales.INCOME_LINK: sale["id"]}, {"_id": 0}).to_list(5))


def _lines(day):
    """(Gallery Sales tile total, its count, the week's whole income, the range's gallery sales total)."""
    week = run(server.weekly_summary(OWNER, ref_date=day))
    tile = next((b for b in week["by_service"] if b["name"] == "Gallery Sales"), {"total": 0.0, "count": 0})
    assert week["photography_products_total"] == tile["total"] and week["photography_products_count"] == tile["count"]
    return tile["total"], tile["count"], week["completed_total"], run(server.summary_range(OWNER, start_date=day, end_date=day))["photography_products_total"]


def teardown_module():
    ids = [s["id"] for s in run(server.db.photo_external_sales.find({"order_ref": {"$regex": f"^{TAG}"}}, {"_id": 0, "id": 1}).to_list(200))]
    run(server.db.retail_sales.delete_many({external_sales.INCOME_LINK: {"$in": ids}}))
    run(server.db.photo_external_sales.delete_many({"id": {"$in": ids}}))


def test_a_recorded_pixieset_order_is_income_once_on_its_own_line():
    day = _day(-1)
    before = _lines(day)
    pl_before = run(pl_report.build_pl_data(server.db, day, day))["income"]
    sale = _sale(order_date=day)
    rows = _rows(sale)
    assert len(rows) == 1
    row = rows[0]
    assert (row["source_kind"], row["amount"], row["date"], row["tax_amount"], row["payment_method"]) == \
        ("photo_external_sale", 100.0, day, 0.0, "other")
    # A newly recorded order is on the studio's gallery site, ShootProof, and says so.
    assert row["description"].startswith(f"ShootProof order {sale['order_ref']}") and "Sarah Jones" in row["description"]
    assert (row["category"], sale["provider"], sale["provider_label"]) == ("ShootProof", "shootproof", "ShootProof")
    assert server._finance_income_category(row) == "photography_products"
    assert server.FINANCE_INCOME_CATEGORY_LABELS["photography_products"] == "Gallery Sales"

    after = _lines(day)
    assert (round(after[0] - before[0], 2), after[1] - before[1], round(after[2] - before[2], 2), round(after[3] - before[3], 2)) == \
        (100.0, 1, 100.0, 100.0), "in the line, in the week's total, in the range: once each"
    pl_after = run(pl_report.build_pl_data(server.db, day, day))["income"]
    assert round(pl_after["photography_products_total"] - pl_before["photography_products_total"], 2) == 100.0
    assert round(pl_after["net_total"] - pl_before["net_total"], 2) == 100.0


def test_editing_refunding_and_deleting_an_order_keep_its_income_row_in_step():
    sale = _sale()
    assert _rows(sale)[0]["amount"] == 100.0
    moved = _edit(sale, gross=150.0, order_date=_day(-3))
    assert [(r["amount"], r["date"]) for r in _rows(moved)] == [(130.0, _day(-3))], "the same row, rewritten"
    part = _edit(moved, refunds=30.0)
    assert [r["amount"] for r in _rows(part)] == [100.0], "a refund lowers the order's own row"
    gone = _edit(part, refunds=130.0)
    assert gone["income"] == 0.0 and _rows(gone) == [], "refunded in full: no income"
    back = _edit(gone, refunds=0.0)
    assert [r["amount"] for r in _rows(back)] == [130.0]
    row_id = _rows(back)[0]["id"]
    run(server.admin_photo_external_sale_delete(sale["id"], OWNER))
    assert _rows(sale) == []
    assert run(server.db.deleted_records.find_one({"collection": "retail_sales", "record_id": row_id})), "a merge restore can't bring it back"
    # Behind the code: the database itself allows one income row per order.
    link = str(uuid.uuid4())
    run(server.db.retail_sales.insert_one({"id": str(uuid.uuid4()), external_sales.INCOME_LINK: link, "amount": 1.0}))
    try:
        refused = False
        try:
            run(server.db.retail_sales.insert_one({"id": str(uuid.uuid4()), external_sales.INCOME_LINK: link, "amount": 1.0}))
        except Exception:
            refused = True
        assert refused
    finally:
        run(server.db.retail_sales.delete_many({external_sales.INCOME_LINK: link}))


def test_an_order_from_before_the_app_has_no_income_row_and_moving_that_date_puts_rows_back_in_step():
    prev = run(server.db.settings.find_one({"id": "global"}, {"_id": 0, CUTOFF: 1})) or {}
    run(server.get_settings())
    run(server.db.settings.update_one({"id": "global"}, {"$set": {CUTOFF: _day(-10)}}))
    try:
        early, late = _sale(order_date=_day(-40)), _sale(order_date=_day(-2))
        assert early["counts_as_income"] is False and _rows(early) == []
        assert late["counts_as_income"] is True and len(_rows(late)) == 1
        # The owner later moves the day the app started being used: looking at the orders puts every row right.
        run(server.db.settings.update_one({"id": "global"}, {"$set": {CUTOFF: _day(-60)}}))
        run(server.admin_photo_external_sales(_day(-45), _day(0), OWNER))
        assert [r["amount"] for r in _rows(early)] == [100.0]
        run(server.db.settings.update_one({"id": "global"}, {"$set": {CUTOFF: _day(-1)}}))
        run(server.admin_photo_external_sales(_day(-45), _day(0), OWNER))
        assert _rows(early) == [] and _rows(late) == []
    finally:
        if CUTOFF in prev:
            run(server.db.settings.update_one({"id": "global"}, {"$set": prev}))
        else:
            run(server.db.settings.update_one({"id": "global"}, {"$unset": {CUTOFF: ""}}))


def test_pixieset_income_never_touches_the_register_or_the_sales_tax_tracker():
    today = _day(0)
    register_before = run(server._register_day_summary(today))["totals"]
    listed_before = len(run(server.list_retail_sales(OWNER, start_date=today, end_date=today)))
    sale = _sale(order_date=today, sales_tax=9.0)
    assert len(_rows(sale)) == 1
    assert run(server._register_day_summary(today))["totals"] == register_before, "no register day sees it"
    assert len(run(server.list_retail_sales(OWNER, start_date=today, end_date=today))) == listed_before, "not in the retail sales list"
    tax_rows = run(server.db.retail_sales.count_documents({external_sales.INCOME_LINK: sale["id"], "tax_amount": {"$nin": [0, None]}}))
    assert tax_rows == 0, "its sales tax is on the order only: nothing reaches the Ohio tracker"


def test_a_session_fee_is_on_the_photography_sessions_line():
    day = _day(0)
    week = run(server.weekly_summary(OWNER, ref_date=day))
    before = (week["photography_sessions_total"], week["photography_sessions_count"], week["completed_total"])
    row = {"id": str(uuid.uuid4()), "date": day, "amount": 65.0, "tax_amount": 0.0, "source_kind": "photo_session_fee",
           "payment_method": "check", "description": f"{TAG} fee", "photo_session_key": f"{TAG}-{uuid.uuid4().hex[:6]}"}
    run(server.db.retail_sales.insert_one(dict(row)))
    try:
        week = run(server.weekly_summary(OWNER, ref_date=day))
        tile = next(b for b in week["by_service"] if b["name"] == "Photography Sessions")
        assert round(week["photography_sessions_total"] - before[0], 2) == 65.0 == round(week["completed_total"] - before[2], 2)
        assert week["photography_sessions_count"] - before[1] == 1 and tile["total"] == week["photography_sessions_total"]
        assert run(server.summary_range(OWNER, start_date=day, end_date=day))["photography_sessions_total"] >= 65.0
        assert run(pl_report.build_pl_data(server.db, day, day))["income"]["photography_sessions_total"] >= 65.0
    finally:
        run(server.db.retail_sales.delete_one({"id": row["id"]}))
