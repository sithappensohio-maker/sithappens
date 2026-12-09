"""Photo Special and event photo orders in the Photography Studio's report.

The owner wants every photography number in one place to look back on. Photo
orders (domains/photo_orders: a Photo Special's or an event's photo packages,
rung up at the register) live apart from studio sessions, so report.build
adds them from here. Nothing is stored or estimated.

Two clocks, the same as the rest of the report:

  * ORDERS are counted by the day they were paid (an unpaid order has sold
    nothing yet). Where each one stands now (waiting for photos, sent,
    refunded) is how it stands today.
  * MONEY is counted on the day it moved, from the register's own income rows
    for those sales (`retail_sales` carrying the sale's `pos_sale_id`): a
    refund in March of an order paid in February lands in March. Income is
    before sales tax; the tax is shown on its own and never counted as income.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Any, Dict, List, Tuple

# (orders collection, the order's owner field, owners collection, what to call one)
SOURCES: Tuple[Tuple[str, str, str, str], ...] = (
    ("photo_special_orders", "photo_special_id", "photo_specials", "Photo Special"),
    ("event_photo_orders", "event_id", "events", "Event"),
)
PAID_STATUSES = ("paid", "ready", "sent")          # as the photo-order engine has them
COUNTED = (*PAID_STATUSES, "refunded")              # an order that was paid, refunded since or not
MAX_ORDERS = 20000


def _owner_day(kind: str, owner: dict) -> str:
    """The day an event or a Photo Special took place (a Photo Special's first day)."""
    if kind == "Event":
        return str(owner.get("start_at") or "")[:10]
    days = sorted(str(d)[:10] for d in owner.get("dates") or [] if d)
    return days[0] if days else ""


def _pre_tax(row: dict) -> float:
    if row.get("pre_tax_amount") is not None:
        return float(row["pre_tax_amount"])
    return float(row.get("amount") or 0) - float(row.get("tax_amount") or 0)


async def build(g: dict, start: str, end: str, months: Dict[str, Dict[str, Any]], *, with_money: bool,
                local_day) -> Dict[str, Any]:
    """The photo-order part of the report for start..end. `months` is the report's
    own month table: each month gets `event_income` when money is asked for.
    `local_day` turns a saved UTC moment into the business's own day."""
    db = g["db"]
    lo = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(end) + timedelta(days=2)).isoformat()
    counts = {k: 0 for k in ("orders", "waiting_photos", "to_send", "sent", "refunded", "prints_pending")}
    waits: List[int] = []   # days from paying to the photos being sent, for the Galleries part of the report
    owners: Dict[str, Dict[str, Any]] = {}
    sale_owner: Dict[str, str] = {}

    for coll, field, owners_coll, kind in SOURCES:
        # Every paid order's sale, so a refund in this period of an order paid before it is still found.
        async for o in db[coll].find({"pos_sale_id": {"$nin": [None, ""]}}, {"_id": 0, field: 1, "pos_sale_id": 1}).limit(MAX_ORDERS):
            sale_owner[o["pos_sale_id"]] = f"{kind}:{o.get(field)}"
        paid = [o for o in await db[coll].find(
            {"status": {"$in": list(COUNTED)}, "paid_at": {"$gte": lo, "$lt": hi}},
            {"_id": 0, field: 1, "status": 1, "shot_ref": 1, "package": 1, "print_status": 1, "paid_at": 1, "sent_at": 1}).to_list(MAX_ORDERS)
            if start <= local_day(o.get("paid_at")) <= end]
        for o in paid:
            key = f"{kind}:{o.get(field)}"
            row = owners.setdefault(key, {"key": key, "id": o.get(field), "kind": kind, "orders": 0, "sent": 0, "income": 0.0})
            status = o.get("status")
            pkg = o.get("package") or {}
            counts["orders"] += 1
            row["orders"] += 1
            if status == "paid" and not str(o.get("shot_ref") or "").strip():
                counts["waiting_photos"] += 1
            if status in ("paid", "ready") and int(pkg.get("digitals") or 0) > 0:
                counts["to_send"] += 1
            if status == "sent":
                counts["sent"] += 1
                row["sent"] += 1
                try:
                    waits.append(max(0, (date.fromisoformat(local_day(o.get("sent_at"))) - date.fromisoformat(local_day(o.get("paid_at")))).days))
                except (TypeError, ValueError):
                    pass
            if status == "refunded":
                counts["refunded"] += 1
            if pkg.get("print") and status in PAID_STATUSES and (o.get("print_status") or "pending") in ("pending", "ready"):
                counts["prints_pending"] += 1

    money = {"taken": 0.0, "given_back": 0.0, "net": 0.0, "sales_tax": 0.0}
    if with_money and sale_owner:
        async for r in db.retail_sales.find({"pos_sale_id": {"$in": list(sale_owner)}, "date": {"$gte": start, "$lte": end}},
                                            {"_id": 0, "pos_sale_id": 1, "amount": 1, "tax_amount": 1, "pre_tax_amount": 1, "date": 1}):
            pre = _pre_tax(r)
            if float(r.get("amount") or 0) >= 0:
                money["taken"] += pre
            else:
                money["given_back"] += -pre
            money["sales_tax"] += float(r.get("tax_amount") or 0)
            key = sale_owner[r["pos_sale_id"]]
            kind, _, owner_id = key.partition(":")
            row = owners.setdefault(key, {"key": key, "id": owner_id, "kind": kind, "orders": 0, "sent": 0, "income": 0.0})
            row["income"] += pre
            month = months.get(str(r.get("date") or "")[:7])
            if month is not None:
                month["event_income"] = round(month.get("event_income", 0.0) + pre, 2)
        money = {k: round(v, 2) for k, v in money.items()}
        money["net"] = round(money["taken"] - money["given_back"], 2)

    # Names and days, read once per kind.
    for coll, field, owners_coll, kind in SOURCES:
        ids = [row["id"] for row in owners.values() if row["kind"] == kind and row["id"]]
        if not ids:
            continue
        async for owner in db[owners_coll].find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "name": 1, "start_at": 1, "dates": 1}):
            row = owners.get(f"{kind}:{owner['id']}")
            if row:
                row["name"], row["date"] = owner.get("name") or kind, _owner_day(kind, owner)
    rows: List[Dict[str, Any]] = []
    for row in owners.values():
        out = {"kind": row["kind"], "name": row.get("name") or f"A deleted {row['kind'].lower()}", "date": row.get("date") or "",
               "orders": row["orders"], "sent": row["sent"]}
        if with_money:
            out["income"] = round(row["income"], 2)
        rows.append(out)
    rows.sort(key=lambda x: (x["date"], x["name"].lower()), reverse=True)   # newest event first
    counts["average_days_to_send"] = round(sum(waits) / len(waits), 1) if waits else None
    result: Dict[str, Any] = {"counts": counts, "by_event": rows}
    if with_money:
        result["money"] = money
    return result
