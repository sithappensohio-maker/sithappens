"""Pixieset orders, recorded by hand.

Customers buy downloads, prints and products on Pixieset, which takes the
payment. This app never sees those orders happen: nothing here is synced,
and nothing is charged through this app's Stripe. The owner records each
order from Pixieset's own Orders page so the studio's income is complete.

One row per order (`photo_external_sales`), holding the parts Pixieset shows:

    gross       the products' price before anything comes off
    discounts   coupons and discounts
    sales_tax   tax the customer paid on top
    costs       what the lab charged to make and ship it
    fees        payment processing and Pixieset's own fees
    refunds     product money given back (before tax)

and three numbers worked out from them, never typed in:

    income         gross - discounts - refunds         (what counts as income)
    customer_paid  gross - discounts + sales_tax
    net_proceeds   customer_paid - refunds - costs - fees   (what reaches the studio)

`paid_out_on` is the day Pixieset paid that order out, when the owner knows it.

Counted once:
  - An order number can be recorded only once (checked here, and a unique
    index behind it).
  - An order dated before the day the owner started using the app is kept
    but not counted as income: income for that period was entered from bank
    statements (finance/before_app.py), which already include Pixieset's payouts.
"""
from __future__ import annotations

import re
import uuid
from datetime import date
from typing import Any, Dict, List, Optional

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError

from domains.backup import deletion_log
from domains.finance.before_app import SETTINGS_KEY as BEFORE_APP_CUTOFF_KEY
from domains.photography import providers, sessions

AMOUNTS = ("gross", "discounts", "sales_tax", "costs", "fees", "refunds")
MAX_AMOUNT = 100000.0
MAX_WINDOW_DAYS = 800


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def ref_key(order_ref: str) -> str:
    """How two spellings of one order number are told to be the same order."""
    return re.sub(r"\s+", "", str(order_ref or "")).upper()


def totals(sale: dict) -> dict:
    gross, discounts, tax = (float(sale.get(k) or 0) for k in ("gross", "discounts", "sales_tax"))
    costs, fees, refunds = (float(sale.get(k) or 0) for k in ("costs", "fees", "refunds"))
    customer_paid = gross - discounts + tax
    return {
        "income": round(gross - discounts - refunds, 2),
        "customer_paid": round(customer_paid, 2),
        "net_proceeds": round(customer_paid - refunds - costs - fees, 2),
    }


async def cutoff(g: dict) -> str:
    """The first day the app recorded the business's money ("" when not set)."""
    raw = (await g["get_settings"]()).get(BEFORE_APP_CUTOFF_KEY)
    try:
        return date.fromisoformat(str(raw)[:10]).isoformat() if raw else ""
    except ValueError:
        return ""


def counts_as_income(sale: dict, cutoff_day: str) -> bool:
    return not (cutoff_day and str(sale.get("order_date") or "") < cutoff_day)


def view(sale: dict, cutoff_day: str, client_names: Optional[Dict[str, str]] = None) -> dict:
    out = {k: v for k, v in sale.items() if k not in ("_id", "order_ref_key")}
    out.update(totals(sale))
    out["counts_as_income"] = counts_as_income(sale, cutoff_day)
    out["not_counted_reason"] = "" if out["counts_as_income"] else (
        f"Dated before {cutoff_day}, the day you started using the app. Income before then was entered "
        "from your bank statements, which already include Pixieset's payouts.")
    if client_names is not None:
        out["client_name"] = client_names.get(sale.get("client_id") or "", "")
    return out


def _day(raw: Any, what: str, today: str, *, required: bool) -> Optional[str]:
    if not str(raw or "").strip():
        if required:
            raise HTTPException(status_code=400, detail=f"{what} is needed.")
        return None
    try:
        day = date.fromisoformat(str(raw)[:10]).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{what} must be a date like 2026-12-31.")
    if day > today:
        raise HTTPException(status_code=400, detail=f"{what} can't be in the future.")
    return day


async def _clean(g: dict, body: dict) -> dict:
    """The fields of a sale, checked. Raises a sentence the owner can act on."""
    db = g["db"]
    today = g["business_today"]().isoformat()
    order_ref = re.sub(r"\s+", " ", str(body.get("order_ref") or "")).strip()[:80]
    if not order_ref:
        raise HTTPException(status_code=400, detail="Enter the order number from Pixieset.")
    doc: Dict[str, Any] = {
        "provider": providers.get(body.get("provider") or providers.DEFAULT).key,
        "order_ref": order_ref, "order_ref_key": ref_key(order_ref),
        "order_date": _day(body.get("order_date"), "The order date", today, required=True),
        "paid_out_on": _day(body.get("paid_out_on"), "The payout date", today, required=False),
        "customer_name": str(body.get("customer_name") or "").strip()[:160],
        "notes": str(body.get("notes") or "").strip()[:1000],
    }
    for field in AMOUNTS:
        try:
            amount = round(float(body.get(field) or 0), 2)
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail=f"{field.replace('_', ' ').capitalize()} must be an amount.")
        if amount < 0 or amount > MAX_AMOUNT:
            raise HTTPException(status_code=400, detail=f"{field.replace('_', ' ').capitalize()} must be between 0 and {MAX_AMOUNT:,.0f}.")
        doc[field] = amount
    if doc["gross"] <= 0:
        raise HTTPException(status_code=400, detail="Enter the order's gross sale (the products' price).")
    if doc["discounts"] > doc["gross"]:
        raise HTTPException(status_code=400, detail="The discount can't be more than the gross sale.")
    if doc["refunds"] > round(doc["gross"] - doc["discounts"], 2):
        raise HTTPException(status_code=400, detail="The refund can't be more than the sale after its discount.")

    # Who it was for, when known: a session (which names its customer) or just a customer.
    booking_id = str(body.get("booking_id") or "").strip()
    client_id = str(body.get("client_id") or "").strip()
    doc.update({"booking_id": None, "session_key": None, "client_id": None})
    if booking_id:
        bookings = await sessions.session_bookings(g, booking_id)
        session_clients = [b.get("client_id") for b in bookings if b.get("client_id")]
        if client_id and client_id not in session_clients:
            raise HTTPException(status_code=400, detail="That customer is not part of that session.")
        lead = sessions.lead_of(bookings)
        doc.update({"booking_id": lead["id"], "session_key": sessions.key_of(lead),
                    "client_id": client_id or lead.get("client_id")})
    elif client_id:
        if not await db.clients.find_one({"id": client_id}, {"_id": 1}):
            raise HTTPException(status_code=400, detail="That customer could not be found.")
        doc["client_id"] = client_id
    return doc


def _already(existing: dict) -> HTTPException:
    return HTTPException(status_code=409, detail=(
        f"Order {existing.get('order_ref')} is already recorded (dated {existing.get('order_date')}). "
        "Each order is counted once; open that one to change it."))


async def _refuse_duplicate(g: dict, doc: dict, *, except_id: Optional[str] = None) -> None:
    db = g["db"]
    flt: Dict[str, Any] = {"provider": doc["provider"], "order_ref_key": doc["order_ref_key"]}
    if except_id:
        flt["id"] = {"$ne": except_id}
    existing = await db.photo_external_sales.find_one(flt, {"_id": 0, "order_ref": 1, "order_date": 1})
    if existing:
        raise _already(existing)


async def _client_names(g: dict, sales: List[dict]) -> Dict[str, str]:
    db = g["db"]
    ids = list({s.get("client_id") for s in sales if s.get("client_id")})
    if not ids:
        return {}
    return {c["id"]: c.get("name") or "" async for c in db.clients.find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "name": 1})}


async def _one(g: dict, sale: dict) -> dict:
    return view(sale, await cutoff(g), await _client_names(g, [sale]))


async def create(g: dict, body: dict, user: dict) -> dict:
    db = g["db"]
    doc = await _clean(g, body)
    await _refuse_duplicate(g, doc)
    now = g["now_iso"]()
    doc.update({"id": str(uuid.uuid4()), "source": "manual", "created_at": now, "created_by": _who(user), "updated_at": now})
    try:
        await db.photo_external_sales.insert_one(dict(doc))
    except DuplicateKeyError:   # the same order saved twice at once
        raise _already(doc)
    return await _one(g, doc)


async def update(g: dict, sale_id: str, body: dict, user: dict) -> dict:
    db = g["db"]
    existing = await db.photo_external_sales.find_one({"id": sale_id}, {"_id": 0})
    if not existing:
        raise HTTPException(status_code=404, detail="That order is not recorded.")
    doc = await _clean(g, body)
    await _refuse_duplicate(g, doc, except_id=sale_id)
    doc.update({"updated_at": g["now_iso"](), "updated_by": _who(user)})
    try:
        await db.photo_external_sales.update_one({"id": sale_id}, {"$set": doc})
    except DuplicateKeyError:
        raise _already(doc)
    return await _one(g, {**existing, **doc})


async def remove(g: dict, sale_id: str) -> dict:
    db = g["db"]
    if not await deletion_log.delete_one(db, "photo_external_sales", {"id": sale_id}):
        raise HTTPException(status_code=404, detail="That order is not recorded.")
    return {"ok": True}


def summarize(sales: List[dict], cutoff_day: str) -> dict:
    """The totals of a set of orders. `income` counts only the orders that
    count as income; the rest are reported beside it, never added in."""
    out = {k: 0.0 for k in AMOUNTS + ("income", "customer_paid", "net_proceeds", "paid_out", "awaiting_payout",
                                      "income_not_counted")}
    out["count"] = len(sales)
    out["not_counted_count"] = 0
    for sale in sales:
        t = totals(sale)
        for k in AMOUNTS:
            out[k] += float(sale.get(k) or 0)
        out["customer_paid"] += t["customer_paid"]
        out["net_proceeds"] += t["net_proceeds"]
        out["paid_out" if sale.get("paid_out_on") else "awaiting_payout"] += t["net_proceeds"]
        if counts_as_income(sale, cutoff_day):
            out["income"] += t["income"]
        else:
            out["income_not_counted"] += t["income"]
            out["not_counted_count"] += 1
    return {k: (round(v, 2) if isinstance(v, float) else v) for k, v in out.items()}


async def listing(g: dict, start: str, end: str) -> dict:
    """The orders dated between two days (both included), newest first, with their totals."""
    db = g["db"]
    try:
        first, last = date.fromisoformat(str(start)[:10]), date.fromisoformat(str(end)[:10])
    except ValueError:
        raise HTTPException(status_code=400, detail="Both days must be dates like 2026-12-31.")
    if last < first:
        raise HTTPException(status_code=400, detail="The last day can't be before the first day.")
    if (last - first).days > MAX_WINDOW_DAYS:
        raise HTTPException(status_code=400, detail="Please look at two years or less at a time.")
    sales = await db.photo_external_sales.find(
        {"order_date": {"$gte": first.isoformat(), "$lte": last.isoformat()}}, {"_id": 0},
    ).sort([("order_date", -1), ("created_at", -1)]).to_list(5000)
    cutoff_day = await cutoff(g)
    names = await _client_names(g, sales)
    return {"sales": [view(s, cutoff_day, names) for s in sales], "totals": summarize(sales, cutoff_day),
            "counted_from": cutoff_day}
