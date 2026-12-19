"""Monthly Profit & Loss report generator for Sit Happens.

Builds a JSON snapshot first (`build_pl_data`) so the same data can power
both the JSON preview endpoint and the PDF render. PDF is rendered with
ReportLab — no external binaries needed.

Employee/staff hours calculation:
    For each day we look at every completed booking with real check-in
    and check-out timestamps. The "operating window" for that day is
    (earliest check-in → latest check-out) — that's the shift length one
    employee covered. Summing those daily windows across the period gives
    a true labor-hours estimate.

    Boarding gets a separate fixed estimate (overnight care) since it spans
    multiple days and would otherwise inflate the daycare/training window.
"""
from __future__ import annotations

import io
import logging
from collections import defaultdict
from datetime import date, datetime
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

# Hours per night for boarding (overnight rounds, not a continuous shift)
BOARDING_HOURS_PER_NIGHT = 4


async def _booking_rows_anywhere(db, query: Dict[str, Any], projection: Dict[str, Any], *, limit: int = 50000) -> List[Dict[str, Any]]:
    """Read hot bookings plus bookings_archive for reports so old tax/history
    records do not disappear after the archive job moves them out of `bookings`.
    Active rows win if a duplicate id exists.
    """
    rows = await db.bookings.find(query, projection).to_list(limit)
    try:
        archived = await db.bookings_archive.find(query, projection).to_list(limit)
    except Exception:
        archived = []
    seen = {r.get("id") for r in rows if r.get("id")}
    for r in archived:
        rid = r.get("id")
        if rid and rid in seen:
            continue
        rows.append(r)
        if rid:
            seen.add(rid)
    return rows[:limit]


def _fmt_money(n: float) -> str:
    return f"${n:,.2f}" if n >= 0 else f"-${abs(n):,.2f}"


def _fmt_date(iso: str) -> str:
    try:
        return datetime.strptime(iso, "%Y-%m-%d").strftime("%b %-d, %Y")
    except Exception:
        return iso



def _parse_iso(s: Optional[str]) -> Optional[datetime]:
    """Parse an ISO 8601 timestamp tolerantly (with or without Z suffix)."""
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def _booking_nights(b: dict) -> int:
    """Boarding span — count nights between date and end_date (inclusive of start)."""
    if b.get("service_type") != "boarding":
        return 1
    start = b.get("date")
    end = b.get("end_date") or start
    if not start:
        return 1
    try:
        d1 = datetime.strptime(start, "%Y-%m-%d").date()
        d2 = datetime.strptime(end, "%Y-%m-%d").date()
        return max((d2 - d1).days, 1)
    except Exception:
        return 1


async def _compute_payroll_for_range(db, start_date: str, end_date: str) -> Dict[str, Any]:
    """Compute real payroll cost (gross + employer burden) for clocked-in
    employees in the window. Mirrors `/api/admin/today-pnl` so the PDF and the
    in-app tile reconcile. Returns a payroll block ready to embed in the P&L
    JSON / PDF, plus per-employee breakdown for the PDF table.

    Pulls payroll tax settings from `db.settings` (id=`payroll_tax`) so the
    rates configured under Admin → Payroll-tax flow through to this report.
    """
    # Lazy import to avoid a circular dependency at module load time.
    from server import (  # type: ignore
        _business_day_utc_bounds,
        _business_range_utc_bounds,
        _compute_payroll_tax_on_gross,
        _get_owner_user_ids,
        _get_payroll_tax_settings,
    )
    from domains.staff.pay_rate import pay_by_user   # each shift at the rate it was worked at (audit #24)

    tax = await _get_payroll_tax_settings()
    # A sole proprietor's own hours are a draw out of profit, not payroll (audit #19).
    owner_ids = await _get_owner_user_ids()

    # Step 4B-7 — labor is windowed by America/New_York business days (the
    # same bounds revenue uses), never naive UTC prefixes, so an Ohio
    # evening shift stays on the day it was worked.
    labor_start, labor_end = _business_range_utc_bounds(start_date, end_date)
    period_entries = [e for e in await db.time_clock_entries.find(
        {"clock_in_at": {"$gte": labor_start, "$lt": labor_end},
         "clock_out_at": {"$ne": None, "$exists": True}},
        {"_id": 0, "user_id": 1, "hours": 1, "pay_rate": 1},
    ).to_list(50000) if e["user_id"] not in owner_ids]

    uids = list({e["user_id"] for e in period_entries})
    if not uids:
        return {
            "total_hours": 0.0,
            "gross": 0.0,
            "employer_burden": 0.0,
            "total_cost": 0.0,
            "per_employee": [],
            "entry_count": 0,
        }

    rate_users = await db.users.find(
        {"id": {"$in": uids}},
        {"_id": 0, "id": 1, "hourly_rate": 1, "name": 1, "display_name": 1},
    ).to_list(500)
    rate_map = {u["id"]: u for u in rate_users}

    # YTD pre-period hours per user — required so wage caps (FICA / FUTA /
    # SUTA) are respected. Without this an employee who hit the SS cap in
    # February would still get billed for SS for the whole year.
    try:
        end_year = datetime.strptime(end_date, "%Y-%m-%d").year
    except Exception:
        end_year = date.today().year
    ytd_start = f"{end_year}-01-01"
    pre_entries = [e for e in await db.time_clock_entries.find(
        {"clock_in_at": {"$gte": _business_day_utc_bounds(ytd_start)[0], "$lt": labor_start},
         "clock_out_at": {"$ne": None, "$exists": True},
         "user_id": {"$in": uids}},
        {"_id": 0, "user_id": 1, "hours": 1, "pay_rate": 1},
    ).to_list(100000) if e["user_id"] not in owner_ids]
    live_rates = {uid: float(u.get("hourly_rate") or 0) for uid, u in rate_map.items()}
    pre_gross = pay_by_user(pre_entries, live_rates, round_result=False)
    period_gross = pay_by_user(period_entries, live_rates, round_result=False)

    period_hours: Dict[str, float] = defaultdict(float)
    for e in period_entries:
        period_hours[e["user_id"]] += float(e.get("hours") or 0)

    per_employee: List[Dict[str, Any]] = []
    total_hours = 0.0
    total_gross = 0.0
    total_burden = 0.0
    for uid, hrs in period_hours.items():
        u = rate_map.get(uid, {})
        rate = float(u.get("hourly_rate") or 0)
        gross_for_user = period_gross.get(uid, 0.0)
        c = _compute_payroll_tax_on_gross(round(gross_for_user, 2), pre_gross.get(uid, 0.0), tax)
        per_employee.append({
            "user_id": uid,
            "name": u.get("display_name") or u.get("name") or "Unknown",
            "hours": round(hrs, 2),
            # the effective rate: the blend when the period's shifts were paid at different rates
            "rate": round((gross_for_user / hrs) if hrs else rate, 2),
            "gross": c["gross"],
            "employer_burden": c["employer_burden"],
            "total_cost": c["total_cost"],
        })
        total_hours += hrs
        total_gross += c["gross"]
        total_burden += c["employer_burden"]

    per_employee.sort(key=lambda x: -x["total_cost"])
    return {
        "total_hours": round(total_hours, 1),
        "gross": round(total_gross, 2),
        "employer_burden": round(total_burden, 2),
        "total_cost": round(total_gross + total_burden, 2),
        "per_employee": per_employee,
        "entry_count": len(period_entries),
    }


def _cash_received_on_row(row: dict) -> float:
    """What a retail row actually put in the till — the one rule lives with
    the gift cards, so every "cash collected" figure agrees (audit #72)."""
    from domains.gift_cards.services import cash_received_on_row
    return cash_received_on_row(row)


async def build_pl_data(db, start_date: str, end_date: str) -> Dict[str, Any]:
    """Build the full Profit & Loss dataset for a date range."""
    bookings = await _booking_rows_anywhere(
        db,
        {"date": {"$gte": start_date, "$lte": end_date}},
        {"_id": 0},
        limit=50000,
    )
    expenses = await db.expenses.find(
        {"date": {"$gte": start_date, "$lte": end_date}},
        {"_id": 0},
    ).to_list(20000)
    retail_sales = await db.retail_sales.find(
        {"date": {"$gte": start_date, "$lte": end_date}},
        {"_id": 0},
    ).to_list(20000)

    # Sprint 110eg — Universal cash-basis: money only counts at point of
    # sale, never at credit redemption. server.py's `_cash_revenue` (imported
    # below — this module used to keep a copy) gives a credit-paid booking
    # only the cash slice ABOVE its credit_value, and nothing a gift card
    # paid. Pure credit burns return $0 — the original pack sale already
    # wrote a retail_sales row.
    program_lots = await db.credit_lots.find(
        {"$or": [
            {"pack_kind": "training_program"},
            {"recognize_at_sale": True},
        ]},
        {"_id": 0, "id": 1},
    ).to_list(20000)
    program_lot_ids = {lot["id"] for lot in program_lots}

    def _is_program_redemption(b: dict) -> bool:
        if b.get("is_prepaid_program_session"):
            return True
        if b.get("payment_method") != "credits":
            return False
        for lid in (b.get("credit_lot_ids") or []):
            if lid in program_lot_ids:
                return True
        return False

    # `bookings`/`completed` stay UNFILTERED by _is_program_redemption — a
    # training-program session a dog actually attended is a real visit and
    # real staff-hours, whether or not any new cash changed hands that day.
    # Bug fix (owner report 2026-11-03): this used to remove those bookings
    # from the pool entirely, which didn't just zero their dollars (the
    # correct, intended behavior — `_cash_revenue` already returns $0 for a
    # pure credit redemption, since the pack sale recognized that revenue
    # already) but also deleted the VISIT — so a dog that came in for a
    # prepaid training session vanished from top_dogs/completed_count/staff-
    # hours as if it never happened. `_is_program_redemption` is kept only
    # for the narrower `collection_events` filter below, which guards
    # REVENUE (not visit counts) and is unaffected by this fix.
    window_rows = bookings

    # ── Income totals — Step 4B-8: booking REVENUE is attributed to the
    # America/New_York business date the money was collected (matching the
    # register), via the shared _booking_collection_events helper. The
    # service-date booking list still drives the operational figures below
    # (unpaid balances, visit counts, staff-hours estimates).
    # RH1 — the same canonical booking-revenue helpers Finance and Schedule C
    # use: collected cash minus its proportional slice of collected sales tax.
    from server import (  # lazy — avoids import cycle
        _cash_revenue,  # the one rule (it knows what a gift card paid — audit #19)
        _booking_collection_events,
        _business_revenue_from_booking_event,
        _booking_event_tax_slice,
        _business_revenue_net_of_sales_tax,
        _sales_tax_collected_on_row,
        _finance_income_category,
    )
    collection_events = await _booking_collection_events(start_date, end_date)
    collection_events = [   # a program session's events are only cash taken on top of it (add-ons) — audit #38
        ev for ev in collection_events
        if not _is_program_redemption(ev.get("booking") or {}) or (ev.get("booking") or {}).get("is_prepaid_program_session")
    ]

    completed = [b for b in bookings if b.get("status") == "completed"]
    # Outstanding is the shared window figure (the weekly Unpaid tile reads the
    # same helper): each bill's LIVE balance, the rule as Today's amount due and
    # Action Required (audit #18). Client account balances are not included.
    from domains.operations import end_of_day  # lazy — same reason as the server imports below
    unpaid_total = round(await end_of_day.window_owed(window_rows), 2)

    completed_total = round(
        sum(_business_revenue_from_booking_event(ev) for ev in collection_events), 2)
    booking_sales_tax_collected = round(
        sum(_booking_event_tax_slice(ev) for ev in collection_events), 2)
    paid_total = completed_total

    # ── Daily revenue (collection events + retail sales), business revenue only
    by_day_map: Dict[str, float] = defaultdict(float)
    for ev in collection_events:
        by_day_map[ev["date"]] += _business_revenue_from_booking_event(ev)
    for r in retail_sales:
        if r.get("date"):
            by_day_map[r["date"]] += _business_revenue_net_of_sales_tax(r)
    by_day = [{"date": d, "total": round(v, 2)} for d, v in sorted(by_day_map.items())]

    # ── Income by service (collected)
    by_service_map: Dict[str, Dict[str, Any]] = {}
    for ev in collection_events:
        b = ev.get("booking") or {}
        cash = float(ev["amount"])
        if cash <= 0:
            continue
        key = b.get("service_name") or b.get("service_type") or "Other"
        s = by_service_map.setdefault(key, {"name": key, "count": 0, "total": 0.0})
        s["count"] += 1
        s["total"] = round(s["total"] + cash, 2)
    by_service = sorted(by_service_map.values(), key=lambda x: -x["total"])

    # ── Top 5 clients by collected revenue.
    # Bug fix (owner report 2026-11-03): this used to count COLLECTION
    # EVENTS, not visits — a client who always pays via a prepaid credit
    # pack (no cash collected at checkout) showed 0 visits / $0 here and
    # could vanish from the ranking entirely, even with a dozen real
    # visits, while top_dogs (below) counted the same visits correctly.
    # Now sourced from the same `completed` pool and `_cash_revenue` rule
    # as by_dog_map, so "visits" means the same thing on both cards, and a
    # booking paid in two installments (previously two collection events,
    # i.e. two "visits") counts once, correctly.
    by_client_map: Dict[str, Dict[str, Any]] = {}
    for b in completed:
        cid = b.get("bill_to_client_id") or b.get("client_id")  # the family that paid (friends & family: the payer)
        if not cid:
            continue
        name = b.get("bill_to_client_name") or b.get("client_name") or "Unknown"
        c = by_client_map.setdefault(cid, {"client_id": cid, "name": name, "visits": 0, "total": 0.0})
        c["visits"] += 1
        c["total"] = round(c["total"] + _cash_revenue(b), 2)
    top_clients = sorted(by_client_map.values(), key=lambda x: -x["total"])[:5]

    # ── Per-dog visit counts (operational — actual completed visits by
    # service date, dollars from those visits' cash basis; unchanged rule)
    by_dog_map: Dict[str, Dict[str, Any]] = {}
    for b in completed:
        did = b.get("dog_id")
        if not did:
            continue
        dname = b.get("dog_name") or "Unknown"
        d = by_dog_map.setdefault(did, {"dog_id": did, "name": dname, "visits": 0, "total": 0.0})
        d["visits"] += 1
        d["total"] = round(d["total"] + _cash_revenue(b), 2)
    top_dogs = sorted(by_dog_map.values(), key=lambda x: -x["visits"])[:10]

    # ── Staff hours estimate
    # New logic (Sprint 91 fix):
    #   1) Daycare/training/grooming/photography share the same "shift window".
    #      For each day, find earliest check-in and latest check-out across
    #      all bookings on that date. Shift hours = max(checkout) - min(checkin).
    #      One employee covering all dogs on Monday from 7am to 6pm = 11 hours,
    #      not (11h × number_of_dogs).
    #   2) Boarding gets a fixed 4 hr / night allowance (overnight rounds).
    daily_windows: Dict[str, Dict[str, Optional[datetime]]] = {}  # date -> {min_in, max_out}
    boarding_hours_total = 0.0
    untimed_bookings = 0  # completed bookings missing check-in/check-out times
    for b in completed:
        svc = b.get("service_type", "other")
        if svc == "boarding":
            boarding_hours_total += BOARDING_HOURS_PER_NIGHT * _booking_nights(b)
            continue
        ci = _parse_iso(b.get("checked_in_at"))
        co = _parse_iso(b.get("checked_out_at"))
        if not ci or not co:
            untimed_bookings += 1
            continue
        day = b.get("date") or ci.date().isoformat()
        slot = daily_windows.setdefault(day, {"min_in": None, "max_out": None})
        if slot["min_in"] is None or ci < slot["min_in"]:
            slot["min_in"] = ci
        if slot["max_out"] is None or co > slot["max_out"]:
            slot["max_out"] = co

    shift_hours_total = 0.0
    daily_shifts: List[Dict[str, Any]] = []
    for day, w in sorted(daily_windows.items()):
        if not (w["min_in"] and w["max_out"] and w["max_out"] > w["min_in"]):
            continue
        hours = (w["max_out"] - w["min_in"]).total_seconds() / 3600.0
        shift_hours_total += hours
        daily_shifts.append({
            "date": day,
            "first_in": w["min_in"].isoformat(),
            "last_out": w["max_out"].isoformat(),
            "hours": round(hours, 2),
        })
    shift_hours_total = round(shift_hours_total, 1)
    boarding_hours_total = round(boarding_hours_total, 1)
    staff_hours_total = round(shift_hours_total + boarding_hours_total, 1)

    # ── Actual payroll cost from clocked-in time_clock_entries.
    # Mirrors the math used by /api/admin/today-pnl so the P&L PDF and the
    # in-app Income tile agree on "true labor cost" (gross wages + employer
    # taxes/burden). Sprint 110ai.
    payroll = await _compute_payroll_for_range(db, start_date, end_date)

    # ── Expenses
    expenses_total = round(sum(float(e.get("amount") or 0) for e in expenses), 2)
    exp_by_cat_map: Dict[str, Dict[str, Any]] = {}
    for e in expenses:
        cat = (e.get("category") or "Uncategorized").strip() or "Uncategorized"
        c = exp_by_cat_map.setdefault(cat, {"name": cat, "count": 0, "total": 0.0})
        c["count"] += 1
        c["total"] = round(c["total"] + float(e.get("amount") or 0), 2)
    expenses_by_category = sorted(exp_by_cat_map.values(), key=lambda x: -x["total"])

    # ── Retail sales aggregations.
    # Sprint 110cb — split training-program sales out of "Retail" so the
    # operator can see Training Revenue as its own line on the P&L (it's
    # services revenue, not merchandise revenue).
    # Step 4B-5 — classify through the ONE canonical Finance taxonomy so the
    # P&L's "Retail" means merchandise, not "everything that touched
    # retail_sales" (invoice/tab payments, packs, refunds, voids…).
    # Classification only: net/profit math below sums ALL rows regardless of
    # category, so every dollar total is unchanged.
    # RH1 — the SAME canonical helpers Finance and Schedule C use, so the
    # P&L can never report different business revenue than the other
    # surfaces. Collected sales tax is a pass-through liability and is
    # excluded from every revenue figure below; it is reported separately.
    pl_cat_rows: Dict[str, list] = {}
    for r in retail_sales:
        pl_cat_rows.setdefault(_finance_income_category(r), []).append(r)
    retail_only = pl_cat_rows.get("retail", [])
    training_rows = pl_cat_rows.get("training_programs", [])

    def _pl_cat_total(rows: list) -> float:
        return round(sum(_business_revenue_net_of_sales_tax(r) for r in rows), 2)

    retail_total = _pl_cat_total(retail_only)
    training_revenue_total = _pl_cat_total(training_rows)
    credit_pack_sales_total = _pl_cat_total(pl_cat_rows.get("credit_packs", []))
    payment_plans_total = _pl_cat_total(pl_cat_rows.get("payment_plans", []))
    account_payments_total = _pl_cat_total(pl_cat_rows.get("account_payments", []))
    video_sessions_total = _pl_cat_total(pl_cat_rows.get("video_sessions", []))
    # Photography: session fees, and Pixieset sales recorded as income (domains/photography).
    photography_sessions_total = _pl_cat_total(pl_cat_rows.get("photography_sessions", []))
    photography_products_total = _pl_cat_total(pl_cat_rows.get("photography_products", []))
    # Income from before the app (domains/finance/before_app.py): its own line, never retail.
    before_app_rows = pl_cat_rows.get("before_app", [])
    before_app_total = _pl_cat_total(before_app_rows)
    retail_all_net = _pl_cat_total(retail_sales)
    sales_tax_collected_total = round(
        sum(_sales_tax_collected_on_row(r) for r in retail_sales), 2)
    retail_by_cat_map: Dict[str, Dict[str, Any]] = {}
    for r in retail_only:
        cat = (r.get("category") or "Retail").strip() or "Retail"
        c = retail_by_cat_map.setdefault(cat, {"name": cat, "count": 0, "total": 0.0})
        c["count"] += 1
        c["total"] = round(c["total"] + _business_revenue_net_of_sales_tax(r), 2)
    retail_by_category = sorted(retail_by_cat_map.values(), key=lambda x: -x["total"])
    training_by_program_map: Dict[str, Dict[str, Any]] = {}
    for r in training_rows:
        # Strip the "Training Program · " prefix from description for a clean program name
        desc = r.get("description") or ""
        prog_name = desc.replace("Training Program · ", "").strip() or "Training Program"
        b = training_by_program_map.setdefault(prog_name, {"name": prog_name, "count": 0, "total": 0.0})
        b["count"] += 1
        b["total"] = round(b["total"] + _business_revenue_net_of_sales_tax(r), 2)  # adds up to the total (audit #72)
    training_by_program = sorted(training_by_program_map.values(), key=lambda x: -x["total"])

    # ── Year-to-date totals (Jan 1 of end_date's year through end_date)
    try:
        end_year = datetime.strptime(end_date, "%Y-%m-%d").year
        ytd_start = f"{end_year}-01-01"
        ytd_bookings = await _booking_rows_anywhere(
            db,
            {"date": {"$gte": ytd_start, "$lte": end_date}, "status": "completed"},
            {"_id": 0, "actual_price": 1, "amount_paid": 1, "payment_status": 1, "credit_value": 1, "credit_covered_value": 1, "date": 1, "payment_method": 1, "credit_lot_ids": 1, "is_prepaid_program_session": 1},
            limit=50000,
        )
        # Sprint 110cj — drop training-program redemptions here too.
        ytd_bookings = [b for b in ytd_bookings if not _is_program_redemption(b)]
        # Sprint 110eg / Step 4B-8 — universal cash-basis by COLLECTION date
        # for YTD as well, via the same shared events helper.
        ytd_events = await _booking_collection_events(ytd_start, end_date)
        # RH1 — YTD uses the same canonical business-revenue basis as the
        # period figures, so the P&L footer cannot contradict its own body.
        ytd_income = round(sum(
            _business_revenue_from_booking_event(ev) for ev in ytd_events
            if not _is_program_redemption(ev.get("booking") or {}) or (ev.get("booking") or {}).get("is_prepaid_program_session")
        ), 2)
        ytd_exp_rows = await db.expenses.find(
            {"date": {"$gte": ytd_start, "$lte": end_date}},
            {"_id": 0, "amount": 1},
        ).to_list(50000)
        ytd_expenses = round(sum(float(e.get("amount") or 0) for e in ytd_exp_rows), 2)
        ytd_retail_rows = await db.retail_sales.find(
            {"date": {"$gte": ytd_start, "$lte": end_date}},
            # RH1 — tax_amount/source_kind required to net out collected tax.
            # gift_card_funded likewise: the canonical revenue helper
            # subtracts it, and a field left out of the projection reads as
            # zero, so the subtraction runs on nothing and every gift card
            # redemption gets counted a second time in the YTD line.
            {"_id": 0, "amount": 1, "tax_amount": 1, "source_kind": 1,
             "gift_card_funded": 1},
        ).to_list(50000)
        ytd_retail = round(
            sum(_business_revenue_net_of_sales_tax(r) for r in ytd_retail_rows), 2)
    except Exception:
        ytd_start, ytd_income, ytd_expenses, ytd_retail = end_date, 0.0, 0.0, 0.0

    # Sprint 110eg — Cash-flow ledger sanity. Three numbers tell the whole
    # story of where this period's cash came from:
    #   1. Pre-paid cash IN  (credit packs, training programs, payment-plan
    #                         installments — all retail_sales rows).
    #   2. At-the-register cash IN (service checkouts paid in cash/card, plus
    #                         any cash slice on credit-paid checkouts above
    #                         credit value — i.e. `completed_total` already
    #                         computed via `_cash_revenue`).
    #   3. Credits REDEEMED  (operational burn — what clients consumed from
    #                         their pre-paid balance. NOT revenue, just info.
    #                         The original sale paid this; redemption is
    #                         purely a service-delivery event.)
    PREPAID_SOURCE_KINDS = ("credit_pack_sale", "training_program_sale", "payment_plan_installment")
    prepaid_credit_pack = round(sum(_cash_received_on_row(r) for r in retail_sales if r.get("source_kind") == "credit_pack_sale"), 2)
    prepaid_training = round(sum(_cash_received_on_row(r) for r in retail_sales if r.get("source_kind") == "training_program_sale"), 2)
    prepaid_payment_plan = round(sum(float(r.get("amount") or 0) for r in retail_sales if r.get("source_kind") == "payment_plan_installment"), 2)
    # Money from before the app came in outside the register, so it is its own bucket.
    before_app_cash = round(sum(float(r.get("amount") or 0) for r in before_app_rows), 2)
    before_app_ids = {id(r) for r in before_app_rows}
    retail_items_cash = round(sum(_cash_received_on_row(r) for r in retail_sales
                                  if r.get("source_kind") not in PREPAID_SOURCE_KINDS and id(r) not in before_app_ids), 2)
    prepaid_total = round(prepaid_credit_pack + prepaid_training + prepaid_payment_plan, 2)
    register_cash = completed_total  # already cash-basis
    # Operational burn — counts ALL credit-paid completed bookings (including
    # the filtered-out training-program redemptions, so the operator sees
    # the full picture of pre-paid usage even though program redemptions
    # don't appear in the booking pool above).
    burn_bookings_full = await _booking_rows_anywhere(
        db,
        {"date": {"$gte": start_date, "$lte": end_date}, "status": "completed",
         "payment_method": "credits"},
        {"_id": 0, "credit_value": 1, "credits_deducted": 1, "service_type": 1},
        limit=50000,
    )
    credit_redemptions_value = round(sum(float(b.get("credit_value") or 0) for b in burn_bookings_full), 2)
    credit_redemptions_count = len(burn_bookings_full)
    cash_flow = {
        "prepaid_in": {
            "credit_pack_sales": prepaid_credit_pack,
            "training_program_sales": prepaid_training,
            "payment_plan_installments": prepaid_payment_plan,
            "total": prepaid_total,
        },
        "register_cash_in": {
            "service_checkouts": register_cash,
            "retail_items": retail_items_cash,
            "total": round(register_cash + retail_items_cash, 2),
        },
        "before_app_in": before_app_cash,
        "total_cash_in": round(prepaid_total + register_cash + retail_items_cash + before_app_cash, 2),
        "credits_redeemed": {
            "nominal_value": credit_redemptions_value,
            "redemption_count": credit_redemptions_count,
        },
    }

    # Step 4B-4 — honest gross/refunds/net trio. Refunds, POS voids,
    # invoice-payment voids, and Stripe refunds are negative retail rows in
    # this same window; their magnitude is separated so "gross" means
    # positive collected income and "net" means gross − reversals. Both
    # terms are IN-WINDOW sums, so a refund of a prior-period sale creates
    # refund activity (and negative net) here — never manufactured gross.
    # Profit math below uses net_income, which equals the value the old
    # (mislabeled) gross_income carried — profit is unchanged.
    # RH1 — measured on business revenue (net of collected sales tax), the
    # same basis as gross/net below, so gross − refunds = net holds exactly
    # and a refund's tax reversal is never subtracted a second time.
    refunds_reversals_total = round(
        sum(-_business_revenue_net_of_sales_tax(r) for r in retail_sales
            if float(r.get("amount") or 0) < 0), 2)
    # Step 4B-5 — net runs off the sum of ALL retail rows (retail_all_net),
    # which is identical to the old retail_total + training split, so the
    # narrower merchandise-only retail_total above cannot move net/profit.
    net_income = round(completed_total + retail_all_net, 2)
    gross_income = round(net_income + refunds_reversals_total, 2)
    ytd_net = round(ytd_income + ytd_retail, 2)

    # YTD payroll cost — uses calendar-year start through end_date so the
    # P&L footer reconciles with the same payroll line on /api/admin/today-pnl.
    ytd_payroll = await _compute_payroll_for_range(db, ytd_start, end_date)

    # Finance → Bank: owner's draw, owner contributions and other income. Reported beside
    # profit, never inside it (domains/finance/bank.py says why).
    from domains.finance.bank import bank_money_summary   # lazy, like the server imports above
    bank = await bank_money_summary(db, start_date, end_date)

    return {
        "bank": bank,
        "start_date": start_date,
        "end_date": end_date,
        "generated_at": datetime.utcnow().isoformat() + "Z",
        "income": {
            "completed_total": completed_total,
            "paid_total": paid_total,
            "unpaid_total": round(unpaid_total, 2),
            "completed_count": len(completed),
            "by_service": by_service,
            "by_day": by_day,
            "retail_total": retail_total,
            "training_revenue_total": training_revenue_total,
            # Step 4B-5 — canonical categories (previously folded into retail).
            "credit_pack_sales_total": credit_pack_sales_total,
            "payment_plans_total": payment_plans_total,
            "account_payments_total": account_payments_total,
            "video_sessions_total": video_sessions_total,
            "photography_sessions_total": photography_sessions_total,
            "photography_products_total": photography_products_total,
            "before_app_total": before_app_total,
            # gross_total is now TRUE gross (positive collected income before
            # reversals) — every internal consumer audited/updated in 4B-4.
            "gross_total": gross_income,
            "refunds_reversals_total": refunds_reversals_total,
            "net_total": net_income,
            # RH1 — sales tax collected for Ohio is a pass-through liability
            # reported BESIDE revenue; it is excluded from every figure above.
            "sales_tax_collected": round(
                sales_tax_collected_total + booking_sales_tax_collected, 2),
        },
        "retail": {
            "total": retail_total,
            "count": len(retail_only),
            "by_category": retail_by_category,
        },
        "training_revenue": {
            "total": training_revenue_total,
            "count": len(training_rows),
            "by_program": training_by_program,
        },
        "expenses": {
            "total": expenses_total,
            "count": len(expenses),
            "by_category": expenses_by_category,
        },
        "payroll": payroll,
        "net": round(net_income - expenses_total - payroll["total_cost"], 2),
        "net_before_payroll": round(net_income - expenses_total, 2),
        "cash_flow": cash_flow,
        "top_clients": top_clients,
        "top_dogs": top_dogs,
        "staff_hours": {
            "total": staff_hours_total,
            "shift_hours": shift_hours_total,
            "boarding_hours": boarding_hours_total,
            "untimed_bookings": untimed_bookings,
            "daily_shifts": daily_shifts,
            "assumptions": {
                "rule": "shift_window = max(checkout) - min(checkin) per day across all on-site bookings",
                "boarding_hours_per_night": BOARDING_HOURS_PER_NIGHT,
            },
        },
        "ytd": {
            "start_date": ytd_start,
            "income": ytd_net,
            "service_income": ytd_income,
            "retail_income": ytd_retail,
            "expenses": ytd_expenses,
            "payroll": ytd_payroll["total_cost"],
            "payroll_gross": ytd_payroll["gross"],
            "payroll_burden": ytd_payroll["employer_burden"],
            "net": round(ytd_net - ytd_expenses - ytd_payroll["total_cost"], 2),
        },
    }


# ───────────────────────── PDF rendering ─────────────────────────
def render_pl_pdf(data: Dict[str, Any], brand_name: str = "Sit Happens") -> bytes:
    """Render the P&L dataset to a PDF and return raw bytes."""
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import LETTER
    from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
    from reportlab.lib.units import inch
    from reportlab.platypus import (
        SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle, PageBreak, KeepTogether
    )

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=LETTER,
        rightMargin=0.5 * inch, leftMargin=0.5 * inch,
        topMargin=0.5 * inch, bottomMargin=0.5 * inch,
        title=f"P&L · {data['start_date']} → {data['end_date']}",
        author=brand_name,
    )
    styles = getSampleStyleSheet()
    BRAND = colors.HexColor("#8cc63f")
    BLUE = colors.HexColor("#00a9e0")
    INK = colors.HexColor("#0f172a")
    MUTED = colors.HexColor("#64748b")
    LINE = colors.HexColor("#e2e8f0")

    h1 = ParagraphStyle("h1", parent=styles["Heading1"], textColor=INK,
                        fontName="Helvetica-Bold", fontSize=22, leading=26, spaceAfter=4)
    sub = ParagraphStyle("sub", parent=styles["Normal"], textColor=MUTED,
                         fontSize=10, leading=14, spaceAfter=12)
    h2 = ParagraphStyle("h2", parent=styles["Heading2"], textColor=INK,
                        fontName="Helvetica-Bold", fontSize=13, leading=18,
                        spaceBefore=14, spaceAfter=6,
                        borderPadding=4, borderColor=LINE, borderWidth=0)
    small = ParagraphStyle("small", parent=styles["Normal"], textColor=MUTED,
                           fontSize=8, leading=11)
    money_med = ParagraphStyle("money_med", parent=styles["Normal"],
                               fontSize=14, leading=16, alignment=1,
                               textColor=INK, fontName="Helvetica-Bold")
    label = ParagraphStyle("label", parent=styles["Normal"], textColor=MUTED,
                           fontSize=8, leading=10, alignment=1,
                           fontName="Helvetica-Bold")

    story: List[Any] = []

    # ── Header
    title_text = f"<b>{brand_name}</b> · Profit &amp; Loss Report"
    story.append(Paragraph(title_text, h1))
    story.append(Paragraph(
        f"{_fmt_date(data['start_date'])} &nbsp;→&nbsp; {_fmt_date(data['end_date'])} "
        f"&nbsp;·&nbsp; generated {data['generated_at'][:10]}",
        sub,
    ))

    # ── KPI tiles (5 across — adds Payroll so the bottom-line NET is clearly
    # backed by real labor cost from clocked-in hours, not just expenses).
    service_income = data["income"]["completed_total"]
    retail_income = float(data.get("retail", {}).get("total") or 0)
    # Step 4B-4 — the profit stack runs off NET income (gross − refunds);
    # older snapshots without net_total carried the net value in gross_total.
    income_total = data["income"].get("net_total")
    if income_total is None:
        income_total = data["income"].get("gross_total") or (service_income + retail_income)
    gross_total = float(data["income"].get("gross_total") or income_total)
    refunds_total = float(data["income"].get("refunds_reversals_total") or 0)
    exp_total = data["expenses"]["total"]
    payroll_total = float(data.get("payroll", {}).get("total_cost") or 0)
    net = data["net"]
    net_color = colors.HexColor("#16a34a") if net >= 0 else colors.HexColor("#dc2626")
    active_days = max(len(data["income"]["by_day"]), 1)
    avg_per_day = income_total / active_days

    def tile(label_text, value_text, value_color=INK):
        return Table(
            [[Paragraph(label_text, label)],
             [Paragraph(value_text, ParagraphStyle("v", parent=money_med, textColor=value_color))]],
            colWidths=[1.4 * inch],
            style=TableStyle([
                ("BOX", (0, 0), (-1, -1), 0.5, LINE),
                ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#f8fafc")),
                ("LEFTPADDING", (0, 0), (-1, -1), 6),
                ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                ("TOPPADDING", (0, 0), (-1, -1), 8),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
            ]),
        )

    kpi_row = Table(
        [[
            tile("NET INCOME", _fmt_money(income_total), BRAND),
            tile("EXPENSES", _fmt_money(exp_total), colors.HexColor("#dc2626")),
            tile("PAYROLL COST", _fmt_money(payroll_total), colors.HexColor("#dc2626")),
            tile("NET PROFIT", _fmt_money(net), net_color),
            tile("AVG / ACTIVE DAY", _fmt_money(avg_per_day), BLUE),
        ]],
        colWidths=[1.5 * inch] * 5,
        style=TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE")]),
    )
    story.append(kpi_row)
    story.append(Spacer(1, 6))
    story.append(Paragraph(
        f"<b>Services:</b> {_fmt_money(service_income)} ({data['income']['completed_count']} bookings) &nbsp;·&nbsp; "
        f"<b>Retail:</b> {_fmt_money(retail_income)} ({data.get('retail',{}).get('count',0)} sales) &nbsp;·&nbsp; "
        + (f"<b>Income before the app:</b> {_fmt_money(data['income'].get('before_app_total') or 0)} &nbsp;·&nbsp; "
           if data["income"].get("before_app_total") else "")
        + f"<b>Gross collected:</b> {_fmt_money(gross_total)} &nbsp;·&nbsp; "
        f"<b>Refunds &amp; reversals:</b> {_fmt_money(refunds_total)} &nbsp;·&nbsp; "
        f"<b>{_fmt_money(data['income']['paid_total'])}</b> received · "
        f"<b>{_fmt_money(data['income']['unpaid_total'])}</b> outstanding",
        small,
    ))

    # ── Sprint 110eg — Cash Flow Ledger.
    # Universal cash-basis rule on one page: where did the money actually
    # come from, and how much pre-paid value got consumed (operational
    # only, NOT revenue)?
    cf = data.get("cash_flow") or {}
    if cf:
        story.append(Paragraph("Cash Flow Ledger", h2))
        story.append(Paragraph(
            "<i>Cash-basis rule: money counts once, at the point of sale. "
            "Credit redemptions are operational only — the cash was banked "
            "when the pack/program/plan was first sold.</i>",
            small,
        ))
        story.append(Spacer(1, 4))
        prepaid = cf.get("prepaid_in") or {}
        reg = cf.get("register_cash_in") or {}
        burn = cf.get("credits_redeemed") or {}
        cf_row = Table(
            [[
                tile("PRE-PAID CASH IN",
                     _fmt_money(prepaid.get("total") or 0),
                     BRAND),
                tile("REGISTER CASH IN",
                     _fmt_money(reg.get("total") or 0),
                     BRAND),
                tile("TOTAL CASH IN",
                     _fmt_money(cf.get("total_cash_in") or 0),
                     colors.HexColor("#16a34a")),
                tile("CREDITS REDEEMED (info)",
                     _fmt_money(burn.get("nominal_value") or 0),
                     MUTED),
            ]],
            colWidths=[1.6 * inch] * 4,
            style=TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE")]),
        )
        story.append(cf_row)
        story.append(Spacer(1, 4))
        # Detailed breakdown table — shows where each bucket's cash came
        # from so the operator can reconcile against bank deposits.
        cf_rows = [
            ["Source", "Type", "Amount"],
            ["Credit pack sales", "Pre-paid", _fmt_money(prepaid.get("credit_pack_sales") or 0)],
            ["Training program sales", "Pre-paid", _fmt_money(prepaid.get("training_program_sales") or 0)],
            ["Payment plan installments", "Pre-paid", _fmt_money(prepaid.get("payment_plan_installments") or 0)],
            ["Service checkouts (cash + extras)", "At register", _fmt_money(reg.get("service_checkouts") or 0)],
            ["Retail item sales", "At register", _fmt_money(reg.get("retail_items") or 0)],
            *([["Income before the app (from statements)", "Before the app", _fmt_money(cf.get("before_app_in") or 0)]]
              if cf.get("before_app_in") else []),
            ["TOTAL CASH IN", "", _fmt_money(cf.get("total_cash_in") or 0)],
            [f"Credit redemptions ({burn.get('redemption_count') or 0}× burns)", "Operational only", _fmt_money(burn.get("nominal_value") or 0)],
        ]
        t = Table(cf_rows, colWidths=[3.5 * inch, 1.3 * inch, 1.2 * inch])
        t.setStyle(_table_style(INK, LINE, BRAND))
        # Dim the redemption row — it's NOT revenue, just operational visibility.
        t.setStyle(TableStyle([
            ("TEXTCOLOR", (0, -1), (-1, -1), MUTED),
            ("FONT", (0, -1), (-1, -1), "Helvetica-Oblique", 9),
            ("LINEABOVE", (0, -1), (-1, -1), 0.5, LINE),
        ]))
        story.append(t)

    # ── Finance → Bank: owner money and other income, beside profit (never in it).
    bank = data.get("bank") or {}
    if any(bank.get(k) for k in ("owner_draw", "owner_contributions", "other_income", "unsorted_count")):
        story.append(Paragraph("Owner Money &amp; Other Income (Bank tab)", h2))
        story.append(Paragraph(
            "<i>Not part of the profit above. Owner's draw is business money spent on personal things; "
            "contributions are your own money put in. Other income (interest, cashback) is taxed "
            "differently from sales, so give it to your accountant separately.</i>", small))
        story.append(Spacer(1, 4))
        bank_rows = [["Item", "Amount"],
                     ["Owner's draw (personal spending from business accounts)", _fmt_money(bank.get("owner_draw") or 0)],
                     ["Owner contributions (your money put in)", _fmt_money(bank.get("owner_contributions") or 0)],
                     ["Other income (interest, cashback)", _fmt_money(bank.get("other_income") or 0)]]
        if bank.get("unsorted_count"):
            bank_rows.append([f"Not sorted yet on the Bank tab: {bank['unsorted_count']} transactions",
                              _fmt_money(bank.get("unsorted_total") or 0)])
        t = Table(bank_rows, colWidths=[4.8 * inch, 1.2 * inch])
        t.setStyle(_table_style(INK, LINE, BRAND))
        story.append(t)

    # ── Daily revenue bar chart (simple ascii-ish bars built with Table for portability)
    by_day = data["income"]["by_day"]
    if by_day:
        story.append(Paragraph("Daily Revenue", h2))
        max_total = max((d["total"] for d in by_day), default=1) or 1
        # Bar table: date | bar | $
        bar_rows = []
        for d in by_day[-31:]:  # last 31 days max
            bar_width = max(int((d["total"] / max_total) * 200), 2)
            bar = Table([[" "]], colWidths=[bar_width],
                        style=TableStyle([("BACKGROUND", (0, 0), (-1, -1), BRAND)]))
            bar_rows.append([d["date"], bar, _fmt_money(d["total"])])
        bar_table = Table(bar_rows, colWidths=[0.9 * inch, 2.5 * inch, 1.0 * inch])
        bar_table.setStyle(TableStyle([
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("FONT", (0, 0), (0, -1), "Helvetica", 8),
            ("FONT", (2, 0), (2, -1), "Helvetica-Bold", 9),
            ("TEXTCOLOR", (0, 0), (0, -1), MUTED),
            ("TEXTCOLOR", (2, 0), (2, -1), INK),
            ("ALIGN", (2, 0), (2, -1), "RIGHT"),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
            ("TOPPADDING", (0, 0), (-1, -1), 2),
        ]))
        story.append(bar_table)

    # ── Income by service
    story.append(Paragraph("Income by Service", h2))
    bs = data["income"]["by_service"]
    if bs:
        rows = [["Service", "Count", "Total"]] + [
            [s["name"], str(s["count"]), _fmt_money(s["total"])] for s in bs
        ]
        rows.append(["TOTAL", str(sum(s["count"] for s in bs)), _fmt_money(sum(s["total"] for s in bs))])
        t = Table(rows, colWidths=[3.5 * inch, 1.0 * inch, 1.5 * inch])
        t.setStyle(_table_style(INK, LINE, BRAND))
        story.append(t)
    else:
        story.append(Paragraph("<i>No completed bookings in this period.</i>", small))

    # ── Retail sales (external POS)
    rc = data.get("retail", {}).get("by_category") or []
    if rc or retail_income > 0:
        story.append(Paragraph("Retail Sales (External POS)", h2))
        if rc:
            rows = [["Category", "Items", "Total"]] + [
                [c["name"], str(c["count"]), _fmt_money(c["total"])] for c in rc
            ]
            rows.append(["TOTAL", str(data["retail"]["count"]), _fmt_money(data["retail"]["total"])])
            t = Table(rows, colWidths=[3.5 * inch, 1.0 * inch, 1.5 * inch])
            t.setStyle(_table_style(INK, LINE, colors.HexColor("#a855f7")))
            story.append(t)
        else:
            story.append(Paragraph("<i>No retail sales logged.</i>", small))

    # ── Expenses by category
    story.append(Paragraph("Expenses by Category", h2))
    ec = data["expenses"]["by_category"]
    if ec:
        rows = [["Category", "Items", "Total"]] + [
            [c["name"], str(c["count"]), _fmt_money(c["total"])] for c in ec
        ]
        rows.append(["TOTAL", str(sum(c["count"] for c in ec)), _fmt_money(data["expenses"]["total"])])
        t = Table(rows, colWidths=[3.5 * inch, 1.0 * inch, 1.5 * inch])
        t.setStyle(_table_style(INK, LINE, colors.HexColor("#dc2626")))
        story.append(t)
    else:
        story.append(Paragraph("<i>No expenses logged.</i>", small))

    # ── Top 5 clients
    story.append(Paragraph("Top 5 Clients by Revenue", h2))
    tc = data["top_clients"]
    if tc:
        rows = [["Client", "Visits", "Revenue"]] + [
            [c["name"], str(c["visits"]), _fmt_money(c["total"])] for c in tc
        ]
        t = Table(rows, colWidths=[3.5 * inch, 1.0 * inch, 1.5 * inch])
        t.setStyle(_table_style(INK, LINE, BLUE))
        story.append(t)
    else:
        story.append(Paragraph("<i>No client revenue in this period.</i>", small))

    # ── Per-dog visit counts (top 10)
    story.append(Paragraph("Most Active Dogs (Top 10)", h2))
    td = data["top_dogs"]
    if td:
        rows = [["Dog", "Visits", "Revenue"]] + [
            [d["name"], str(d["visits"]), _fmt_money(d["total"])] for d in td
        ]
        t = Table(rows, colWidths=[3.5 * inch, 1.0 * inch, 1.5 * inch])
        t.setStyle(_table_style(INK, LINE, BRAND))
        story.append(t)
    else:
        story.append(Paragraph("<i>No dog visits in this period.</i>", small))

    # ── Staff hours
    story.append(Paragraph("Estimated Staff Hours", h2))
    sh = data["staff_hours"]
    sh_rows = [
        ["On-site shift hours (min check-in → max check-out)", f"{sh['shift_hours']:.1f}"],
        ["Boarding overnight care", f"{sh['boarding_hours']:.1f}"],
        ["TOTAL", f"{sh['total']:.1f}"],
    ]
    t = Table(sh_rows, colWidths=[3.5 * inch, 2.5 * inch])
    t.setStyle(_table_style(INK, LINE, BLUE, header=False))
    story.append(t)
    story.append(Paragraph(
        f"Shift rule: one employee covers all on-site dogs each day; daily hours = "
        f"latest check-out minus earliest check-in. Boarding adds "
        f"<b>{sh['assumptions']['boarding_hours_per_night']}h</b> per night for overnight rounds. "
        + (f"{sh['untimed_bookings']} completed booking(s) lacked check-in/out timestamps and were excluded."
           if sh['untimed_bookings'] else ""),
        small,
    ))

    # Daily breakdown table — useful for spotting outliers
    if sh.get("daily_shifts"):
        daily_rows = [["Date", "First in", "Last out", "Hours"]]
        for d in sh["daily_shifts"][-31:]:  # last 31 days max
            first_in = d["first_in"][11:16] if len(d["first_in"]) >= 16 else d["first_in"]
            last_out = d["last_out"][11:16] if len(d["last_out"]) >= 16 else d["last_out"]
            daily_rows.append([d["date"], first_in, last_out, f"{d['hours']:.2f}"])
        t2 = Table(daily_rows, colWidths=[1.4 * inch, 1.3 * inch, 1.3 * inch, 1.0 * inch])
        t2.setStyle(_table_style(INK, LINE, BLUE))
        story.append(Spacer(1, 4))
        story.append(t2)

    # ── Payroll cost (clocked-in staff) — actual time_clock_entries × rate +
    # employer burden, mirrors the Income page's labor tile.
    pay = data.get("payroll") or {}
    story.append(Paragraph("Payroll Cost · clocked-in staff", h2))
    if pay.get("entry_count"):
        pay_rows = [
            ["Total clocked-in hours", f"{pay['total_hours']:.1f}"],
            ["Gross wages", _fmt_money(pay["gross"])],
            ["Employer burden (FICA · FUTA · SUTA · Workers' comp · Medicare)", _fmt_money(pay["employer_burden"])],
            ["TOTAL PAYROLL COST", _fmt_money(pay["total_cost"])],
        ]
        t = Table(pay_rows, colWidths=[4.5 * inch, 1.5 * inch])
        t.setStyle(_table_style(INK, LINE, colors.HexColor("#dc2626"), header=False))
        story.append(t)
        if pay.get("per_employee"):
            story.append(Spacer(1, 6))
            emp_rows = [["Employee", "Hours", "Rate", "Gross", "Burden", "Total"]]
            for e in pay["per_employee"]:
                emp_rows.append([
                    e["name"],
                    f"{e['hours']:.1f}",
                    _fmt_money(e["rate"]),
                    _fmt_money(e["gross"]),
                    _fmt_money(e["employer_burden"]),
                    _fmt_money(e["total_cost"]),
                ])
            t = Table(emp_rows, colWidths=[1.8 * inch, 0.7 * inch, 0.8 * inch, 1.0 * inch, 0.9 * inch, 1.0 * inch])
            t.setStyle(_table_style(INK, LINE, colors.HexColor("#dc2626")))
            story.append(t)
        story.append(Paragraph(
            "Payroll cost is computed from real time-clock entries × each employee's hourly rate, "
            "with employer FICA/FUTA/SUTA/workers'-comp added on top using the rates configured in "
            "Admin → Payroll-tax settings. Numbers reconcile with the live Income tile.",
            small,
        ))
    else:
        story.append(Paragraph(
            "<i>No completed time-clock entries in this window — payroll cost is $0. "
            "Make sure your staff clock in/out via the Time tab so this line reflects reality.</i>",
            small,
        ))

    # ── YTD running totals
    ytd = data["ytd"]
    story.append(Paragraph("Year-to-Date", h2))
    ytd_rows = [
        ["YTD service income (since " + ytd["start_date"] + ")", _fmt_money(ytd.get("service_income") or ytd["income"])],
        ["YTD retail income", _fmt_money(ytd.get("retail_income") or 0)],
        ["YTD net income", _fmt_money(ytd["income"])],
        ["YTD expenses", _fmt_money(ytd["expenses"])],
        ["YTD payroll cost", _fmt_money(ytd.get("payroll") or 0)],
        ["YTD net", _fmt_money(ytd["net"])],
    ]
    t = Table(ytd_rows, colWidths=[3.5 * inch, 2.5 * inch])
    t.setStyle(_table_style(INK, LINE, BRAND, header=False))
    story.append(t)

    # ── Footer
    story.append(Spacer(1, 18))
    story.append(Paragraph(
        f"Generated by {brand_name} CRM · {data['generated_at'][:10]}",
        small,
    ))

    doc.build(story)
    return buf.getvalue()


def _table_style(ink, line, accent, header: bool = True):
    from reportlab.lib import colors
    from reportlab.platypus import TableStyle
    styles = [
        ("FONT", (0, 0), (-1, -1), "Helvetica", 9),
        ("TEXTCOLOR", (0, 0), (-1, -1), ink),
        ("LINEBELOW", (0, 0), (-1, -1), 0.5, line),
        ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
        ("ALIGN", (0, 0), (0, -1), "LEFT"),
        ("LEFTPADDING", (0, 0), (-1, -1), 8),
        ("RIGHTPADDING", (0, 0), (-1, -1), 8),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
    ]
    if header:
        styles += [
            ("FONT", (0, 0), (-1, 0), "Helvetica-Bold", 9),
            ("BACKGROUND", (0, 0), (-1, 0), accent),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONT", (0, -1), (-1, -1), "Helvetica-Bold", 9),
            ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#f1f5f9")),
        ]
    return TableStyle(styles)
