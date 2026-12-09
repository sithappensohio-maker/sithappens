"""ShootProof orders, brought into Gallery Sales by themselves (stage 3).

Customers buy prints and digitals in their ShootProof gallery and pay
ShootProof. Until now the owner typed each order into Gallery Sales by hand
(external_sales.py). This reads them from ShootProof instead, through the
studio's connection (shootproof.py), and records each as a Gallery Sales
order, so it counts as income the same way a hand-entered one always has.

When: by itself every few hours (the scheduler, `run_scheduled`), and when
staff press "Bring in ShootProof orders" (`bring_in`). Both are the same
call and safe to repeat: an order is recorded once, by its ShootProof order
number, and brought up to date on later runs.

What is taken from ShootProof, and what is the owner's:

  ShootProof's (rewritten on every run): the order date, the sale (gross),
    discounts, sales tax, the customer's name, whether ShootProof itself sent
    the sales tax to the state, and the payout date once ShootProof has paid
    it out (filled in only when the owner hasn't typed one).
  The owner's (never touched by a run): lab costs and fees (ShootProof's API
    doesn't give them), notes, and who the order is for once the owner has
    changed it.

  * Only PAID orders are recorded. An order cancelled after it was recorded
    is kept, with all of its money given back, so the month it was in stays
    true and nothing is counted.
  * gross = ShootProof's grand total + its discounts - its sales tax: what
    the customer was charged for the order before discounts and tax.
    ShootProof's docs don't say whether shipping is inside the grand total;
    the first real orders are to be checked against ShootProof's own page.
  * Who it was for: the gallery it was bought from, when this app made that
    gallery (a session's, a Galleries-tab one, or a photo order's), else a
    customer on file with the same email address, else just the name on the
    order.
  * An order dated before the day the studio started using the app is kept
    and not counted, exactly as a hand-entered one (external_sales.cutoff).
"""
from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import HTTPException

from domains.photography import external_sales, providers, shootproof

_log = logging.getLogger(__name__)

PAGE_ROWS = 100
MAX_PAGES = 30                    # 3,000 orders a run at most; a studio's whole history fits
FIRST_LOOK_BACK_DAYS = 365        # the first run reaches back a year (or to the day the app was started, if later)
LOOK_AGAIN_DAYS = 45              # later runs re-read the last weeks too: cancellations and payouts arrive late
EVERY = timedelta(hours=3)        # how often the scheduler brings them in
RETRY = timedelta(minutes=30)     # ...and how soon it tries again after a run that failed
SYNC_ROW = "shootproof_orders"    # `system_runs` row: when it last ran, and what it found
GONE = ("canceled", "deleted")
_running = asyncio.Lock()


def _local_day(g: dict, stamp: Any) -> str:
    try:
        return datetime.fromisoformat(str(stamp).replace("Z", "+00:00")).astimezone(g["BUSINESS_TZ"]).date().isoformat()
    except (TypeError, ValueError):
        return ""


def _money(raw: Any) -> float:
    try:
        return round(float(raw or 0), 2)
    except (TypeError, ValueError):
        return 0.0


async def _galleries_by_event(g: dict, event_ids: List[str]) -> Dict[str, dict]:
    """For each ShootProof gallery this app made: who it is for in this app."""
    db = g["db"]
    out: Dict[str, dict] = {}
    if not event_ids:
        return out
    async for gal in db.photo_galleries.find({"shootproof.event_id": {"$in": event_ids}},
                                             {"_id": 0, "shootproof.event_id": 1, "client_id": 1, "booking_id": 1, "session_key": 1}):
        out[str(gal["shootproof"]["event_id"])] = {"client_id": gal.get("client_id") or None, "booking_id": gal.get("booking_id") or None,
                                                   "session_key": gal.get("session_key") or None}
    for coll in ("photo_special_orders", "event_photo_orders"):
        async for o in db[coll].find({"shootproof.event_id": {"$in": event_ids}},
                                     {"_id": 0, "shootproof.event_id": 1, "client_id": 1, "primary_contact": 1}):
            out.setdefault(str(o["shootproof"]["event_id"]), {"client_id": o.get("client_id") or None, "booking_id": None,
                                                              "session_key": None, "name": o.get("primary_contact") or ""})
    return out


async def _clients_by_email(g: dict, emails: List[str]) -> Dict[str, str]:
    db = g["db"]
    wanted = sorted({e.strip().lower() for e in emails if e and "@" in e})
    if not wanted:
        return {}
    out: Dict[str, str] = {}
    async for c in db.clients.find({"email": {"$in": wanted}, "deleted_at": {"$in": [None, ""]}}, {"_id": 0, "id": 1, "email": 1}):
        out.setdefault(str(c.get("email") or "").strip().lower(), c["id"])
    return out


async def _read_orders(g: dict, brand: str, since_day: str) -> List[dict]:
    """ShootProof's orders, newest first, back to `since_day`."""
    found: List[dict] = []
    for page in range(1, MAX_PAGES + 1):
        listing = await shootproof.call(g, "GET", f"/brand/{brand}/order",
                                        params={"page": page, "rows": PAGE_ROWS, "sortBy": "created", "sortType": "desc"})
        items = [i for i in listing.get("items") or [] if isinstance(i, dict)]
        found.extend(i for i in items if _local_day(g, i.get("created")) >= since_day)
        if len(items) < PAGE_ROWS or (items and _local_day(g, items[-1].get("created")) < since_day):
            break
    return found


def _fields(g: dict, order: dict) -> Dict[str, Any]:
    """ShootProof's part of a Gallery Sales order (see the module's notes)."""
    tax = _money(order.get("salesTax"))
    discounts = _money(order.get("adjustment"))
    gross = round(_money(order.get("grandTotal")) + discounts - tax, 2)
    shipping = round(_money(order.get("shippingCharge")) + _money(order.get("shippingSurcharge")), 2)
    out: Dict[str, Any] = {
        "order_date": _local_day(g, order.get("created")) or g["business_today"]().isoformat(),
        "gross": max(gross, 0.0), "discounts": min(discounts, max(gross, 0.0)), "sales_tax": tax,
        "customer_name": str(order.get("customerName") or "").strip()[:160],
        "site_remits_tax": bool(order.get("isAutomaticSalesTax")),
        "shootproof": {"order_id": str(order.get("id")), "event_id": str(order.get("eventId") or ""), "event_name": str(order.get("eventName") or "")[:200],
                       "status": order.get("orderStatus") or "", "payment_status": order.get("paymentStatus") or "", "shipping": shipping,
                       "email": str(order.get("customerEmail") or "").strip().lower()[:200]},
    }
    if order.get("profitReleased") and order.get("profitReleaseDate"):
        out["released_on"] = _local_day(g, order.get("profitReleaseDate"))
    return out


async def _record(g: dict, order: dict, who: Dict[str, Any], cutoff_day: str) -> str:
    """Record or bring up to date one ShootProof order. Returns what happened:
    "added", "updated", "unchanged", "cancelled" or "skipped"."""
    db = g["db"]
    ref = str(order.get("id") or "").strip()
    if not ref:
        return "skipped"
    key = external_sales.ref_key(ref)
    existing = await db.photo_external_sales.find_one({"provider": providers.SHOOTPROOF.key, "order_ref_key": key}, {"_id": 0})
    gone = str(order.get("orderStatus") or "") in GONE
    paid = order.get("paymentStatus") == "paid" or bool(order.get("isPaid"))
    if not existing and (gone or not paid):
        return "skipped"                     # never paid, or cancelled before it was ever recorded: nothing to count
    theirs = _fields(g, order)
    released = theirs.pop("released_on", None)
    now = g["now_iso"]()
    if existing:
        doc = {**existing, **theirs}
        if gone:   # cancelled after it was recorded: all of its money went back
            doc["refunds"] = round(doc["gross"] - doc["discounts"], 2)
        elif float(doc.get("refunds") or 0) > round(doc["gross"] - doc["discounts"], 2):
            doc["refunds"] = round(doc["gross"] - doc["discounts"], 2)
        if released and not doc.get("paid_out_on"):
            doc["paid_out_on"] = released
        if not existing.get("client_set_by_owner") and not existing.get("client_id") and who.get("client_id"):
            doc.update({k: who.get(k) for k in ("client_id", "booking_id", "session_key")})
        watched = ("order_date", "gross", "discounts", "sales_tax", "refunds", "customer_name", "site_remits_tax", "paid_out_on", "client_id", "shootproof")
        if all(existing.get(k) == doc.get(k) for k in watched):
            return "unchanged"
        doc.update({"updated_at": now, "updated_by": "ShootProof"})
        await db.photo_external_sales.update_one({"id": existing["id"]}, {"$set": {k: v for k, v in doc.items() if k != "_id"}})
        await external_sales._sync_income(g, doc, cutoff_day)
        return "cancelled" if gone and float(existing.get("refunds") or 0) != doc["refunds"] else "updated"
    doc = {"id": str(uuid.uuid4()), "provider": providers.SHOOTPROOF.key, "order_ref": ref, "order_ref_key": key,
           "costs": 0.0, "fees": 0.0, "refunds": 0.0, "paid_out_on": released, "notes": "",
           "client_id": who.get("client_id"), "booking_id": who.get("booking_id"), "session_key": who.get("session_key"),
           "source": "shootproof", "created_at": now, "created_by": "ShootProof", "updated_at": now, **theirs}
    if not doc["customer_name"] and who.get("name"):
        doc["customer_name"] = who["name"][:160]
    try:
        await db.photo_external_sales.insert_one(dict(doc))
    except Exception as exc:   # the same order brought in by two runs at once: the other one has it
        if "duplicate" in str(exc).lower():
            return "unchanged"
        raise
    try:
        await external_sales._sync_income(g, doc, cutoff_day)
    except Exception:
        await db.photo_external_sales.delete_one({"id": doc["id"]})   # never an order shown as counted that no total counts
        raise
    return "added"


async def status(g: dict) -> dict:
    """When orders were last brought in, and what that run found."""
    row = await g["db"].system_runs.find_one({"_id": SYNC_ROW}, {"_id": 0}) or {}
    return {k: row.get(k) for k in ("ran_at", "ok", "added", "updated", "cancelled", "unchanged", "error", "since")}


async def bring_in(g: dict, *, look_back_days: Optional[int] = None) -> dict:
    """Read ShootProof's orders and record the paid ones in Gallery Sales.
    Returns how many were added, updated and cancelled. Raises HTTPException
    when ShootProof isn't connected or can't be read; nothing half-done is
    left either way (each order is recorded on its own)."""
    db = g["db"]
    state = await shootproof.status(g)
    if not state["connected"]:
        raise HTTPException(status_code=409, detail="ShootProof isn't connected. Connect it in Photography Studio, Settings.")
    if not state["brand"]:
        raise HTTPException(status_code=409, detail="Choose which ShootProof studio this app works with (Photography Studio, Settings) first.")
    async with _running:
        today = g["business_today"]()
        cutoff_day = await external_sales.cutoff(g)
        last = await status(g)
        if look_back_days is not None:
            since = (today - timedelta(days=look_back_days)).isoformat()
        elif last.get("ok") and last.get("ran_at"):
            since = (date.fromisoformat(_local_day(g, last["ran_at"]) or today.isoformat()) - timedelta(days=LOOK_AGAIN_DAYS)).isoformat()
        else:
            since = max((today - timedelta(days=FIRST_LOOK_BACK_DAYS)).isoformat(), cutoff_day or "")
        counts = {"added": 0, "updated": 0, "cancelled": 0, "unchanged": 0, "skipped": 0}
        try:
            orders = await _read_orders(g, state["brand"]["id"], since)
        except shootproof.ShootProofError as exc:
            await db.system_runs.update_one({"_id": SYNC_ROW}, {"$set": {"ran_at": g["now_iso"](), "ok": False, "error": str(exc)[:300]}}, upsert=True)
            raise HTTPException(status_code=409 if exc.reconnect else 424, detail=f"ShootProof's orders couldn't be read. {exc}")
        whose = await _galleries_by_event(g, [str(o.get("eventId")) for o in orders if o.get("eventId") not in (None, "")])
        emails = await _clients_by_email(g, [str(o.get("customerEmail") or "") for o in orders])
        for order in orders:
            who = dict(whose.get(str(order.get("eventId") or ""), {}))
            if not who.get("client_id"):
                cid = emails.get(str(order.get("customerEmail") or "").strip().lower())
                if cid:
                    who["client_id"] = cid
            try:
                counts[await _record(g, order, who, cutoff_day)] += 1
            except Exception as exc:   # one order that can't be recorded never stops the rest
                _log.warning("shootproof: order %s couldn't be recorded: %s", order.get("id"), exc)
                counts["skipped"] += 1
        result = {"ran_at": g["now_iso"](), "ok": True, "error": "", "since": since, **counts}
        await db.system_runs.update_one({"_id": SYNC_ROW}, {"$set": result}, upsert=True)
        return result


async def run_scheduled(g: dict) -> Optional[dict]:
    """The scheduler's tick: every few hours, while ShootProof is connected. Never raises."""
    try:
        if not await shootproof.connected(g):
            return None
        last = await status(g)
        if last.get("ran_at"):
            try:
                if datetime.now(timezone.utc) - datetime.fromisoformat(str(last["ran_at"]).replace("Z", "+00:00")) < (EVERY if last.get("ok") else RETRY):
                    return None
            except ValueError:
                pass
        return await bring_in(g)
    except Exception as exc:
        _log.warning("shootproof: bringing in orders failed: %s", exc)
        return None
