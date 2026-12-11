"""Where a new client came from: a referral code, a partner code, or what
they told us ("How did you hear about us?").

REFERRAL CODES belong to clients (clients.referral_code) and pay the
referrer a free daycare day on the friend's first paid visit — that reward
lives in server._grant_referral_reward_once and is untouched here.

PARTNER CODES belong to a vet, rescue, groomer, apartment complex... (the
`referral_partners` collection). They carry an OFFER the owner wrote for
the new client ("First week of daycare 50% off"). The app does not apply
that offer to any price by itself — staff see it on the client and on the
inquiry, and honour it at checkout. Money is never moved by a code a
stranger typed.

Every door a stranger walks through (sign-up, Meet & Greet request,
"Tell us about your dog") stamps the same `lead_source` on the client, once,
so the New Clients report can count where people really came from.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Dict, Optional

# What a person can tell us about how they heard of the business. The event
# form's own list (events_domain.HEARD_FROM) maps onto these.
LEAD_CHANNELS: Dict[str, str] = {
    "google": "Google search / Maps",
    "facebook": "Facebook",
    "instagram": "Instagram",
    "friend": "A friend or family member",
    "referral": "Client referral code",
    "partner": "Partner (vet, rescue…)",
    "event": "One of our events",
    "drive_by": "Drove or walked by",
    "flyer": "Flyer or poster",
    "local_business": "Another local business",
    "other": "Other",
}
# The channels a person can pick on a form (the two code-driven ones are set by the code itself).
PICKABLE = [k for k in LEAD_CHANNELS if k not in ("referral", "partner")]

CODE_RE = re.compile(r"^[A-Z0-9]{3,20}$")
# Client statuses that still count as "new" — a form they fill in can tell us where they came from.
STILL_NEW = ("prospect", "walk_in", "evaluation_scheduled")


def clean_code(raw: Any) -> str:
    code = re.sub(r"[^A-Za-z0-9]", "", str(raw or "")).upper()
    return code if CODE_RE.match(code) else ""


async def resolve_code(db, raw: Any) -> Optional[Dict[str, Any]]:
    """A code someone typed or followed a link with → who it belongs to.

    Partner first (an owner-chosen word like VALLEYRESCUE), then a client's
    six-letter referral code. Inactive partners and unknown codes are None.
    """
    code = clean_code(raw)
    if not code:
        return None
    p = await db.referral_partners.find_one({"code": code, "active": True}, {"_id": 0})
    if p:
        return {"kind": "partner", "code": code, "partner_id": p["id"], "name": p.get("name") or "",
                "offer": p.get("offer") or ""}
    c = await db.clients.find_one({"referral_code": code, "deleted_at": {"$in": [None, ""]}},
                                  {"_id": 0, "id": 1, "name": 1})
    if c:
        return {"kind": "client", "code": code, "referrer_id": c["id"],
                "name": (c.get("name") or "").split(" ")[0]}
    return None


def lead_source(*, resolved: Optional[dict], heard_from: str = "", detail: str = "", via: str) -> Optional[dict]:
    """The one `lead_source` shape. A code beats what they ticked: it is proof."""
    now = datetime.now(timezone.utc).isoformat()
    if resolved and resolved.get("kind") == "partner":
        return {"channel": "partner", "partner_id": resolved["partner_id"], "detail": resolved.get("name") or "",
                "via": via, "at": now}
    if resolved and resolved.get("kind") == "client":
        return {"channel": "referral", "detail": resolved.get("code") or "", "via": via, "at": now}
    channel = heard_from if heard_from in LEAD_CHANNELS else ("other" if heard_from or detail else "")
    if not channel:
        return None
    text = (detail or ("" if heard_from in LEAD_CHANNELS else heard_from) or "").strip()[:200]
    return {"channel": channel, "detail": text, "via": via, "at": now}


def new_client_fields(*, resolved: Optional[dict], heard_from: str = "", detail: str = "", via: str) -> Dict[str, Any]:
    """Fields for a brand-new client row. `referred_by_code` stays a CLIENT
    code only — the referral reward looks the referrer up by it."""
    out: Dict[str, Any] = {}
    if resolved and resolved.get("kind") == "partner":
        out["referred_by_partner_id"] = resolved["partner_id"]
        out["referral_offer"] = resolved.get("offer") or ""
    src = lead_source(resolved=resolved, heard_from=heard_from, detail=detail, via=via)
    if src:
        out["lead_source"] = src
    return out


async def stamp_existing(db, client_id: str, *, resolved: Optional[dict], heard_from: str = "",
                         detail: str = "", via: str) -> None:
    """An existing record (a prospect reaching out again): fill only what is
    missing. A first touch is never overwritten by a later one, and an
    existing client's referral never changes hands."""
    c = await db.clients.find_one({"id": client_id}, {"_id": 0, "lead_source": 1, "referred_by_partner_id": 1,
                                                      "referred_by_code": 1, "client_status": 1})
    if not c or (c.get("client_status") or "active") not in STILL_NEW:
        # A long-standing client filling in a form is not a new lead.
        return
    fields = new_client_fields(resolved=resolved, heard_from=heard_from, detail=detail, via=via)
    update: Dict[str, Any] = {}
    if fields.get("lead_source") and not c.get("lead_source"):
        update["lead_source"] = fields["lead_source"]
    if c.get("client_status") == "prospect" and not c.get("referred_by_partner_id") and not c.get("referred_by_code"):
        if fields.get("referred_by_partner_id"):
            update["referred_by_partner_id"] = fields["referred_by_partner_id"]
            update["referral_offer"] = fields.get("referral_offer", "")
        elif resolved and resolved.get("kind") == "client":
            update["referred_by_code"] = resolved["code"]
    if update:
        await db.clients.update_one({"id": client_id}, {"$set": update})
