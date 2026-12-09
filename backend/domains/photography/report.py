"""The Photography Studio's report for a period.

Nothing here is stored and nothing is estimated: every number is counted, at
the moment it is asked for, from the same records the studio's lists show.

Two different clocks, and the report says which is which:

  * SESSIONS are counted on the day they take place (`sessions.listing`, the
    read behind the Sessions list). A hold a client is still paying for is
    not a session yet and is left out.
  * MONEY is counted on the day it moved. Session fees: the income rows a
    payment writes and the rows a refund writes, each carrying its session
    (`retail_sales.photo_session_key`). Pixieset: the orders the owner
    recorded, by order date (`external_sales.summarize`), with gross, net
    proceeds and what Pixieset has paid out kept apart.

PHOTO SPECIAL AND EVENT PHOTO ORDERS (event_report.py) are in the report too,
so every photography number is in one place: orders by the day they were
paid, their money by the day it moved, before sales tax.

"To check" is the reconciliation list: galleries that reached a customer in
the period with no Pixieset order recorded for them, and recorded orders tied
to no customer. Pixieset is not connected to this app, so this is the place
the owner compares against Pixieset's own Orders page. It claims nothing
about whether an order exists there.

Money and the reconciliation lists are only built for someone who may see
photography money (`with_money`); otherwise they are not sent at all.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional

from domains.photography import event_report, external_sales, fee as fees, sessions

BOOKED = ("pending_confirmation", "confirmed", "checked_in")   # on the books, not photographed yet
DELIVERED = ("gallery_delivered", "completed")
METHOD_WORDS = {"stripe_online": "Online", "stripe_terminal": "Card reader", "cash": "Cash", "card": "Card",
                "check": "Check", "venmo": "Venmo", "paypal": "PayPal", "other": "Other"}
MAX_LIST = 300    # the "to check" lists are cut here, and say how many there are in all


def _local_day(g: dict, stamp: Any) -> str:
    """The business's own calendar day of a saved moment (they are saved in UTC)."""
    try:
        return datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).astimezone(g["BUSINESS_TZ"]).date().isoformat()
    except (TypeError, ValueError):
        return str(stamp or "")[:10]


def _months(start: str, end: str) -> List[str]:
    first, last = date.fromisoformat(start).replace(day=1), date.fromisoformat(end)
    out = []
    while first <= last:
        out.append(first.strftime("%Y-%m"))
        first = (first.replace(day=28) + timedelta(days=4)).replace(day=1)
    return out


def _bucket(status: str, day: str, today: str) -> str:
    if status in sessions.CLOSED:
        return status
    if status in sessions.STAGES:
        return "photographed"
    # Still "booked" after its day has gone: nobody marked it photographed, cancelled or a no-show.
    return "upcoming" if day >= today else "unmarked"


def _pets(session: dict) -> str:
    return ", ".join(p.get("dog_name") or "" for p in session.get("pets") or [] if p.get("dog_name"))


async def _first_delivery(g: dict, keys: List[str]) -> Dict[str, str]:
    """The day each session's first gallery reached its customer."""
    db = g["db"]
    out: Dict[str, str] = {}
    if not keys:
        return out
    async for gal in db.photo_galleries.find({"session_key": {"$in": keys}, "delivered_at": {"$type": "string"}},
                                             {"_id": 0, "session_key": 1, "delivered_at": 1}):
        day = _local_day(g, gal["delivered_at"])
        if day and (gal["session_key"] not in out or day < out[gal["session_key"]]):
            out[gal["session_key"]] = day
    return out


async def _added_directly(g: dict, start: str, end: str) -> Dict[str, int]:
    """Galleries added for a customer on the Galleries tab (no session): how many reached
    their customer in the period, and how many added in the period are still drafts."""
    db = g["db"]
    lo = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(end) + timedelta(days=2)).isoformat()
    delivered = sum(1 for gal in await db.photo_galleries.find(
        {"standalone": True, "delivered_at": {"$gte": lo, "$lt": hi}}, {"_id": 0, "delivered_at": 1}).to_list(5000)
        if start <= _local_day(g, gal["delivered_at"]) <= end)
    drafts = sum(1 for gal in await db.photo_galleries.find(
        {"standalone": True, "status": {"$ne": "published"}, "delivered_at": {"$in": [None, ""]}, "created_at": {"$gte": lo, "$lt": hi}},
        {"_id": 0, "created_at": 1}).to_list(5000)
        if start <= _local_day(g, gal["created_at"]) <= end)
    return {"delivered": delivered, "drafts": drafts}


async def _fee_rows(g: dict, start: str, end: str) -> List[dict]:
    db = g["db"]
    return await db.retail_sales.find(
        {"date": {"$gte": start, "$lte": end}, "photo_session_key": {"$type": "string"}},
        {"_id": 0, "date": 1, "amount": 1, "payment_method": 1, "photo_session_key": 1}).to_list(20000)


async def _type_of_keys(g: dict, keys: List[str], known: Dict[str, str]) -> Dict[str, str]:
    """The session type each fee row belongs to. A fee paid in this period may
    be for a session held in another one, so the ones not already read are looked up."""
    db = g["db"]
    out = dict(known)
    missing = [k for k in dict.fromkeys(keys) if k not in out]
    if missing:
        by_key = await sessions.bookings_by_key(g, missing)
        ids = list({sessions.lead_of(rows).get("service_id") for rows in by_key.values() if rows} - {None})
        names = {s["id"]: s.get("name") or "" async for s in db.services.find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "name": 1})} if ids else {}
        for key, rows in by_key.items():
            lead = sessions.lead_of(rows)
            out[key] = names.get(lead.get("service_id")) or lead.get("service_name") or "Photography"
    return out


async def _to_check(g: dict, start: str, end: str, orders: List[dict]) -> Dict[str, Any]:
    """Galleries that reached a customer in the period and have no Pixieset
    order recorded, and recorded orders tied to no customer."""
    db = g["db"]
    # Saved in UTC: read a day wider each side, then keep the ones whose local day is in the period.
    lo = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(end) + timedelta(days=2)).isoformat()
    galleries = [gal for gal in await db.photo_galleries.find(
        {"delivered_at": {"$gte": lo, "$lt": hi}},
        {"_id": 0, "id": 1, "session_key": 1, "client_id": 1, "title": 1, "delivered_at": 1, "expires_on": 1, "status": 1,
         "pet_names": 1, "taken_on": 1}).to_list(5000)
        if start <= _local_day(g, gal["delivered_at"]) <= end]
    keys = list({gal["session_key"] for gal in galleries if gal.get("session_key")})   # a gallery added without a session has none
    client_ids = list({gal.get("client_id") for gal in galleries if gal.get("client_id")})
    # Any order ever recorded for these sessions or customers, not only the ones dated in the period.
    sales = await db.photo_external_sales.find(
        {"$or": [{"session_key": {"$in": keys}}, {"client_id": {"$in": client_ids}}]},
        {"_id": 0, "session_key": 1, "client_id": 1, "order_date": 1}).to_list(20000) if galleries else []
    with_session = {s["session_key"] for s in sales if s.get("session_key")}
    by_client: Dict[str, List[str]] = {}
    for s in sales:
        if s.get("client_id") and not s.get("session_key"):
            by_client.setdefault(s["client_id"], []).append(str(s.get("order_date") or ""))
    by_key = await sessions.bookings_by_key(g, keys)
    names = {c["id"]: c.get("name") or "" async for c in db.clients.find({"id": {"$in": client_ids}}, {"_id": 0, "id": 1, "name": 1})} if client_ids else {}
    no_order = []
    for gal in sorted(galleries, key=lambda x: x["delivered_at"]):
        delivered = _local_day(g, gal["delivered_at"])
        if gal.get("session_key") and gal["session_key"] in with_session:
            continue
        if any(day >= delivered for day in by_client.get(gal.get("client_id") or "", [])):
            continue   # an order for this customer, recorded without its session, on or after the gallery reached them
        rows = by_key.get(gal.get("session_key") or "") or []
        mine = [b for b in rows if b.get("client_id") == gal.get("client_id")] or rows
        lead = (mine or [{}])[0]
        no_order.append({
            "gallery_id": gal["id"], "booking_id": lead.get("id"), "session_date": lead.get("date") or gal.get("taken_on"),
            "client_name": names.get(gal.get("client_id") or "") or lead.get("client_name") or "",
            "pets": ", ".join(b.get("dog_name") or "" for b in mine if b.get("dog_name")) or gal.get("pet_names") or "",
            "gallery_title": gal.get("title") or "", "delivered_on": delivered,
            "expires_on": gal.get("expires_on"), "published": gal.get("status") == "published",
        })
    unlinked = [{"id": o["id"], "order_ref": o.get("order_ref"), "order_date": o.get("order_date"),
                 "customer_name": o.get("customer_name") or "", "income": external_sales.totals(o)["income"]}
                for o in orders if not o.get("client_id") and not o.get("session_key")]
    return {
        "galleries_delivered": len(galleries),
        "galleries_without_order": no_order[:MAX_LIST], "galleries_without_order_count": len(no_order),
        "unlinked_orders": unlinked[:MAX_LIST], "unlinked_orders_count": len(unlinked),
    }


async def build(g: dict, start: str, end: str, *, with_money: bool) -> Dict[str, Any]:
    db = g["db"]
    await fees.release_lapsed(g)
    rows = [s for s in await sessions.listing(g, start, end) if not s["holding"]]   # checks the two days, too
    start, end = sessions._day(start, "The first day"), sessions._day(end, "The last day")
    today = g["business_today"]().isoformat()
    delivered_on = await _first_delivery(g, [s["session_key"] for s in rows])

    counts = {k: 0 for k in ("booked", "upcoming", "unmarked", "photographed", "canceled", "no_show")}
    gallery = {"delivered": 0, "on_time": 0, "late": 0, "waiting": 0, "overdue": 0}
    waits: List[int] = []
    types: Dict[str, Dict[str, Any]] = {}
    months: Dict[str, Dict[str, Any]] = {m: {"month": m, "sessions": 0, "photographed": 0, "canceled": 0, "no_show": 0}
                                         for m in _months(start, end)}
    type_of_key: Dict[str, str] = {}
    unpaid = {"count": 0, "amount": 0.0}
    waived = {"count": 0, "amount": 0.0}
    for s in rows:
        bucket = _bucket(s["status"], s["date"] or "", today)
        counts["booked"] += 1
        counts[bucket] += 1
        name = s["service_name"] or "Photography"
        type_of_key[s["session_key"]] = name
        t = types.setdefault(name, {"name": name, "sessions": 0, "photographed": 0, "canceled": 0, "no_show": 0})
        m = months.get((s["date"] or "")[:7])
        for tally in (t, m):
            if tally is None:
                continue
            tally["sessions"] += 1
            if bucket in ("photographed", "canceled", "no_show"):
                tally[bucket] += 1
        if bucket == "photographed":
            day = delivered_on.get(s["session_key"])
            if day:
                gallery["delivered"] += 1
                gallery["late" if (s.get("deliver_by") and day > s["deliver_by"]) else "on_time"] += 1
                try:
                    waits.append(max(0, (date.fromisoformat(day) - date.fromisoformat(s["date"])).days))
                except (TypeError, ValueError):
                    pass
            elif s["status"] in sessions.IN_PRODUCTION:
                gallery["waiting"] += 1
                gallery["overdue"] += 1 if s.get("overdue") else 0
        if s["status"] not in sessions.CLOSED:
            if s["fee_state"] == "unpaid":
                unpaid["count"] += 1
                unpaid["amount"] += s["fee_price"]
            elif s["fee_state"] == "waived" and s["fee_price"] > 0:
                waived["count"] += 1
                waived["amount"] += s["fee_price"]
    gallery["average_days"] = round(sum(waits) / len(waits), 1) if waits else None

    out: Dict[str, Any] = {
        "start": start, "end": end, "today": today,
        "sessions": counts, "galleries": gallery,
        "by_type": sorted(types.values(), key=lambda t: (-t["sessions"], t["name"].lower())),
        "by_month": [months[m] for m in sorted(months)],
        "with_money": bool(with_money),
    }
    events = await event_report.build(g, start, end, months, with_money=with_money, local_day=lambda stamp: _local_day(g, stamp))
    out["event_photos"] = {"counts": events["counts"], "by_event": events["by_event"]}
    # Galleries are not only studio sessions': event photo orders' and the Galleries tab's are counted beside them.
    out["galleries"]["added_directly"] = await _added_directly(g, start, end)
    if not with_money:
        return out

    fee_rows = await _fee_rows(g, start, end)
    type_of_key = await _type_of_keys(g, [r["photo_session_key"] for r in fee_rows], type_of_key)
    taken = back = 0.0
    methods: Dict[str, float] = {}
    paid_sessions = set()
    for r in fee_rows:
        amount = float(r.get("amount") or 0)
        month = months.get(str(r.get("date") or "")[:7])
        kind = types.setdefault(type_of_key.get(r["photo_session_key"]) or "Photography",
                                {"name": type_of_key.get(r["photo_session_key"]) or "Photography",
                                 "sessions": 0, "photographed": 0, "canceled": 0, "no_show": 0})
        for tally in (month, kind):
            if tally is not None:
                tally["fee_income"] = round(tally.get("fee_income", 0.0) + amount, 2)
        if amount >= 0:
            taken += amount
            paid_sessions.add(r["photo_session_key"])
            how = METHOD_WORDS.get(str(r.get("payment_method") or ""), "Other")
            methods[how] = methods.get(how, 0.0) + amount
        else:
            back += -amount

    orders = await db.photo_external_sales.find({"order_date": {"$gte": start, "$lte": end}}, {"_id": 0}).to_list(20000)
    cutoff_day = await external_sales.cutoff(g)
    pixieset = external_sales.summarize(orders, cutoff_day)
    for o in orders:
        month = months.get(str(o.get("order_date") or "")[:7])
        if month is not None and external_sales.counts_as_income(o, cutoff_day):
            month["pixieset_income"] = round(month.get("pixieset_income", 0.0) + external_sales.totals(o)["income"], 2)
    for tally in list(months.values()) + list(types.values()):
        tally.setdefault("fee_income", 0.0)
    for m in months.values():
        m.setdefault("pixieset_income", 0.0)
        m.setdefault("event_income", 0.0)
        m["income"] = round(m["fee_income"] + m["pixieset_income"] + m["event_income"], 2)

    fee_net = round(taken - back, 2)
    out["by_type"] = sorted(types.values(), key=lambda t: (-t["sessions"], -t["fee_income"], t["name"].lower()))
    out["money"] = {
        "fees": {"taken": round(taken, 2), "given_back": round(back, 2), "net": fee_net, "sessions_paid": len(paid_sessions),
                 "by_method": [{"method": k, "amount": round(v, 2)} for k, v in sorted(methods.items(), key=lambda kv: -kv[1])]},
        "unpaid": {"count": unpaid["count"], "amount": round(unpaid["amount"], 2)},
        "waived": {"count": waived["count"], "amount": round(waived["amount"], 2)},
        "pixieset": pixieset,
        "pixieset_counted_from": cutoff_day,
        "events": events["money"],
        "income": round(fee_net + pixieset["income"] + events["money"]["net"], 2),
    }
    out["to_check"] = await _to_check(g, start, end, orders)
    return out
