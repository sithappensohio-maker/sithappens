"""Finance → Bank (domains/finance/bank.py): bring in bank and card rows by
upload (Relay's CSV) or paste (Stripe's activity table), then sort each one.
Business, or the business part of a Split, becomes one normal expense.

Disposable rows use TAG in the account name and payee and are removed after
the module. Dates are in 2027, after START_DATE.
"""
import uuid
from datetime import date

import httpx

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.finance import bank

TAG = "TEST_BANKFEED"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
_closeouts = []

RELAY_HEADER = "Date,Payee,Account #,Transaction Type,Description,Reference,Status,Amount,Currency,Balance"


def _clean():
    run(server.db.bank_transactions.delete_many({"account": {"$regex": f"^{TAG}"}}))
    run(server.db.bank_imports.delete_many({"account": {"$regex": f"^{TAG}"}}))
    run(server.db.bank_import_formats.delete_many({"signature": {"$regex": TAG.lower()}}))
    run(server.db.expenses.delete_many({"description": {"$regex": f"^{TAG}"}}))
    run(server.db.bank_rules.delete_many({"match_lower": {"$regex": TAG.lower()}}))
    for coll in ("payroll_payments", "till_adjustments", "stripe_payouts"):
        run(server.db[coll].delete_many({"id": {"$regex": f"^{TAG}"}}))


def teardown_module():
    _clean()
    run(server.db.users.delete_many({"tag": TAG}))
    run(server.db.daily_closeouts.delete_many({"id": {"$in": _closeouts}}))


def _user(role="admin", **extra):
    u = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "email": f"{uuid.uuid4().hex[:8]}@example.com", "name": "Bank QA",
         "role": role, "active": True, "password_hash": "x", "token_version": 0, "tag": TAG, **extra}
    run(server.db.users.insert_one(dict(u)))
    return u


def _auth(u):
    return {"Authorization": f"Bearer {server.create_access_token(u['id'], u['email'], u['role'], server._token_version(u))}"}


def _acct():
    return f"{TAG} {uuid.uuid4().hex[:6]}"


def _relay(*rows):
    """Relay CSV rows: (date, payee, type, reference, status, amount, balance)."""
    lines = [RELAY_HEADER]
    for d, payee, typ, ref, status, amount, bal in rows:
        lines.append(f'{d},{payee},,{typ},Unknown,"{ref}",{status},{amount},USD,{bal}')
    return "\n".join(lines) + "\n"


def _post(admin, path, **body):
    return run(_http.post(f"/api/admin/bank/{path}", headers=_auth(admin), json=body))


def _txns(admin, account, status=None):
    params = {"account": account, **({"status": status} if status else {})}
    res = run(_http.get("/api/admin/bank/transactions", headers=_auth(admin), params=params))
    assert res.status_code == 200, res.text
    return res.json()["transactions"]


def _decide(admin, txn, **body):
    return run(_http.post(f"/api/admin/bank/transactions/{txn['id']}/decide", headers=_auth(admin), json=body))


def _one_out(admin, amount="-54.59", payee=None, when="01/05/2027"):
    account, payee = _acct(), payee or f"{TAG} Walmart {uuid.uuid4().hex[:4]}"
    res = _post(admin, "import", account=account,
                text=_relay((when, payee, "Spend", "Corporate Card - 4132 (Business Virtual Card)", "SETTLED", amount, "100.00")))
    assert res.status_code == 200, res.text
    return _txns(admin, account)[0]


# ───────────────────────────── reading files and pastes ─────────────────────────────

def test_relay_columns_are_found_by_name():
    m = bank.detect_mapping(RELAY_HEADER.split(","))
    assert m["date"] == 0 and m["payee"] == 1 and m["amount"] == 7 and m["status"] == 6
    assert m["reference"] == 5 and m["balance"] == 9 and m["type"] == 3


def test_amounts_and_dates_in_the_shapes_banks_and_stripe_use():
    assert bank.parse_amount("-$38.42") == -38.42
    assert bank.parse_amount("$213.32") == 213.32
    assert bank.parse_amount("(1,204.50)") == -1204.5
    assert bank.parse_amount("−12.00") == -12.0
    assert bank.parse_amount("Payments balance • USD") is None
    today = date(2027, 1, 10)
    assert bank.parse_date("12/18/2026", today) == "2026-12-18"
    assert bank.parse_date("1/5/27", today) == "2027-01-05"
    assert bank.parse_date("2027-01-03", today) == "2027-01-03"
    assert bank.parse_date("Jan 5", today) == "2027-01-05"
    # Stripe's table shows no year: a month still to come this year is last year's.
    assert bank.parse_date("Dec 18", today) == "2026-12-18"
    assert bank.parse_date("December 18, 2026", today) == "2026-12-18"
    assert bank.parse_date("not a date", today) is None


def test_a_relay_upload_brings_rows_in_once():
    _clean()
    admin, account = _user(), _acct()
    text = _relay(
        ("01/04/2027", f"{TAG} Amazon", "Spend", "Corporate Card - 4132", "SETTLED", "-75.71", "307.70"),
        ("01/03/2027", f"{TAG} Check deposit", "Receive", "Check deposit", "SETTLED", "400.00", "383.41"),
        ("12/30/2026", f"{TAG} Adobe", "Spend", "Corporate Card - 4132", "SETTLED", "-19.99", "-16.59"),
        ("01/05/2027", f"{TAG} OpenAI", "Spend", "Corporate Card - 4132", "PENDING", "-20.00", "287.70"),
    )
    pre = _post(admin, "preview", account=account, text=text)
    assert pre.status_code == 200, pre.text
    c = pre.json()["counts"]
    assert (c["new"], c["before_start"], c["pending"], c["already_in"]) == (2, 1, 1, 0)
    assert run(server.db.bank_transactions.count_documents({"account": account})) == 0   # a preview writes nothing

    first = _post(admin, "import", account=account, text=text, filename="relay.csv")
    assert first.json()["counts"]["new"] == 2
    again = _post(admin, "import", account=account, text=text)
    assert again.json()["counts"]["new"] == 0 and again.json()["counts"]["already_in"] == 2
    rows = _txns(admin, account)
    assert sorted(r["amount"] for r in rows) == [-75.71, 400.0]
    assert all(r["status"] == "unreviewed" for r in rows)


def test_two_identical_charges_the_same_day_both_come_in_and_neither_comes_twice():
    _clean()
    admin, account = _user(), _acct()
    row = ("01/06/2027", f"{TAG} Coffee", "Spend", "Card", "SETTLED", "-5.00", "")
    text = _relay(row, row)
    assert _post(admin, "import", account=account, text=text).json()["counts"]["new"] == 2
    assert _post(admin, "import", account=account, text=text).json()["counts"]["new"] == 0
    assert len(_txns(admin, account)) == 2


def test_rows_pasted_from_stripes_activity_table_come_in():
    _clean()
    admin, account = _user(), _acct()
    paste = ("Amount\tStatus\tType\tDescription\tBalance\tCreated\n"
             f"-$38.42\tPosted\tIssuing transaction\t{TAG} AMAZON MARKETPLACE\tBank account • USD\t2027-01-07\n"
             f"$0.77\tPosted\tReward\t{TAG} Cashback\tBank account • USD\t2027-01-07\n"
             f"$213.32\tPending\tInbound payment\t{TAG} sale\tPayments balance • USD\t2027-01-08\n")
    res = _post(admin, "import", account=account, text=paste)
    assert res.status_code == 200, res.text
    assert res.json()["counts"]["new"] == 2 and res.json()["counts"]["pending"] == 1
    rows = {r["payee"]: r for r in _txns(admin, account)}
    assert rows[f"{TAG} AMAZON MARKETPLACE"]["amount"] == -38.42
    assert rows[f"{TAG} Cashback"]["amount"] == 0.77
    # A row with no description is named by its type.
    nameless = _post(admin, "preview", account=account,
                     text="Amount\tStatus\tType\tDescription\tBalance\tCreated\n$9.00\tPosted\tInbound payment\t\t\t2027-01-09\n")
    assert nameless.json()["sample"][0]["payee"] == "Inbound payment"


def test_an_unknown_layout_asks_for_columns_once_and_then_remembers_them():
    _clean()
    admin, account = _user(), _acct()
    header = f"When {TAG},Who {TAG},How much {TAG}"
    text = f"{header}\n2027-01-09,{TAG} Hardware,-12.50\n"
    pre = _post(admin, "preview", account=account, text=text).json()
    assert pre["ready"] is False and pre["counts"] is None
    assert _post(admin, "import", account=account, text=text).status_code == 400
    res = _post(admin, "import", account=account, text=text, mapping={"date": 0, "payee": 1, "amount": 2})
    assert res.json()["counts"]["new"] == 1
    # Same layout, next upload: no choosing.
    text2 = f"{header}\n2027-01-10,{TAG} Hardware two,-3.00\n"
    pre2 = _post(admin, "preview", account=account, text=text2).json()
    assert pre2["ready"] is True and pre2["counts"]["new"] == 1


# ─────────────────────────────────── sorting ───────────────────────────────────

def test_business_writes_one_expense_with_the_category():
    _clean()
    admin = _user()
    t = _one_out(admin, "-54.59")
    res = _decide(admin, t, decision="business", category="Daycare supplies", note="paper towels")
    assert res.status_code == 200, res.text
    assert res.json()["status"] == "business"
    exp = run(server.db.expenses.find_one({"bank_transaction_id": t["id"]}, {"_id": 0}))
    assert exp["amount"] == 54.59 and exp["category"] == "Daycare supplies" and exp["date"] == "2027-01-05"
    assert exp["payment_method"] == "card" and exp["from_cash_drawer"] is False and exp["source_kind"] == "bank_import"
    assert res.json()["expense_id"] == exp["id"]
    # A second click (or a second tab) cannot log it again.
    again = _decide(admin, t, decision="business", category="Daycare supplies")
    assert again.status_code == 409
    assert run(server.db.expenses.count_documents({"bank_transaction_id": t["id"]})) == 1


def test_a_closed_register_day_does_not_refuse_a_card_purchase():
    _clean()
    admin = _user()
    closed_day = "2027-02-02"
    cid = str(uuid.uuid4())
    _closeouts.append(cid)
    run(server.db.daily_closeouts.insert_one({"id": cid, "date": closed_day, "created_at": f"{closed_day}T20:00:00",
                                              "cash_counted": 0.0, "rollover_cash": 0.0, "status": "closed"}))
    t = _one_out(admin, "-20.00", when="02/02/2027")
    assert _decide(admin, t, decision="business", category="Office supplies").status_code == 200
    assert run(server.db.expenses.count_documents({"bank_transaction_id": t["id"], "date": closed_day})) == 1


def test_split_logs_only_the_business_part():
    _clean()
    admin = _user()
    t = _one_out(admin, "-100.00")
    assert _decide(admin, t, decision="split", business_amount=100.0, category="Other").status_code == 400
    assert _decide(admin, t, decision="split", business_amount=30.0).status_code == 400   # no category
    res = _decide(admin, t, decision="split", business_amount=62.5, category="Dog food / treats")
    assert res.status_code == 200, res.text
    assert (res.json()["business_amount"], res.json()["personal_amount"]) == (62.5, 37.5)
    exp = run(server.db.expenses.find_one({"bank_transaction_id": t["id"]}, {"_id": 0}))
    assert exp["amount"] == 62.5 and "split" in exp["notes"]


def test_personal_transfer_and_already_counted_write_no_expense():
    _clean()
    admin = _user()
    for decision in ("personal", "transfer", "already_counted"):
        t = _one_out(admin, "-9.99")
        res = _decide(admin, t, decision=decision)
        assert res.status_code == 200 and res.json()["status"] == decision
        assert run(server.db.expenses.count_documents({"bank_transaction_id": t["id"]})) == 0


def test_money_in_cannot_be_an_expense():
    _clean()
    admin = _user()
    t = _one_out(admin, "25.00")
    assert _decide(admin, t, decision="business", category="Other").status_code == 400
    assert _decide(admin, t, decision="other_income").json()["status"] == "other_income"
    t2 = _one_out(admin, "-5.00")
    assert _decide(admin, t2, decision="other_income").status_code == 400


def test_undo_removes_the_expense_and_it_can_be_sorted_again():
    _clean()
    admin = _user()
    t = _one_out(admin, "-40.00")
    _decide(admin, t, decision="business", category="Utilities")
    res = run(_http.post(f"/api/admin/bank/transactions/{t['id']}/undo", headers=_auth(admin)))
    assert res.status_code == 200 and res.json()["status"] == "unreviewed"
    assert "expense_id" not in res.json() and "category" not in res.json()
    assert run(server.db.expenses.count_documents({"bank_transaction_id": t["id"]})) == 0
    assert _decide(admin, t, decision="personal").status_code == 200


def test_an_upload_can_be_taken_back_only_while_nothing_in_it_is_sorted():
    _clean()
    admin, account = _user(), _acct()
    text = _relay(("01/11/2027", f"{TAG} A", "Spend", "Card", "SETTLED", "-1.00", ""),
                  ("01/11/2027", f"{TAG} B", "Spend", "Card", "SETTLED", "-2.00", ""))
    imp = _post(admin, "import", account=account, text=text).json()["import_id"]
    t = _txns(admin, account)[0]
    _decide(admin, t, decision="personal")
    assert run(_http.delete(f"/api/admin/bank/imports/{imp}", headers=_auth(admin))).status_code == 409
    run(_http.post(f"/api/admin/bank/transactions/{t['id']}/undo", headers=_auth(admin)))
    res = run(_http.delete(f"/api/admin/bank/imports/{imp}", headers=_auth(admin)))
    assert res.status_code == 200 and res.json()["removed"] == 2
    assert _txns(admin, account) == []


def test_staff_without_finance_access_cannot_see_or_sort():
    _clean()
    admin, trainer = _user(), _user(staff_role="trainer")
    t = _one_out(admin, "-3.00")
    assert run(_http.get("/api/admin/bank/transactions", headers=_auth(trainer))).status_code == 403
    assert _decide(trainer, t, decision="personal").status_code == 403


def test_a_merge_restore_never_puts_a_sorted_row_back_to_unreviewed():
    from domains.backup import rules
    write = rules.merge_update("bank_transactions", {"id": "t1", "payee": "Amazon", "status": "unreviewed"})
    assert write["$set"] == {"id": "t1", "payee": "Amazon"}
    assert write["$setOnInsert"] == {"status": "unreviewed"}


# ─────────────────────────── matching: nothing counted twice ───────────────────────────

def _row(admin, account, *rows):
    """rows: (date mm/dd/yyyy, payee, amount, type)"""
    text = _relay(*[(d, p, typ, "Card" if typ == "Spend" else typ, "SETTLED", amt, "") for d, p, amt, typ in rows])
    assert _post(admin, "import", account=account, text=text).status_code == 200
    return {t["payee"]: t for t in _txns(admin, account)}


def _expense(day, amount, **extra):
    doc = {"id": f"{TAG}-exp-{uuid.uuid4().hex[:6]}", "date": day, "description": f"{TAG} Electric", "amount": amount,
           "category": "Utilities", "payment_method": "transfer", "from_cash_drawer": False, **extra}
    run(server.db.expenses.insert_one(dict(doc)))
    return doc


def test_a_bill_already_paid_is_offered_as_already_counted_and_matched_once():
    _clean()
    admin, account = _user(), _acct()
    exp = _expense("2027-01-04", 88.12, bill_id="bill-x")
    rows = _row(admin, account, ("01/06/2027", f"{TAG} Power Co", "-88.12", "Spend"),
                ("01/07/2027", f"{TAG} Power Co again", "-88.12", "Spend"))
    first, second = rows[f"{TAG} Power Co"], rows[f"{TAG} Power Co again"]
    # One record, two look-alike rows: only the closer one is offered it.
    assert first["suggestion"] == {"decision": "already_counted", "match_key": f"expense:{exp['id']}",
                                   "label": f"Bill paid: {TAG} Electric (Utilities)"}
    assert "suggestion" not in second
    res = _decide(admin, first, decision="already_counted", match_key=f"expense:{exp['id']}")
    assert res.status_code == 200, res.text
    assert res.json()["match_label"].startswith("Bill paid")
    # The other row cannot take the same record.
    assert _decide(admin, second, decision="already_counted", match_key=f"expense:{exp['id']}").status_code == 409
    assert run(server.db.expenses.count_documents({"description": f"{TAG} Electric"})) == 1   # nothing added


def test_cash_drawer_and_bank_made_expenses_are_never_offered():
    _clean()
    admin, account = _user(), _acct()
    _expense("2027-01-04", 12.34, from_cash_drawer=True)
    _expense("2027-01-04", 12.34, source_kind="bank_import", bank_transaction_id="x")
    rows = _row(admin, account, ("01/04/2027", f"{TAG} Shop", "-12.34", "Spend"))
    assert "suggestion" not in rows[f"{TAG} Shop"]


def test_staff_pay_cash_deposits_and_stripe_payouts_are_recognised():
    _clean()
    admin, account = _user(), _acct()
    run(server.db.payroll_payments.insert_one({"id": f"{TAG}-pay", "paid_on": "2027-01-08", "name": "Sam",
                                               "amount": 500.0, "handed_over": 431.75, "from_cash_drawer": False}))
    run(server.db.till_adjustments.insert_one({"id": f"{TAG}-till", "date": "2027-01-08", "amount": 300.0,
                                               "adjustment_type": "bank_deposit", "direction": "remove"}))
    run(server.db.stripe_payouts.insert_one({"id": f"{TAG}-po", "arrival_date": "2027-01-09", "amount": 812.4, "status": "paid"}))
    rows = _row(admin, account, ("01/08/2027", f"{TAG} Sam", "-431.75", "Spend"),
                ("01/09/2027", f"{TAG} Deposit", "300.00", "Receive"),
                ("01/09/2027", f"{TAG} STRIPE", "812.40", "Receive"))
    assert rows[f"{TAG} Sam"]["suggestion"]["label"] == "Staff pay to Sam (Payday)"
    assert rows[f"{TAG} Deposit"]["suggestion"]["decision"] == "transfer"
    assert rows[f"{TAG} STRIPE"]["suggestion"]["match_key"] == f"payout:{TAG}-po"
    # Accepting with the wrong decision is refused.
    assert _decide(admin, rows[f"{TAG} Deposit"], decision="already_counted", match_key=f"till:{TAG}-till").status_code == 409
    assert _decide(admin, rows[f"{TAG} Deposit"], decision="transfer", match_key=f"till:{TAG}-till").status_code == 200


def test_money_moved_between_two_accounts_is_one_transfer_both_ways():
    _clean()
    admin, relay, stripe = _user(), _acct(), _acct()
    out = _row(admin, relay, ("01/10/2027", f"{TAG} To Stripe", "-150.00", "Spend"))[f"{TAG} To Stripe"]
    inn = _row(admin, stripe, ("01/11/2027", f"{TAG} From Relay", "150.00", "Receive"))[f"{TAG} From Relay"]
    out = _txns(admin, relay)[0]
    assert out["suggestion"]["decision"] == "transfer" and out["suggestion"]["match_key"] == f"bank:{inn['id']}"
    assert _decide(admin, out, **{k: out["suggestion"][k] for k in ("decision", "match_key")}).status_code == 200
    other = _txns(admin, stripe)[0]
    assert other["status"] == "transfer" and other["match_key"] == f"bank:{out['id']}"
    # Undo one half: both go back to sort.
    assert run(_http.post(f"/api/admin/bank/transactions/{out['id']}/undo", headers=_auth(admin))).status_code == 200
    assert _txns(admin, stripe)[0]["status"] == "unreviewed" and "match_key" not in _txns(admin, stripe)[0]


def test_stripe_or_venmo_money_in_with_no_record_still_gets_a_hint():
    rows = [{"id": "a", "date": "2027-01-05", "amount": 213.32, "payee": "", "type": "Inbound payment", "status": "unreviewed"},
            {"id": "b", "date": "2027-01-05", "amount": 40.0, "payee": "Venmo", "status": "unreviewed"},
            {"id": "c", "date": "2027-01-05", "amount": -40.0, "payee": "Venmo", "status": "unreviewed"}]
    hints = bank.suggest(rows, [], set(), [])
    assert hints["a"]["decision"] == "already_counted" and hints["a"]["match_key"] is None
    assert hints["b"]["decision"] == "already_counted"
    assert "c" not in hints   # money out to Venmo could be anything


def test_a_match_already_taken_is_not_offered_again():
    rows = [{"id": "r", "date": "2027-01-05", "amount": -10.0, "status": "unreviewed"}]
    cands = [{"key": "expense:e1", "amount": -10.0, "date": "2027-01-05", "decision": "already_counted", "label": "x"}]
    assert "r" in bank.suggest(rows, cands, set(), [])
    assert "r" not in bank.suggest(rows, cands, {"expense:e1"}, [])


# ─────────────────────────────────── rules ───────────────────────────────────

def _rule(admin, **body):
    return run(_http.post("/api/admin/bank/rules", headers=_auth(admin), json=body))


def test_remember_saves_a_rule_and_sorts_the_ones_waiting():
    _clean()
    admin, account = _user(), _acct()
    store = f"{TAG} tractor supply {uuid.uuid4().hex[:4]}"
    rows = _row(admin, account, ("01/12/2027", f"{store} #123", "-40.00", "Spend"),
                ("01/13/2027", f"{store} #456", "-22.50", "Spend"),
                ("01/13/2027", f"{store} #789", "15.00", "Receive"))   # money in: a business rule never touches it
    first = rows[f"{store} #123"]
    res = _decide(admin, first, decision="business", category="Dog food / treats", remember=store)
    assert res.status_code == 200, res.text
    assert res.json()["rule_applied"] == 1
    after = {t["payee"]: t for t in _txns(admin, account)}
    second = after[f"{store} #456"]
    assert second["status"] == "business" and second["category"] == "Dog food / treats"
    assert second["rule_label"] == f'Rule: "{store}" → Business · Dog food / treats'
    assert run(server.db.expenses.count_documents({"bank_transaction_id": second["id"], "amount": 22.5})) == 1
    assert after[f"{store} #789"]["status"] == "unreviewed"


def test_a_new_upload_is_sorted_by_the_rules_but_never_over_a_match():
    _clean()
    admin, account = _user(), _acct()
    store = f"{TAG} netflix {uuid.uuid4().hex[:4]}"
    assert _rule(admin, match=store, direction="out", decision="personal").status_code == 200
    exp = _expense("2027-01-14", 15.49)   # this one is a bill already logged: the match wins
    res = _post(admin, "import", account=account, text=_relay(
        ("01/14/2027", store, "Spend", "Card", "SETTLED", "-15.49", ""),
        ("01/15/2027", f"{store} again", "Spend", "Card", "SETTLED", "-9.99", "")))
    assert res.json()["counts"]["sorted_by_rule"] == 1
    rows = {t["payee"]: t for t in _txns(admin, account)}
    assert rows[f"{store} again"]["status"] == "personal"
    assert rows[store]["status"] == "unreviewed"
    assert rows[store]["suggestion"]["match_key"] == f"expense:{exp['id']}"


def test_the_most_specific_rule_wins():
    _clean()
    admin, account = _user(), _acct()
    tag = f"{TAG} amazon {uuid.uuid4().hex[:4]}"
    _rule(admin, match=f"{tag} web services", direction="out", decision="business", category="Software / apps")
    _rule(admin, match=tag, direction="out", decision="personal")   # newer and broader: must not take over AWS
    _post(admin, "import", account=account, text=_relay(
        ("01/16/2027", f"{tag} web services", "Spend", "Card", "SETTLED", "-30.00", ""),
        ("01/16/2027", f"{tag} marketplace", "Spend", "Card", "SETTLED", "-12.00", "")))
    rows = {t["payee"]: t for t in _txns(admin, account)}
    assert rows[f"{tag} web services"]["status"] == "business"
    assert rows[f"{tag} marketplace"]["status"] == "personal"


def test_rules_that_cannot_work_are_refused():
    _clean()
    admin = _user()
    t = _one_out(admin, "-60.00")
    assert _decide(admin, t, decision="split", business_amount=20.0, category="Other", remember="anything").status_code == 400
    assert _txns(admin, t["account"])[0]["status"] == "unreviewed"   # nothing sorted on a refusal
    assert _rule(admin, match=f"{TAG} x", direction="out", decision="business").status_code == 400   # no category
    assert _rule(admin, match=f"{TAG} x", direction="out", decision="other_income").status_code == 400
    assert _rule(admin, match=f"{TAG} x", direction="in", decision="business", category="Other").status_code == 400


def test_deleting_a_rule_keeps_what_it_sorted_and_undo_clears_the_rule_mark():
    _clean()
    admin, account = _user(), _acct()
    store = f"{TAG} spotify {uuid.uuid4().hex[:4]}"
    rule = _rule(admin, match=store, direction="out", decision="personal").json()["rule"]
    _post(admin, "import", account=account, text=_relay(("01/17/2027", store, "Spend", "Card", "SETTLED", "-11.99", "")))
    t = _txns(admin, account)[0]
    assert t["status"] == "personal" and t["rule_id"] == rule["id"]
    assert run(_http.delete(f"/api/admin/bank/rules/{rule['id']}", headers=_auth(admin))).status_code == 200
    assert _txns(admin, account)[0]["status"] == "personal"
    undone = run(_http.post(f"/api/admin/bank/transactions/{t['id']}/undo", headers=_auth(admin))).json()
    assert undone["status"] == "unreviewed" and "rule_id" not in undone and "rule_label" not in undone


def test_rule_text_matching():
    rule = {"match": "walmart", "direction": "out", "account": ""}
    assert bank.rule_matches(rule, {"payee": "WALMART #1234", "amount": -5})
    assert not bank.rule_matches(rule, {"payee": "WALMART #1234", "amount": 5})
    assert not bank.rule_matches({**rule, "account": "Relay"}, {"payee": "Walmart", "amount": -5, "account": "Stripe"})


# ─────────────────── owner money and other income in the reports ───────────────────

def test_owner_money_and_other_income_are_reported_beside_profit_never_in_it():
    import pl_report
    _clean()
    admin, account = _user(), _acct()
    start, end = "2031-03-01", "2031-03-31"
    rows = _row(admin, account,
                ("03/02/2031", f"{TAG} Netflix", "-15.00", "Spend"),        # personal → draw 15
                ("03/03/2031", f"{TAG} Amazon", "-100.00", "Spend"),        # split 60 business / 40 personal
                ("03/04/2031", f"{TAG} From me", "500.00", "Receive"),      # owner puts money in
                ("03/05/2031", f"{TAG} Interest", "1.25", "Receive"),       # other income
                ("03/06/2031", f"{TAG} Cashback", "0.77", "Receive"),       # other income
                ("03/07/2031", f"{TAG} Unknown", "-9.00", "Spend"))         # left unsorted
    before = run(pl_report.build_pl_data(server.db, start, end))
    _decide(admin, rows[f"{TAG} Netflix"], decision="personal")
    _decide(admin, rows[f"{TAG} Amazon"], decision="split", business_amount=60.0, category="Other")
    _decide(admin, rows[f"{TAG} From me"], decision="personal")
    _decide(admin, rows[f"{TAG} Interest"], decision="other_income")
    _decide(admin, rows[f"{TAG} Cashback"], decision="other_income")

    s = run(_http.get("/api/admin/bank/summary", headers=_auth(admin),
                      params={"start_date": start, "end_date": end})).json()
    assert (s["owner_draw"], s["owner_contributions"], s["other_income"]) == (55.0, 500.0, 2.02)
    assert (s["unsorted_count"], s["unsorted_total"]) == (1, 9.0)

    after = run(pl_report.build_pl_data(server.db, start, end))
    assert after["bank"]["owner_draw"] == 55.0 and after["bank"]["other_income"] == 2.02
    # Only the $60 business part of the split is an expense; draw, contributions and other income move nothing else.
    assert after["income"]["net_total"] == before["income"]["net_total"]
    assert round(after["expenses"]["total"] - before["expenses"]["total"], 2) == 60.0
    assert round(before["net"] - after["net"], 2) == 60.0
    pdf = pl_report.render_pl_pdf(after)
    assert pdf[:4] == b"%PDF" and len(pdf) > len(pl_report.render_pl_pdf(before)) - 2000
