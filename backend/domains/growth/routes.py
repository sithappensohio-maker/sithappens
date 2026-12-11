"""Growth routes: partner codes (admin) and the public code lookup.

  GET    /admin/growth/partners          list + how many each one sent
  POST   /admin/growth/partners          add one
  PATCH  /admin/growth/partners/{id}     rename, change the offer, switch off
  GET    /public/referral/{code}         what a referral/partner link should say

Admin routes need the `settings` permission. A partner is never deleted
(clients point at it); it is switched off instead, and its code stops working.
"""
from __future__ import annotations

import uuid
from typing import Any, Dict, Optional

from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel, Field

from domains.growth import attribution


class PartnerIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    code: str = Field(min_length=3, max_length=24)
    offer: str = Field(default="", max_length=200)
    active: bool = True


class PartnerPatch(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    offer: Optional[str] = Field(default=None, max_length=200)
    active: Optional[bool] = None


def register_growth_routes(*, api, server_globals: dict) -> None:
    def _s(name):
        return server_globals[name]

    db = _s("db")
    perm = _s("require_admin_and_permission")("settings")

    async def _stats() -> Dict[str, Dict[str, int]]:
        out: Dict[str, Dict[str, int]] = {}
        clients: Dict[str, str] = {}
        async for c in db.clients.find({"referred_by_partner_id": {"$nin": [None, ""]}},
                                       {"_id": 0, "id": 1, "referred_by_partner_id": 1}):
            clients[c["id"]] = c["referred_by_partner_id"]
            out.setdefault(c["referred_by_partner_id"], {"clients": 0, "booked": 0, "visited": 0})["clients"] += 1
        if clients:
            booked, visited = set(), set()
            async for b in db.bookings.find(
                    {"client_id": {"$in": list(clients)}, "status": {"$in": ["pending", "approved", "completed"]}},
                    {"_id": 0, "client_id": 1, "status": 1}):
                booked.add(b["client_id"])
                if b.get("status") == "completed":
                    visited.add(b["client_id"])
            for cid, pid in clients.items():
                out[pid]["booked"] += cid in booked
                out[pid]["visited"] += cid in visited
        return out

    async def _code_taken(code: str, except_id: str = "") -> bool:
        if await db.referral_partners.find_one({"code": code, "id": {"$ne": except_id}}, {"_id": 1}):
            return True
        return bool(await db.clients.find_one({"referral_code": code}, {"_id": 1}))

    @api.get("/admin/growth/partners")
    async def list_partners(_: dict = Depends(perm)):
        stats = await _stats()
        rows = await db.referral_partners.find({}, {"_id": 0}).sort("created_at", -1).to_list(500)
        for r in rows:
            r["stats"] = stats.get(r["id"], {"clients": 0, "booked": 0, "visited": 0})
        return {"partners": rows}

    @api.post("/admin/growth/partners")
    async def create_partner(body: PartnerIn, user: dict = Depends(perm)):
        code = attribution.clean_code(body.code)
        if not code:
            raise HTTPException(status_code=400, detail="Use 3 to 20 letters or numbers for the code, like VALLEYRESCUE.")
        if await _code_taken(code):
            raise HTTPException(status_code=409, detail=f"The code {code} is already in use. Pick another.")
        row = {"id": str(uuid.uuid4()), "name": body.name.strip(), "code": code, "offer": body.offer.strip(),
               "active": body.active, "created_at": _s("now_iso")(), "created_by": user.get("name") or ""}
        await db.referral_partners.insert_one(dict(row))
        row["stats"] = {"clients": 0, "booked": 0, "visited": 0}
        return row

    @api.patch("/admin/growth/partners/{partner_id}")
    async def update_partner(partner_id: str, body: PartnerPatch, _: dict = Depends(perm)):
        row = await db.referral_partners.find_one({"id": partner_id}, {"_id": 0})
        if not row:
            raise HTTPException(status_code=404, detail="Partner not found.")
        update: Dict[str, Any] = {k: (v.strip() if isinstance(v, str) else v)
                                  for k, v in body.model_dump(exclude_unset=True).items() if v is not None}
        if update:
            update["updated_at"] = _s("now_iso")()
            await db.referral_partners.update_one({"id": partner_id}, {"$set": update})
            row.update(update)
        row["stats"] = (await _stats()).get(partner_id, {"clients": 0, "booked": 0, "visited": 0})
        return row

    @api.get("/public/lead-channels")
    async def public_lead_channels():
        """The "How did you hear about us?" choices every public form shows."""
        return {"channels": [{"key": k, "label": attribution.LEAD_CHANNELS[k]} for k in attribution.PICKABLE]}

    @api.get("/analytics/new-clients")
    async def analytics_new_clients(days: int = 90, _: dict = Depends(_s("require_admin_and_permission")("finance_reports"))):
        """Analytics → New Clients: where people came from and whether they booked (domains/growth/report.py)."""
        from datetime import datetime, timedelta, timezone
        from domains.growth import report
        days = max(7, min(int(days or 90), 730))
        start = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        return {"days": days, "start": start, **(await report.gather(db, start_iso=start))}

    @api.get("/public/referral/{code}")
    async def public_referral(code: str, request: Request):
        """What a referral or partner link's welcome banner says. A client's
        code reveals nothing about the client — just that a friend sent you."""
        await _s("_enforce_rate_limit")(request, "public_referral", _s("_client_ip")(request),
                                        limit=60, window_seconds=60)
        hit = await attribution.resolve_code(db, code)
        if not hit:
            raise HTTPException(status_code=404, detail="Unknown code.")
        if hit["kind"] == "partner":
            return {"kind": "partner", "code": hit["code"], "name": hit["name"], "offer": hit["offer"]}
        return {"kind": "client", "code": hit["code"]}
