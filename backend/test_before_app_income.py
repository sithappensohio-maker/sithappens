"""Income from before the app (domains/finance/before_app.py).

The owner used the app from mid-May; January to mid-May income is entered from
bank / Venmo / PayPal statements. It must:
  - only ever be dated before the "started using the app" day;
  - count as income in Finance (week, range, year), the P&L and the tax estimate,
    on its own line, never as retail, never taxed, never cash;
  - be safe to send twice (statement lines carry an import_key).

Uses 2019 dates so it never meets real data; the cutoff setting is put back after.
"""
import contextlib
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import pl_report
import server
from _test_loop import run

TAG = "TEST_BEFORE_APP"
ADMIN = {"id": f"{TAG}-admin", "role": "admin", "name": "QA", "email": "qa@example.com"}
KIND = server.BEFORE_APP_INCOME_KIND


def teardown_module():
    run(server.db.retail_sales.delete_many({"source_kind": KIND, "description": {"$regex": f"^{TAG}"}}))


@contextlib.contextmanager
def _cutoff(day):
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0, "before_app_income_cutoff": 1})) or {}
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"before_app_income_cutoff": day}}))
    try:
        yield
    finally:
        if "before_app_income_cutoff" in before:
            run(server.db.settings.update_one({"id": "global"}, {"$set": {"before_app_income_cutoff": before["before_app_income_cutoff"]}}))
        else:
            run(server.db.settings.update_one({"id": "global"}, {"$unset": {"before_app_income_cutoff": ""}}))
        run(server.db.retail_sales.delete_many({"source_kind": KIND, "description": {"$regex": f"^{TAG}"}}))


def _entry(day, amount, via="bank", key=None, what="deposit"):
    return {"date": day, "description": f"{TAG} {what}", "amount": amount, "paid_via": via,
            "import_key": key or f"{TAG}-{uuid.uuid4().hex[:8]}"}


def _add(*entries):
    return run(server.admin_add_before_app_income(server.BeforeAppBatchIn(entries=list(entries)), ADMIN))


def _refused(fn):
    with pytest.raises(HTTPException) as e:
        fn()
    return e.value


def _mine():
    return run(server.db.retail_sales.find({"source_kind": KIND, "description": {"$regex": f"^{TAG}"}}, {"_id": 0}).to_list(100))


def test_nothing_can_be_entered_until_the_start_date_is_set():
    run(server.db.settings.update_one({"id": "global"}, {"$unset": {"before_app_income_cutoff": ""}}))
    e = _refused(lambda: _add(_entry("2019-02-01", 100)))
    assert e.status_code == 409 and "started using the app" in e.detail


def test_a_batch_with_any_day_on_or_after_the_start_date_writes_nothing():
    with _cutoff("2019-05-15"):
        e = _refused(lambda: _add(_entry("2019-05-01", 100), _entry("2019-05-15", 50)))
        assert e.status_code == 422 and "2019-05-15" in e.detail
        assert _mine() == []


def test_entries_are_stored_as_untaxed_non_cash_income_with_no_client():
    with _cutoff("2019-05-15"):
        out = _add(_entry("2019-03-04", 250, via="bank"), _entry("2019-03-05", 80, via="venmo"), _entry("2019-03-06", 40, via="paypal"))
        assert out["added"] == 3 and out["total_added"] == 370.0
        rows = {r["paid_via"]: r for r in _mine()}
        assert rows["bank"]["payment_method"] == "other"
        assert rows["venmo"]["payment_method"] == "venmo" and rows["paypal"]["payment_method"] == "paypal"
        for r in rows.values():
            assert r["source_kind"] == KIND and r["tax_amount"] == 0.0 and r["client_id"] is None
            assert r["payment_method"] != "cash"
            assert server._finance_income_category(r) == "before_app"
            assert server._business_revenue_net_of_sales_tax(r) == r["amount"]
            assert server._retail_row_is_system(r) is True   # not editable through the retail-sale form


def test_sending_the_same_statement_lines_again_adds_nothing():
    with _cutoff("2019-05-15"):
        a, b = _entry("2019-04-01", 100, key=f"{TAG}-k1"), _entry("2019-04-02", 60, key=f"{TAG}-k2")
        assert _add(a, b)["added"] == 2
        again = _add(a, b, _entry("2019-04-03", 20, key=f"{TAG}-k3"))
        assert again["added"] == 1 and again["skipped_already_in"] == 2
        assert len(_mine()) == 3
        e = _refused(lambda: _add(_entry("2019-04-04", 5, key=f"{TAG}-dup"), _entry("2019-04-05", 6, key=f"{TAG}-dup")))
        assert e.status_code == 422 and len(_mine()) == 3


def test_the_start_date_cannot_move_onto_or_before_an_entry():
    with _cutoff("2019-05-15"):
        _add(_entry("2019-05-10", 100))
        e = _refused(lambda: run(server.admin_set_before_app_cutoff(server.BeforeAppCutoffIn(cutoff="2019-05-10"), ADMIN)))
        assert e.status_code == 409 and "2019-05-10" in e.detail
        assert run(server.admin_set_before_app_cutoff(server.BeforeAppCutoffIn(cutoff="2019-05-11"), ADMIN))["cutoff"] == "2019-05-11"
        future = server.business_today().replace(year=server.business_today().year + 1).isoformat()
        assert _refused(lambda: run(server.admin_set_before_app_cutoff(server.BeforeAppCutoffIn(cutoff=future), ADMIN))).status_code == 422


def test_an_entry_can_be_corrected_and_removed():
    with _cutoff("2019-05-15"):
        added = _add(_entry("2019-02-01", 100))["entries"][0]
        fixed = run(server.admin_update_before_app_income(added["id"], server.BeforeAppEntryIn(
            date="2019-02-02", description=f"{TAG} fixed", amount=110, paid_via="paypal"), ADMIN))
        assert fixed["amount"] == 110.0 and fixed["date"] == "2019-02-02" and fixed["paid_via"] == "paypal"
        assert _refused(lambda: run(server.admin_update_before_app_income(added["id"], server.BeforeAppEntryIn(
            date="2019-06-01", description=f"{TAG} late", amount=1, paid_via="bank"), ADMIN))).status_code == 422
        assert run(server.admin_delete_before_app_income(added["id"], ADMIN)) == {"ok": True}
        assert _refused(lambda: run(server.admin_delete_before_app_income(added["id"], ADMIN))).status_code == 404


def test_the_list_groups_by_month_and_totals():
    with _cutoff("2019-05-15"):
        _add(_entry("2019-01-10", 100), _entry("2019-01-20", 50), _entry("2019-03-01", 25))
        out = run(server.admin_list_before_app_income(ADMIN))
        mine = [m for m in out["by_month"] if m["month"] in ("2019-01", "2019-03")]
        assert [(m["month"], m["count"], m["total"]) for m in mine] == [("2019-01", 2, 150.0), ("2019-03", 1, 25.0)]
        assert out["cutoff"] == "2019-05-15"


def test_it_counts_as_income_everywhere_on_its_own_line_and_never_as_retail():
    day = "2019-03-06"   # a Wednesday
    with _cutoff("2019-05-15"):
        week0 = run(server.weekly_summary(_=ADMIN, ref_date=day))
        rng0 = run(server._summary_range_data("2019-03-01", "2019-03-31"))
        pl0 = run(pl_report.build_pl_data(server.db, "2019-03-01", "2019-03-31"))
        q0 = run(server.admin_quarterly_tax(_=ADMIN, year=2019))
        _add(_entry(day, 300, via="bank"), _entry(day, 200, via="venmo"))
        week = run(server.weekly_summary(_=ADMIN, ref_date=day))
        rng = run(server._summary_range_data("2019-03-01", "2019-03-31"))
        pl = run(pl_report.build_pl_data(server.db, "2019-03-01", "2019-03-31"))
        q = run(server.admin_quarterly_tax(_=ADMIN, year=2019))

    # Finance week: in the totals, on its own line, not in retail, not taxed.
    assert round(week["net_total"] - week0["net_total"], 2) == 500.0
    assert week["before_app_total"] - week0.get("before_app_total", 0) == 500.0
    line = next(b for b in week["by_service"] if b["name"] == "Income before the app")
    assert line["total"] >= 500.0
    assert week["retail_total"] == week0["retail_total"]
    assert week["sales_tax_collected"] == week0["sales_tax_collected"]
    # Finance range / year view.
    assert round(rng["completed_total"] - rng0["completed_total"], 2) == 500.0
    assert round(rng["before_app_total"] - rng0.get("before_app_total", 0), 2) == 500.0
    assert rng["retail_total"] == rng0["retail_total"]
    # P&L: net income up, its own cash-in bucket, not register retail.
    assert round(pl["income"]["net_total"] - pl0["income"]["net_total"], 2) == 500.0
    assert round(pl["income"]["before_app_total"] - pl0["income"].get("before_app_total", 0), 2) == 500.0
    assert pl["retail"]["total"] == pl0["retail"]["total"]
    cf, cf0 = pl["cash_flow"], pl0["cash_flow"]
    assert round(cf["before_app_in"] - cf0.get("before_app_in", 0), 2) == 500.0
    assert cf["register_cash_in"]["retail_items"] == cf0["register_cash_in"]["retail_items"]
    assert round(cf["total_cash_in"] - cf0["total_cash_in"], 2) == 500.0
    # Tax estimate: profit up by the full amount.
    assert round(float(q["net_profit"]) - float(q0["net_profit"]), 2) == 500.0


def test_it_never_reaches_the_register_the_retail_list_or_the_biggest_sale():
    day = "2019-03-07"
    with _cutoff("2019-05-15"):
        reg0 = run(server._register_day_cash_flow(day))
        big = _add(_entry(day, 987654.32, via="paypal", what="huge deposit"))["entries"][0]
        reg = run(server._register_day_cash_flow(day))
        listed = run(server.list_retail_sales(_=ADMIN, start_date=day, end_date=day))
        biggest = run(server._biggest_single_sale())
    assert reg == reg0, "no register day, drawer or closeout sees it"
    assert big["id"] not in {r["id"] for r in listed}
    assert not biggest or biggest["amount"] != 987654.32
