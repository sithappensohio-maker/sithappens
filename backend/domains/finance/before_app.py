"""Income from before the app: business income for the months before the owner used it.

The owner started using the app in mid-May 2026. Their bookings, Register and
Shop sales from then on are already the app's income. Money that came in before
that, read off bank / Venmo / PayPal statements, is entered here once so the
whole year adds up in Finance, the P&L and the Tax Center.

Each entry is a `retail_sales` row with `source_kind = BEFORE_APP_INCOME_KIND`,
because every income total in the app is the sum of bookings plus retail_sales
rows. That puts it in Finance, the P&L PDF, monthly reports, the accountant CSV,
the quarterly / Schedule C estimate and the federal and Ohio estimated tax with
no second path to keep in step. It is filed under its own Finance category
("Income before the app"), carries no sales tax, is never cash (so it can never
reach a drawer), and has no client, so no client ever sees it.

Rules:
  - An owner-set CUTOFF (the first day the app recorded money) must exist, and
    every entry is dated before it. Nothing here can touch a date the app was in use.
  - Entries can be added in a batch. Each may carry an `import_key` (one per
    statement line); a line whose key is already in is skipped, so a batch can be
    re-sent safely. A batch is checked in full before anything is written.
  - The cutoff can't be moved to on or before a date that already has an entry.
"""
import uuid
from datetime import date
from typing import Any, Dict, List, Literal, Optional

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field

from domains.backup import deletion_log

SETTINGS_KEY = "before_app_income_cutoff"
PaidVia = Literal["bank", "venmo", "paypal", "check"]
# How each statement maps onto the app's payment methods. Never "cash": a cash row
# would be counted toward a cash drawer's expected cash.
PAYMENT_METHOD = {"bank": "other", "venmo": "venmo", "paypal": "paypal", "check": "check"}
MAX_BATCH = 2000


def make_before_app_domain(*, api, db, now_iso, business_today, require_admin_and_permission, kind: str):
    finance = require_admin_and_permission("finance_reports")
    deleter = require_admin_and_permission("delete_records")

    class EntryIn(BaseModel):
        date: date
        description: str = Field(min_length=1, max_length=200)
        amount: float = Field(gt=0)
        paid_via: PaidVia = "bank"
        notes: Optional[str] = Field(default="", max_length=500)
        import_key: Optional[str] = Field(default=None, max_length=200)

    class BatchIn(BaseModel):
        entries: List[EntryIn] = Field(min_length=1, max_length=MAX_BATCH)

    class CutoffIn(BaseModel):
        cutoff: date

    async def _cutoff() -> Optional[date]:
        row = await db.settings.find_one({"id": "global"}, {"_id": 0, SETTINGS_KEY: 1}) or {}
        raw = row.get(SETTINGS_KEY)
        try:
            return date.fromisoformat(str(raw)[:10]) if raw else None
        except ValueError:
            return None

    async def _require_before_cutoff(days: List[date]) -> date:
        cutoff = await _cutoff()
        if cutoff is None:
            raise HTTPException(status_code=409, detail=(
                "Set the date you started using the app first. Income before the app can only be "
                "entered for days before it."))
        late = sorted({d for d in days if d >= cutoff})
        if late:
            raise HTTPException(status_code=422, detail=(
                f"{late[0].isoformat()} is on or after {cutoff.isoformat()}, the day you started using the app. "
                "Money from then on is already in the app; only earlier income goes here."))
        return cutoff

    def _doc(e: EntryIn, user: dict) -> dict:
        return {
            "id": str(uuid.uuid4()),
            "source_kind": kind,
            "date": e.date.isoformat(),
            "description": e.description.strip(),
            "amount": round(float(e.amount), 2),
            "quantity": 1,
            "unit_price": None,
            "tax_amount": 0.0,
            "category": "",
            "notes": (e.notes or "").strip(),
            "paid_via": e.paid_via,
            "payment_method": PAYMENT_METHOD[e.paid_via],
            "client_id": None,
            "client_name": "",
            "import_key": (e.import_key or "").strip() or None,
            "created_at": now_iso(),
            "created_by": user.get("id"),
        }

    def _public(row: dict) -> dict:
        keys = ("id", "date", "description", "amount", "paid_via", "notes", "import_key", "created_at")
        return {k: row.get(k) for k in keys}

    @api.get("/admin/before-app-income")
    async def admin_list_before_app_income(_: dict = Depends(finance)):
        rows = await db.retail_sales.find({"source_kind": kind}, {"_id": 0}).sort([("date", 1), ("created_at", 1)]).to_list(20000)
        by_month: Dict[str, Dict[str, Any]] = {}
        for r in rows:
            m = by_month.setdefault(r["date"][:7], {"month": r["date"][:7], "count": 0, "total": 0.0})
            m["count"] += 1
            m["total"] = round(m["total"] + float(r.get("amount") or 0), 2)
        cutoff = await _cutoff()
        return {
            "cutoff": cutoff.isoformat() if cutoff else None,
            "entries": [_public(r) for r in rows],
            "by_month": sorted(by_month.values(), key=lambda m: m["month"]),
            "total": round(sum(float(r.get("amount") or 0) for r in rows), 2),
            "count": len(rows),
        }

    @api.put("/admin/before-app-income/cutoff")
    async def admin_set_before_app_cutoff(body: CutoffIn, _: dict = Depends(finance)):
        if body.cutoff > business_today():
            raise HTTPException(status_code=422, detail="The day you started using the app can't be in the future.")
        latest = await db.retail_sales.find_one({"source_kind": kind}, {"_id": 0, "date": 1}, sort=[("date", -1)])
        if latest and latest["date"] >= body.cutoff.isoformat():
            raise HTTPException(status_code=409, detail=(
                f"There is already income before the app dated {latest['date']}. Pick a day after it, "
                "or remove that entry first."))
        await db.settings.update_one({"id": "global"}, {"$set": {SETTINGS_KEY: body.cutoff.isoformat()}}, upsert=True)
        return {"cutoff": body.cutoff.isoformat()}

    @api.post("/admin/before-app-income")
    async def admin_add_before_app_income(body: BatchIn, user: dict = Depends(finance)):
        """Add one or many entries. All are checked before any is written."""
        await _require_before_cutoff([e.date for e in body.entries])
        keys = [k for k in ((e.import_key or "").strip() for e in body.entries) if k]
        if len(keys) != len(set(keys)):
            raise HTTPException(status_code=422, detail="The same statement line is in this batch twice.")
        existing = set()
        if keys:
            async for r in db.retail_sales.find({"source_kind": kind, "import_key": {"$in": keys}}, {"_id": 0, "import_key": 1}):
                existing.add(r["import_key"])
        added: List[dict] = []
        skipped = 0
        for e in body.entries:
            key = (e.import_key or "").strip()
            if key and key in existing:
                skipped += 1
                continue
            doc = _doc(e, user)
            await db.retail_sales.insert_one(dict(doc))
            added.append(_public(doc))
        return {"added": len(added), "skipped_already_in": skipped,
                "total_added": round(sum(a["amount"] for a in added), 2), "entries": added}

    @api.put("/admin/before-app-income/{entry_id}")
    async def admin_update_before_app_income(entry_id: str, body: EntryIn, _: dict = Depends(finance)):
        row = await db.retail_sales.find_one({"id": entry_id, "source_kind": kind}, {"_id": 0})
        if not row:
            raise HTTPException(status_code=404, detail="That entry was already removed.")
        await _require_before_cutoff([body.date])
        patch = {
            "date": body.date.isoformat(), "description": body.description.strip(),
            "amount": round(float(body.amount), 2), "paid_via": body.paid_via,
            "payment_method": PAYMENT_METHOD[body.paid_via], "notes": (body.notes or "").strip(),
            "updated_at": now_iso(),
        }
        await db.retail_sales.update_one({"id": entry_id, "source_kind": kind}, {"$set": patch})
        return _public({**row, **patch})

    @api.delete("/admin/before-app-income/{entry_id}")
    async def admin_delete_before_app_income(entry_id: str, _: dict = Depends(deleter)):
        deleted = await deletion_log.delete_one(db, "retail_sales", {"id": entry_id, "source_kind": kind})
        if not deleted:
            raise HTTPException(status_code=404, detail="That entry was already removed.")
        return {"ok": True}

    return {
        "BeforeAppEntryIn": EntryIn, "BeforeAppBatchIn": BatchIn, "BeforeAppCutoffIn": CutoffIn,
        "admin_list_before_app_income": admin_list_before_app_income,
        "admin_set_before_app_cutoff": admin_set_before_app_cutoff,
        "admin_add_before_app_income": admin_add_before_app_income,
        "admin_update_before_app_income": admin_update_before_app_income,
        "admin_delete_before_app_income": admin_delete_before_app_income,
    }
