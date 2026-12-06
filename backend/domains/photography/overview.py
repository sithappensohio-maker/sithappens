"""The Photography Studio's overview: the numbers on its first screen.

Every number is counted from the same reads the lists behind it use
(sessions.listing / sessions.production), so a tile and the list it opens
can't disagree. Nothing here is stored.

Money is only worked out for someone who may see photography money
(`with_money`); otherwise those two tiles are simply not sent.
"""
from __future__ import annotations

from datetime import timedelta
from typing import Any, Dict, List

from domains.photography import external_sales, fee as fees, sessions, studio_settings

UPCOMING_DAYS = 30
UNPAID_BACK_DAYS = 60    # how far back an unpaid fee is still chased on this screen


async def _unpaid_fees(g: dict, today: str) -> List[dict]:
    """Sessions that are still on and whose fee nobody has paid or waived."""
    db = g["db"]
    rows = await db.photo_sessions.find(
        {"fee.price": {"$gt": 0}, "fee.paid": {"$ne": True}, "fee.waived": {"$ne": True}},
        {"_id": 0, "session_key": 1, "fee": 1}).to_list(2000)
    by_key = await sessions.bookings_by_key(g, [r["session_key"] for r in rows])
    since = (g["business_today"]() - timedelta(days=UNPAID_BACK_DAYS)).isoformat()
    out = []
    for r in rows:
        bookings = by_key.get(r["session_key"]) or []
        live = sessions.live_of(bookings)
        if not live or any(b.get(fees.HOLD) for b in live):
            continue   # cancelled, or a client's hold (they are paying right now, or it ran out): nothing to chase
        if str(live[0].get("date") or "") < since:
            continue
        out.append({"booking_id": live[0]["id"], "date": live[0].get("date"), "amount": round(float(r["fee"].get("price") or 0), 2)})
    return out


async def _month_money(g: dict, start: str, end: str) -> Dict[str, Any]:
    db = g["db"]
    fees_in = 0.0
    # Fee payments and the money given back for them carry the session they belong to.
    async for row in db.retail_sales.find(
            {"date": {"$gte": start, "$lte": end}, "photo_session_key": {"$type": "string"}}, {"_id": 0, "amount": 1}):
        fees_in += float(row.get("amount") or 0)
    orders = await db.photo_external_sales.find({"order_date": {"$gte": start, "$lte": end}}, {"_id": 0}).to_list(5000)
    pixieset = external_sales.summarize(orders, await external_sales.cutoff(g))
    return {"session_income": round(fees_in, 2), "pixieset_income": pixieset["income"], "pixieset_orders": pixieset["count"],
            "pixieset_net_proceeds": pixieset["net_proceeds"], "month_start": start}


async def build(g: dict, *, with_money: bool) -> Dict[str, Any]:
    await fees.release_lapsed(g)
    today_d = g["business_today"]()
    today, month_start = today_d.isoformat(), today_d.replace(day=1).isoformat()
    ahead = await sessions.listing(g, today, (today_d + timedelta(days=UPCOMING_DAYS)).isoformat())
    on = [s for s in ahead if s["status"] not in sessions.CLOSED and not s["holding"]]
    todays = [s for s in on if s["date"] == today]
    production = await sessions.production(g)
    this_month = await sessions.listing(g, month_start, today)
    unpaid = await _unpaid_fees(g, today)
    cfg = await studio_settings.live_config(g)
    out: Dict[str, Any] = {
        "today": today,
        "today_sessions": todays,
        "upcoming_sessions": [s for s in on if s["date"] > today][:12],
        "counts": {
            "today": len(todays),
            "upcoming": len([s for s in on if s["date"] > today]),
            "unpaid_fees": len(unpaid),
            "awaiting_editing": len([s for s in production if s["status"] in sessions.AWAITING_EDIT]),
            "awaiting_gallery": len([s for s in production if s["status"] in sessions.AWAITING_GALLERY]),
            "overdue_galleries": len([s for s in production if s["overdue"]]),
            "completed_this_month": len([s for s in this_month if s["status"] in ("gallery_delivered", "completed")]),
        },
        "upcoming_days": UPCOMING_DAYS,
        "dashboard_url": cfg["dashboard_url"],
    }
    if with_money:
        out["unpaid_fees_total"] = round(sum(u["amount"] for u in unpaid), 2)
        out["money"] = await _month_money(g, month_start, today)
    return out
