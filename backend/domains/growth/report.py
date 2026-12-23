"""The New Clients report: where new people came from, and whether they stayed.

For every client created in the window, ONE channel, decided in this order
(first answer wins, because the earlier ones are proof and the later ones
are what somebody said):

  1. lead_source.channel — stamped by sign-up / Meet & Greet / inquiry
     (domains/growth/attribution.py), a code beating a ticked box;
  2. a partner code on the client (referred_by_partner_id);
  3. a client's referral code (referred_by_code);
  4. what they picked on their "Tell us about your dog" inquiry;
  5. a walk-in family (the front desk, a Photo Special) with nothing else said;
  6. otherwise "Not asked" — clients from before this existed, or added by staff.

Then for each channel: how many signed up, how many booked a real visit
(a Meet & Greet is not one), and how many actually came (a completed visit).

Separately, "Through the website": every new client whose first contact came
through the public website (lead_source.landing), whatever channel they also
named, by the page they arrived on, so the owner can see which pages bring
paying customers.
"""
from __future__ import annotations

from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Optional

from domains.growth.attribution import LEAD_CHANNELS

EXTRA = {"walk_in": "Walk-in / Photo Special", "unknown": "Not asked"}
# The event form's own "How did you hear about this event?" keys → our channels.
EVENT_HEARD = {"facebook": "facebook", "instagram": "instagram", "friend": "friend", "flyer": "flyer",
               "local_business": "local_business", "other": "other", "client": "existing_client"}


def label(key: str) -> str:
    return LEAD_CHANNELS.get(key) or EXTRA.get(key) or ("Already a client" if key == "existing_client" else key)


def channel_for(client: dict, inquiry_channel: Optional[str] = None) -> str:
    src = client.get("lead_source") or {}
    if src.get("channel") in LEAD_CHANNELS:
        return src["channel"]
    if client.get("referred_by_partner_id"):
        return "partner"
    if client.get("referred_by_code"):
        return "referral"
    if inquiry_channel in LEAD_CHANNELS:
        return inquiry_channel
    if client.get("client_status") == "walk_in":
        return "walk_in"
    return "unknown"


def build(*, clients: Iterable[dict], booked: set, visited: set, inquiry_channel: Dict[str, str],
          partner_names: Dict[str, str], inquiries: Iterable[dict], event_regs: Iterable[dict]) -> Dict[str, Any]:
    rows: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
    partners: Dict[str, Dict[str, Any]] = {}
    total = {"new": 0, "booked": 0, "visited": 0}
    for c in clients:
        ch = channel_for(c, inquiry_channel.get(c.get("id")))
        r = rows.setdefault(ch, {"key": ch, "label": label(ch), "new": 0, "booked": 0, "visited": 0})
        b, v = c.get("id") in booked, c.get("id") in visited
        for target in (r, total):
            target["new"] += 1
            target["booked"] += b
            target["visited"] += v
        pid = c.get("referred_by_partner_id")
        if pid:
            p = partners.setdefault(pid, {"name": partner_names.get(pid, "Partner"), "new": 0, "booked": 0, "visited": 0})
            p["new"] += 1
            p["booked"] += b
            p["visited"] += v
    channels = sorted(rows.values(), key=lambda r: (r["key"] == "unknown", -r["new"], r["label"]))

    web = {"new": 0, "booked": 0, "visited": 0}
    web_pages: Dict[str, Dict[str, Any]] = {}
    for c in clients:
        land = (c.get("lead_source") or {}).get("landing") or {}
        if land.get("site") != "website":
            continue
        b, v = c.get("id") in booked, c.get("id") in visited
        page = land.get("page") or "/"
        p = web_pages.setdefault(page, {"key": page, "label": page, "new": 0, "booked": 0, "visited": 0})
        for target in (web, p):
            target["new"] += 1
            target["booked"] += b
            target["visited"] += v

    inq = {"total": 0, "booked": 0}
    inq_by: Dict[str, int] = {}
    web_inquiries = 0
    for i in inquiries:
        inq["total"] += 1
        web_inquiries += bool(((i.get("landing") or {}).get("site")) == "website")
        inq["booked"] += bool(i.get("client_id") in booked)
        key = i.get("heard_from_channel") or ("other" if (i.get("heard_from") or "").strip() else "unknown")
        inq_by[key] = inq_by.get(key, 0) + 1

    ev_by: Dict[str, int] = {}
    guests = 0
    for g in event_regs:
        guests += 1
        key = EVENT_HEARD.get(g.get("heard_from") or "", "unknown")
        ev_by[key] = ev_by.get(key, 0) + 1

    def _list(d: Dict[str, int]) -> List[Dict[str, Any]]:
        return [{"key": k, "label": label(k), "count": n} for k, n in sorted(d.items(), key=lambda kv: (kv[0] == "unknown", -kv[1]))]

    return {
        "totals": total,
        "channels": channels,
        "partners": sorted(partners.values(), key=lambda p: -p["new"]),
        "inquiries": {**inq, "by_channel": _list(inq_by)},
        "events": {"guests": guests, "by_heard_from": _list(ev_by)},
        "website": {**web, "inquiries": web_inquiries,
                    "pages": sorted(web_pages.values(), key=lambda r: (-r["new"], r["key"]))},
    }


async def gather(db, *, start_iso: str) -> Dict[str, Any]:
    """Read everything the report needs for clients created on/after start_iso."""
    clients = [c async for c in db.clients.find(
        {"created_at": {"$gte": start_iso}},
        {"_id": 0, "id": 1, "lead_source": 1, "referred_by_partner_id": 1, "referred_by_code": 1, "client_status": 1})]
    ids = [c["id"] for c in clients if c.get("id")]
    booked, visited = set(), set()
    if ids:
        async for b in db.bookings.find(
                {"client_id": {"$in": ids}, "status": {"$in": ["pending", "approved", "completed"]},
                 "is_meet_greet": {"$ne": True}},
                {"_id": 0, "client_id": 1, "status": 1}):
            booked.add(b["client_id"])
            if b.get("status") == "completed":
                visited.add(b["client_id"])
    inquiry_channel: Dict[str, str] = {}
    inquiries = []
    async for i in db.inquiries.find({"created_at": {"$gte": start_iso}},
                                     {"_id": 0, "client_id": 1, "heard_from_channel": 1, "heard_from": 1, "landing": 1}):
        inquiries.append(i)
        if i.get("client_id") and i.get("heard_from_channel"):
            inquiry_channel.setdefault(i["client_id"], i["heard_from_channel"])
    if ids:   # an older inquiry from a client created in the window still says where they came from
        async for i in db.inquiries.find({"client_id": {"$in": ids}, "heard_from_channel": {"$nin": [None, ""]}},
                                         {"_id": 0, "client_id": 1, "heard_from_channel": 1}):
            inquiry_channel.setdefault(i["client_id"], i["heard_from_channel"])
    partner_names = {p["id"]: p.get("name") or "" async for p in db.referral_partners.find({}, {"_id": 0, "id": 1, "name": 1})}
    regs = [r async for r in db.event_registrations.find(
        {"created_at": {"$gte": start_iso}, "status": {"$ne": "cancelled"}}, {"_id": 0, "heard_from": 1})]
    return build(clients=clients, booked=booked, visited=visited, inquiry_channel=inquiry_channel,
                 partner_names=partner_names, inquiries=inquiries, event_regs=regs)
