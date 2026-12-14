"""Photo orders — one photo-package sales engine for anything that sells photos.

An "owner" is whatever the photos were taken at: a public event (Trunk or
Treat) or a Photo Special (Howl-O-Ween, Christmas, ...). Every owner carries
its own editable price list (`photo_packages`) and gets the same routes under
its own admin path:

    GET    <base>/{owner_id}/photo-orders/summary
    GET    <base>/{owner_id}/photo-orders
    POST   <base>/{owner_id}/photo-orders
    GET    <base>/{owner_id}/photo-orders/{oid}
    PATCH  <base>/{owner_id}/photo-orders/{oid}
    DELETE <base>/{owner_id}/photo-orders/{oid}
    POST   <base>/{owner_id}/photo-orders/{oid}/preview
    POST   <base>/{owner_id}/photo-orders/{oid}/checkout
    POST   <base>/{owner_id}/photo-orders/{oid}/send
    GET    <base>/{owner_id}/photo-orders.csv

Money never goes around the register: each package sells through one hidden
`pos_products` row, and checkout calls the canonical POS sale, so receipts,
drawer, sales tax and the P&L treat a photo package exactly like merchandise.
Nothing is handed over on the spot; an order is a delivery promise that ends
with a download link emailed to the customer (and a framed print, if bought).

With the studio's ShootProof account connected, a paid order can be given a
gallery of its own there (POST <base>/{owner_id}/photo-orders/{oid}/shootproof-gallery):
the photos that customer bought, free to download. Its link becomes the
order's download link, and Send switches the gallery on before emailing it.
All of that lives in domains/photography/shootproof_galleries.py; pasting any
other link still works exactly as before.

The next photo event is new configuration, never a new build.
"""
from __future__ import annotations

import csv
import io
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Literal, Optional

from fastapi import Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, EmailStr, Field
from pymongo import ReturnDocument

import email_service
from domains.backup import deletion_log
from domains.pos import given_back
from domains.photography import photo_use

# "refunded": every dollar of the order's register sale went back (a void, a
# return, or a refund against its receipt). The order stays as the record and
# is never paid, sent or printed again (audit #28, owner's choice B).
PHOTO_ORDER_STATUSES = ("ordered", "paid", "ready", "sent", "refunded")
PAID_STATUSES = ("paid", "ready", "sent")
PRINT_STATUSES = ("none", "pending", "ready", "picked_up", "mailed")
# Photos are paid for before they are taken, so an order starts with no photo
# numbers. "Waiting for photos" is the one rule for who is still to be
# photographed: paid, and no photo numbers written on the order yet. The list
# filter, the count and the flag on each order all read it from here.
WAITING_FOR_PHOTOS = "waiting_photos"
WAITING_FOR_PHOTOS_QUERY = {"status": "paid", "shot_ref": {"$in": ["", None]}}


def waiting_for_photos(order: dict) -> bool:
    return order.get("status") == "paid" and not (order.get("shot_ref") or "").strip()
PREFIX_RE = re.compile(r"^[A-Z0-9][A-Z0-9-]{1,11}$")
def order_items(o: dict) -> List[dict]:
    """The packages on an order. An order saved before orders could hold
    several has only the one package in its flat fields."""
    if o.get("items"):
        return o["items"]
    pkg = o.get("package") or {}
    return [{"key": o.get("package_key"), "name": o.get("package_name"), "price": float(o.get("package_price") or 0),
             "qty": int(o.get("qty") or 1), "digitals": int(pkg.get("digitals") or 0), "print": pkg.get("print") or "",
             "product_id": pkg.get("product_id")}]


def _package_fields(items: List[dict]) -> Dict[str, Any]:
    """The flat package fields every list, count, report and email reads,
    written from the order's items. One package keeps its old shape exactly
    (name, price, qty). Several read as one: the names joined, the price the
    whole list price, qty 1, digitals added up, the prints listed."""
    if len(items) == 1:
        it = items[0]
        return {"items": items, "package_key": it["key"], "package_name": it["name"], "package_price": it["price"], "qty": it["qty"],
                "package": {"digitals": it["digitals"], "print": it["print"], "product_id": it["product_id"]}}
    return {
        "items": items,
        "package_key": items[0]["key"],
        "package_name": " + ".join(f"{it['name']} × {it['qty']}" if it["qty"] > 1 else it["name"] for it in items),
        "package_price": round(sum(it["price"] * it["qty"] for it in items), 2),
        "qty": 1,
        "package": {"digitals": sum(it["digitals"] * it["qty"] for it in items),
                    "print": ", ".join(it["print"] for it in items if it["print"]),
                    "product_id": items[0]["product_id"]},
    }


# What the register and the sales-tax records say about a package sold with no tax.
NO_TAX_REASON = "Photo package marked not taxable by the owner"


def package_tax(pkg: dict) -> Dict[str, Any]:
    """The two fields the register reads to decide tax on a package's hidden
    product. The package's own switch is the one place this is decided."""
    taxed = bool(pkg.get("taxable", True))
    return {"taxable": taxed, "tax_exempt_reason": None if taxed else NO_TAX_REASON}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _digits(value: Optional[str]) -> str:
    return re.sub(r"\D", "", value or "")


def _clean(value: Optional[str], limit: int) -> str:
    return re.sub(r"\s+", " ", (value or "")).strip()[:limit]


def _search_re(term: str) -> Dict[str, str]:
    return {"$regex": re.escape(term), "$options": "i"}


def _slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")[:40] or "package"


# ---------------------------------------------------------------------------
# Input models
# ---------------------------------------------------------------------------
class PhotoPackageIn(BaseModel):
    key: Optional[str] = Field(default=None, max_length=40)
    name: str = Field(min_length=1, max_length=80)
    price: float = Field(ge=0, le=10000)
    digitals: int = Field(default=0, ge=0, le=50)
    print: str = Field(default="", max_length=20)
    popular: bool = False
    # Whether the register charges sales tax on this package. On unless the
    # owner switches it off (their accountant's call, e.g. photos delivered
    # only as downloads). A package saved before this existed is taxed.
    taxable: bool = True


class PhotoOrderPackageIn(BaseModel):
    key: str = Field(min_length=1, max_length=40)
    qty: int = Field(default=1, ge=1, le=10)


class PhotoOrderIn(BaseModel):
    # What the order is linked to, if anything: an event registration or a
    # Photo Special reservation (booking). A walk-up has neither.
    registration_id: Optional[str] = Field(default=None, max_length=80)
    booking_id: Optional[str] = Field(default=None, max_length=80)
    client_id: Optional[str] = Field(default=None, max_length=80)
    primary_contact: str = Field(min_length=2, max_length=120)
    email: EmailStr
    phone: str = Field(default="", max_length=40)
    dogs: List[str] = Field(default_factory=list, max_length=10)
    contestant_numbers: List[int] = Field(default_factory=list, max_length=10)
    shot_ref: str = Field(default="", max_length=120)
    # One package (package_key + qty), or several on one order: `packages`,
    # e.g. a digital package plus a print add-on. When `packages` is given it
    # is the order and package_key/qty are ignored.
    package_key: Optional[str] = Field(default=None, max_length=40)
    qty: int = Field(default=1, ge=1, le=10)
    packages: List[PhotoOrderPackageIn] = Field(default_factory=list, max_length=10)
    notes: str = Field(default="", max_length=500)
    # May we post their photos? None = not asked here: the order takes the
    # answer from the registration or reservation it is linked to.
    photo_use: Optional[bool] = None


class PhotoOrderPatchIn(BaseModel):
    primary_contact: Optional[str] = Field(default=None, min_length=2, max_length=120)
    email: Optional[EmailStr] = None
    phone: Optional[str] = Field(default=None, max_length=40)
    dogs: Optional[List[str]] = Field(default=None, max_length=10)
    shot_ref: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    status: Optional[Literal["paid", "ready"]] = None  # ready ⇄ paid only; "sent" comes from /send, "paid" from /checkout
    print_status: Optional[Literal["none", "pending", "ready", "picked_up", "mailed"]] = None
    delivery_link: Optional[str] = Field(default=None, max_length=2000)
    photo_use: Optional[bool] = None   # staff recording a yes or a no


class PhotoTenderIn(BaseModel):
    # "card" records a card taken some other way. "stripe_terminal" is a real
    # charge on the card reader: `provider_ref` is the Stripe PaymentIntent the
    # reader charged, which the register sale re-checks with Stripe and uses
    # once (see PosSaleTenderIn) — this engine never trusts or charges a card.
    method: Literal["cash", "card", "check", "venmo", "paypal", "other", "stripe_terminal"]
    amount: float = Field(gt=0)
    tendered_amount: Optional[float] = Field(default=None, ge=0)
    notes: Optional[str] = Field(default=None, max_length=500)
    provider_ref: Optional[str] = Field(default=None, max_length=200)


class PhotoCheckoutIn(BaseModel):
    tenders: List[PhotoTenderIn] = Field(min_length=1)
    idempotency_key: str = Field(min_length=8, max_length=128)
    workstation_id: Optional[str] = Field(default=None, max_length=100)


class PhotoSendIn(BaseModel):
    delivery_link: str = Field(min_length=8, max_length=2000)
    message: str = Field(default="", max_length=500)


# ---------------------------------------------------------------------------
# Package list
# ---------------------------------------------------------------------------
def normalize_packages(packages: List[PhotoPackageIn], existing: Optional[List[dict]]) -> List[dict]:
    """The owner's price list as saved from an editor. The hidden register
    product each package already sells through survives an edit (matched by
    key), so renaming or repricing a package never orphans its sales."""
    old = {pk.get("key"): pk for pk in (existing or [])}
    seen: set = set()
    out = []
    for pk in packages:
        key = (pk.key or _slugify(pk.name)).strip().lower()[:40] or _slugify(pk.name)
        if key in seen:
            raise HTTPException(status_code=422, detail=f"Two photo packages share the key '{key}'.")
        seen.add(key)
        out.append({"key": key, "name": _clean(pk.name, 80), "price": round(float(pk.price), 2), "digitals": int(pk.digitals),
                    "print": _clean(pk.print, 20), "popular": bool(pk.popular), "taxable": bool(pk.taxable),
                    "product_id": (old.get(key) or {}).get("product_id")})
    return out


def clean_order_prefix(value: Optional[str], default: str) -> str:
    prefix = (value or "").strip().upper() or default
    if not PREFIX_RE.match(prefix):
        raise HTTPException(status_code=422, detail="Order number prefix: 2 to 12 capital letters, numbers or dashes.")
    return prefix


def public_packages(owner: dict) -> List[dict]:
    """The price list as a customer may see it — no internal ids."""
    return [{"name": pk.get("name"), "price": pk.get("price"), "digitals": int(pk.get("digitals") or 0),
             "print": pk.get("print") or "", "popular": bool(pk.get("popular"))}
            for pk in owner.get("photo_packages") or []]


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------
LinkResolver = Callable[[dict, PhotoOrderIn], Awaitable[Dict[str, Any]]]


def _server_globals() -> dict:
    """The app's own globals, which the ShootProof code is written against. Read late: server imports this module."""
    import server
    return vars(server)


async def _shootproof_ready() -> dict:
    """Whether "Create ShootProof gallery" can be offered on these orders. Never fails a list of orders."""
    try:
        from domains.photography import shootproof_galleries
        return await shootproof_galleries.ready_words(_server_globals())
    except Exception:
        return {"ready": False, "for_sale": False, "price_sheet_name": ""}


def register_photo_order_routes(
    *, api, db, logger, manage, base: str,
    load_owner: Callable[[str], Awaitable[dict]],
    owners_collection: str, orders_collection: str, owner_field: str, product_tag: str,
    order_prefix: Callable[[dict], str], resolve_link: LinkResolver, csv_link_columns: List[tuple],
    create_pos_sale=None, price_pos_cart=None, require_take_payments=None,
    pos_sale_model=None, pos_line_model=None, pos_tender_model=None,
) -> Dict[str, Any]:
    """Register the photo-order routes for one kind of owner.

    `resolve_link(owner, body)` validates whatever the order is linked to and
    returns the extra fields to store on the order (always including
    `client_id`). `csv_link_columns` is `[(header, order_field), ...]` for
    those fields in the export."""
    owners = db[owners_collection]
    orders = db[orders_collection]
    path = f"{base}/{{owner_id}}/photo-orders"
    use_kind = "event" if owner_field == "event_id" else "special"

    async def _linked_photo_use(link: dict) -> Optional[dict]:
        """The photo-use answer on the registration or reservation an order
        is linked to, if it has one."""
        if link.get("registration_id"):
            row = await db.event_registrations.find_one({"id": link["registration_id"]}, {"_id": 0, "photo_use": 1})
        elif link.get("booking_id"):
            row = await db.bookings.find_one({"id": link["booking_id"]}, {"_id": 0, "photo_use": 1})
        else:
            return None
        got = (row or {}).get("photo_use")
        return got if isinstance(got, dict) else None

    async def _next_seq(owner_id: str) -> int:
        row = await db.event_counters.find_one_and_update(
            {"_id": f"{owner_id}:photo"}, {"$inc": {"seq": 1}}, upsert=True, return_document=ReturnDocument.AFTER)
        return int(row["seq"])

    async def _product_for(owner: dict, pkg: dict) -> str:
        """The hidden register product a package sells through. Created on
        first use and kept in step with the package's name and price."""
        title = owner.get("photos_title") or owner.get("name") or "Event photos"
        name = f"{title} — {pkg['name']}"
        pid = pkg.get("product_id")
        prod = await db.pos_products.find_one({"id": pid}, {"_id": 0, "id": 1}) if pid else None
        fields = {"name": name, "price": float(pkg["price"]), "category": "Event photos", **package_tax(pkg),
                  "description": f"{owner.get('name') or 'Event'} photo package", "active": True, "track_inventory": False,
                  "show_online": False, "show_at_register": False, "sales_destination": "internal",
                  product_tag: {owner_field: owner["id"], "key": pkg["key"]}, "updated_at": _now_iso()}
        if prod:
            await db.pos_products.update_one({"id": pid}, {"$set": fields})
            return pid
        pid = str(uuid.uuid4())
        await db.pos_products.insert_one({"id": pid, "sku": None, "cost": None, "low_stock_threshold": None, "stock_on_hand": 0,
                                          "created_at": _now_iso(), **fields})
        await owners.update_one({"id": owner["id"], "photo_packages.key": pkg["key"]}, {"$set": {"photo_packages.$.product_id": pid}})
        return pid

    def _order_row(o: dict) -> dict:
        o = {k: v for k, v in o.items() if k != "_id"}
        o["list_total"] = round(float(o.get("package_price") or 0) * int(o.get("qty") or 1), 2)
        o["print"] = (o.get("package") or {}).get("print") or ""
        o["digitals"] = int((o.get("package") or {}).get("digitals") or 0)
        o["refunded_amount"] = round(float(o.get("refunded_amount") or 0), 2)
        o["waiting_for_photos"] = waiting_for_photos(o)
        o["photo_use_ok"] = photo_use.given(o.get("photo_use"))
        return o

    async def _refresh(owner_id: str, oid: Optional[str] = None) -> None:
        """Money given back at the register on a paid order's sale reaches the
        order, whichever way it went back (a void, a return, a refund against
        its receipt): all of it — or every item back — makes the order
        Refunded; part of it comes off what the order counts as revenue. Read
        from the register each time the orders are, so it also catches money
        that went back before this existed, it heals a Refunded order that
        something flipped back, and a Refunded order whose refund was deleted
        as a mistake goes back to what it was."""
        query: Dict[str, Any] = {owner_field: owner_id, "status": {"$in": [*PAID_STATUSES, "refunded"]}, "pos_sale_id": {"$nin": [None, ""]}}
        if oid:
            query["id"] = oid
        rows = await orders.find(query, {"_id": 0, "id": 1, "pos_sale_id": 1, "total": 1, "status": 1, "refunded_amount": 1,
                                         "status_before_refund": 1}).to_list(5000)
        ids = [r["pos_sale_id"] for r in rows]
        back = await given_back.by_sale(db, ids) if rows else {}
        undone = await given_back.undone_by_items(db, ids) if rows else set()
        for r in rows:
            given = back.get(r["pos_sale_id"], (0.0, 0.0))[0]
            full = r["pos_sale_id"] in undone or (given > 0 and given >= round(float(r.get("total") or 0), 2) - 0.005)
            was = r.get("status")
            if full == (was == "refunded") and abs(given - float(r.get("refunded_amount") or 0)) < 0.005:
                continue
            now = _now_iso()
            update: Dict[str, Any] = {"$set": {"refunded_amount": given, "updated_at": now}}
            if full and was != "refunded":
                update["$set"].update({"status": "refunded", "refunded_at": now, "status_before_refund": was})
            elif not full and was == "refunded":
                before = r.get("status_before_refund")
                update["$set"]["status"] = before if before in PAID_STATUSES else "paid"
                update["$unset"] = {"refunded_at": "", "status_before_refund": ""}
            await orders.update_one({owner_field: owner_id, "id": r["id"], "status": was}, update)

    async def _summary(owner_id: str) -> dict:
        await _refresh(owner_id)
        rows = await orders.find({owner_field: owner_id}, {"_id": 0, "status": 1, "total": 1, "refunded_amount": 1, "package": 1, "print_status": 1, "shot_ref": 1}).to_list(5000)
        paid = [r for r in rows if r.get("status") in PAID_STATUSES]
        return {
            "orders": len(rows),
            "waiting_photos": sum(1 for r in rows if waiting_for_photos(r)),
            "revenue": round(sum(max(0.0, float(r.get("total") or 0) - float(r.get("refunded_amount") or 0)) for r in paid), 2),
            "unpaid": sum(1 for r in rows if r.get("status") == "ordered"),
            "to_send": sum(1 for r in rows if r.get("status") in ("paid", "ready") and int((r.get("package") or {}).get("digitals") or 0) > 0),
            "sent": sum(1 for r in rows if r.get("status") == "sent"),
            "refunded": sum(1 for r in rows if r.get("status") == "refunded"),
            "prints_pending": sum(1 for r in rows if (r.get("package") or {}).get("print") and r.get("status") in PAID_STATUSES and (r.get("print_status") or "pending") in ("pending", "ready")),
        }

    async def _order(owner_id: str, oid: str) -> dict:
        await _refresh(owner_id, oid)
        o = await orders.find_one({owner_field: owner_id, "id": oid}, {"_id": 0})
        if not o:
            raise HTTPException(status_code=404, detail="Photo order not found")
        return o

    async def _view(owner_id: str, oid: str) -> dict:
        return {"order": _order_row(await _order(owner_id, oid)), "summary": await _summary(owner_id)}

    @api.post(f"{path}/{{oid}}/shootproof-gallery")
    async def photo_orders_shootproof_gallery(owner_id: str, oid: str, user: dict = Depends(manage)):
        """Make this paid order's own gallery in ShootProof: private, switched
        off until the order is sent, free downloads on. Staff then upload the
        photos this customer bought. One per order."""
        from domains.photography import shootproof_galleries
        owner = await load_owner(owner_id)
        await _order(owner_id, oid)   # 404 for an order that isn't this owner's, and brings a refund up to date first
        made = await shootproof_galleries.create_for_order(_server_globals(), orders, {owner_field: owner_id, "id": oid}, owner)
        return {**(await _view(owner_id, oid)), "made": made}

    @api.get(f"{path}/summary")
    async def photo_orders_summary(owner_id: str, user: dict = Depends(manage)):
        await load_owner(owner_id)
        return await _summary(owner_id)

    @api.get(path)
    async def photo_orders_list(owner_id: str, q: str = Query(default=""), status: str = Query(default="all"),
                                user: dict = Depends(manage)):
        await load_owner(owner_id)
        await _refresh(owner_id)
        query: Dict[str, Any] = {owner_field: owner_id}
        waiting = status == WAITING_FOR_PHOTOS
        if status in PHOTO_ORDER_STATUSES:
            query["status"] = status
        elif waiting:
            query.update(WAITING_FOR_PHOTOS_QUERY)
        term = (q or "").strip()[:80]
        if term:
            rx = _search_re(term)
            query["$or"] = [{"primary_contact": rx}, {"email": rx}, {"order_number": rx}, {"dogs": rx}, {"shot_ref": rx}, {"phone_digits": _search_re(_digits(term))} if len(_digits(term)) >= 3 else {"order_number": rx}]
        # Who is waiting reads as a line: whoever paid first is next.
        cursor = orders.find(query, {"_id": 0})
        cursor = cursor.sort([("paid_at", 1), ("created_at", 1)]) if waiting else cursor.sort("created_at", -1)
        rows = await cursor.to_list(2000)
        return {"orders": [_order_row(r) for r in rows], "count": len(rows), "shootproof": await _shootproof_ready()}

    @api.post(path)
    async def photo_orders_create(owner_id: str, body: PhotoOrderIn, user: dict = Depends(manage)):
        owner = await load_owner(owner_id)
        if not owner.get("photos_enabled", True):
            raise HTTPException(status_code=409, detail="Photos are switched off for this event.")
        wanted = [(p.key, p.qty) for p in body.packages] or ([(body.package_key, body.qty)] if body.package_key else [])
        if len({k for k, _ in wanted}) != len(wanted):
            raise HTTPException(status_code=422, detail="The same package is on the order twice. Change its quantity instead.")
        by_key = {pk.get("key"): pk for pk in owner.get("photo_packages") or []}
        picked = [(by_key.get(k), q) for k, q in wanted]
        if not picked or any(pk is None for pk, _ in picked):
            raise HTTPException(status_code=422, detail="Pick a photo package.")
        link = await resolve_link(owner, body)
        client_id = link.pop("client_id", None) or body.client_id
        if client_id and not await db.clients.find_one({"id": client_id}, {"_id": 1}):
            client_id = None
        items = [{"key": pk["key"], "name": pk["name"], "price": float(pk["price"]), "qty": int(q),
                  "digitals": int(pk.get("digitals") or 0), "print": pk.get("print") or "",
                  "product_id": await _product_for(owner, pk)} for pk, q in picked]
        seq = await _next_seq(owner["id"])
        now = _now_iso()
        by = {"id": user.get("id"), "name": user.get("name") or user.get("email") or ""}
        # The customer's own answer carries over as it was given (their words,
        # their time). Staff only become the ones who answered when the answer
        # here differs from it, or there was none.
        linked_use = await _linked_photo_use(link)
        if body.photo_use is None or (linked_use and body.photo_use == photo_use.given(linked_use)):
            use = linked_use
        elif not body.photo_use and not linked_use:
            use = None   # an unticked box with nothing before it is not an answer
        else:
            use = photo_use.record(body.photo_use, kind=use_kind, by_role="staff", by_name=photo_use.staff_name(user), at=now)
        order = {
            "id": str(uuid.uuid4()), owner_field: owner["id"],
            "order_number": f"{order_prefix(owner)}-P{seq:04d}",
            **link,
            "client_id": client_id,
            "primary_contact": _clean(body.primary_contact, 120), "email": str(body.email).strip().lower(),
            "phone": _clean(body.phone, 40), "phone_digits": _digits(body.phone),
            "dogs": [_clean(d, 60) for d in body.dogs if _clean(d, 60)],
            "contestant_numbers": [int(n) for n in body.contestant_numbers if n],
            "shot_ref": _clean(body.shot_ref, 120), "notes": _clean(body.notes, 500),
            **_package_fields(items),
            "status": "ordered", "print_status": "pending" if any(i["print"] for i in items) else "none",
            "pos_sale_id": None, "receipt_number": None, "subtotal": None, "tax_amount": None, "total": None, "paid_at": None, "paid_by": None,
            "delivery_link": "", "sent_at": None, "sent_by": None,
            "created_at": now, "created_by": by, "updated_at": now,
            **({"photo_use": use} if use else {}),
        }
        await orders.insert_one(dict(order))
        return {"order": _order_row(order), "summary": await _summary(owner_id)}

    @api.get(f"{path}/{{oid}}")
    async def photo_orders_get(owner_id: str, oid: str, user: dict = Depends(manage)):
        return await _view(owner_id, oid)

    @api.patch(f"{path}/{{oid}}")
    async def photo_orders_patch(owner_id: str, oid: str, body: PhotoOrderPatchIn, user: dict = Depends(manage)):
        o = await _order(owner_id, oid)
        if o.get("status") == "refunded" and (body.status is not None or body.print_status is not None):
            raise HTTPException(status_code=409, detail="This order was refunded at the register, so it can't be marked ready or printed.")
        patch: Dict[str, Any] = {}
        if body.primary_contact is not None:
            patch["primary_contact"] = _clean(body.primary_contact, 120)
        if body.email is not None:
            patch["email"] = str(body.email).strip().lower()
        if body.phone is not None:
            patch["phone"] = _clean(body.phone, 40); patch["phone_digits"] = _digits(body.phone)
        if body.dogs is not None:
            patch["dogs"] = [_clean(d, 60) for d in body.dogs if _clean(d, 60)]
        if body.shot_ref is not None:
            patch["shot_ref"] = _clean(body.shot_ref, 120)
            if patch["shot_ref"] != (o.get("shot_ref") or ""):
                # Who wrote the photo numbers down, and when.
                patch["shot_ref_at"] = _now_iso()
                patch["shot_ref_by"] = {"id": user.get("id"), "name": user.get("name") or user.get("email") or ""}
        if body.notes is not None:
            patch["notes"] = _clean(body.notes, 500)
        if body.delivery_link is not None:
            patch["delivery_link"] = body.delivery_link.strip()[:2000]
        if body.print_status is not None:
            patch["print_status"] = body.print_status
        if body.photo_use is not None and body.photo_use != photo_use.given(o.get("photo_use")):
            patch["photo_use"] = photo_use.record(body.photo_use, kind=use_kind, by_role="staff",
                                                  by_name=photo_use.staff_name(user), at=_now_iso())
        if body.status is not None:
            if o.get("status") == "ordered":
                raise HTTPException(status_code=409, detail="Take payment first.")
            if o.get("status") == "sent" and body.status != "ready":
                raise HTTPException(status_code=409, detail="This order was already sent.")
            patch["status"] = body.status
            if o.get("status") == "sent" and o.get("sent_manually"):
                # Undoing a by-hand "Mark sent": nothing was emailed, so nothing says it was sent.
                patch.update({"sent_at": None, "sent_by": None, "sent_manually": False})
        patch["updated_at"] = _now_iso()
        await orders.update_one({owner_field: owner_id, "id": oid}, {"$set": patch})
        return await _view(owner_id, oid)

    @api.delete(f"{path}/{{oid}}")
    async def photo_orders_delete(owner_id: str, oid: str, user: dict = Depends(manage)):
        o = await _order(owner_id, oid)
        if o.get("status") == "refunded":
            raise HTTPException(status_code=409, detail="A refunded order stays on the list as its record.")
        if o.get("status") != "ordered":
            raise HTTPException(status_code=409, detail="A paid order can't be deleted. Refund it through the register instead.")
        await deletion_log.delete_one(db, orders_collection, {owner_field: owner_id, "id": oid})
        return {"ok": True, "summary": await _summary(owner_id)}

    async def _tax_as_now(owner: dict, o: dict) -> None:
        """Before an unpaid order is priced or paid: its hidden register
        product charges tax the way its package says NOW. Without this a
        switch changed on the price list would only reach orders started
        afterwards. Only the tax switch is brought over, never the price."""
        if o.get("status") != "ordered":
            return
        by_key = {pk.get("key"): pk for pk in owner.get("photo_packages") or []}
        for it in order_items(o):
            pkg = by_key.get(it["key"])
            if it.get("product_id") and pkg:
                await db.pos_products.update_one({"id": it["product_id"]}, {"$set": package_tax(pkg)})

    def _pos_lines(o: dict):
        """One register line per package on the order."""
        return [pos_line_model(kind="retail", product_id=it["product_id"], qty=it["qty"]) for it in order_items(o)]

    @api.post(f"{path}/{{oid}}/preview")
    async def photo_orders_preview(owner_id: str, oid: str, user: dict = Depends(manage)):
        """What the register will charge (subtotal, tax, total) — priced by
        the same code as every Front Desk cart."""
        if price_pos_cart is None:
            raise HTTPException(status_code=503, detail="The register is not available.")
        o = await _order(owner_id, oid)
        await _tax_as_now(await load_owner(owner_id), o)
        priced, _caches = await price_pos_cart(_pos_lines(o), None, can_price=False, client_id=o.get("client_id"))
        return {"subtotal": priced.get("subtotal"), "tax_amount": priced.get("tax_amount"), "total": priced.get("total"), "tax_rate_pct": priced.get("tax_rate_pct")}

    @api.post(f"{path}/{{oid}}/checkout")
    async def photo_orders_checkout(owner_id: str, oid: str, body: PhotoCheckoutIn, user: dict = Depends(manage)):
        """Rings the order through the real register: one sale of the
        package's hidden product, the given tenders, the same receipt, drawer,
        tax and P&L behaviour as any Front Desk sale. Idempotent per order."""
        if create_pos_sale is None or pos_sale_model is None:
            raise HTTPException(status_code=503, detail="The register is not available.")
        o = await _order(owner_id, oid)
        if o.get("status") == "refunded":
            raise HTTPException(status_code=409, detail="This order was refunded at the register, so it isn't paid again. Start a new order if they still want photos.")
        if o.get("status") != "ordered":
            # Already paid. A second press of the same payment is simply shown
            # the order. But a card that was charged on the reader for an order
            # someone else paid meanwhile has NOT been used, and saying "paid"
            # would leave that customer charged for nothing: say so, so the
            # desk refunds the card.
            for ref in [t.provider_ref for t in body.tenders if t.method == "stripe_terminal" and t.provider_ref]:
                used = await db.stripe_terminal_payment_claims.find_one({"payment_intent_id": ref}, {"_id": 0, "pos_sale_id": 1})
                if not used or used.get("pos_sale_id") != o.get("pos_sale_id"):
                    raise HTTPException(status_code=409, detail="This order was already paid another way, so this card payment was not used. Refund it to the card.")
            return await _view(owner_id, oid)
        if require_take_payments is not None:
            require_take_payments(user)
        await _tax_as_now(await load_owner(owner_id), o)
        sale_body = pos_sale_model(
            lines=_pos_lines(o), discount=None, client_id=o.get("client_id"),
            tenders=[pos_tender_model(method=t.method, amount=t.amount, tendered_amount=t.tendered_amount, notes=t.notes,
                                      provider_ref=(t.provider_ref or None) if t.method == "stripe_terminal" else None) for t in body.tenders],
            workstation_id=body.workstation_id, idempotency_key=f"event-photo:{o['id']}:{body.idempotency_key}"[:128],
        )
        result = await create_pos_sale(sale_body, user)
        sale = result.get("sale") or {}
        now = _now_iso()
        await orders.update_one({owner_field: owner_id, "id": oid}, {"$set": {
            "status": "paid", "pos_sale_id": result.get("pos_sale_id") or sale.get("id"),
            "receipt_number": sale.get("receipt_number"), "subtotal": sale.get("subtotal"), "tax_amount": sale.get("tax_amount"),
            "total": sale.get("total"), "paid_at": now, "paid_by": {"id": user.get("id"), "name": user.get("name") or user.get("email") or ""},
            "updated_at": now}})
        view = await _view(owner_id, oid)
        view["pos"] = {k: result.get(k) for k in ("pos_sale_id", "pos_print_receipt_token", "pos_open_drawer_token")}
        return view

    @api.post(f"{path}/{{oid}}/send")
    async def photo_orders_send(owner_id: str, oid: str, body: PhotoSendIn, user: dict = Depends(manage)):
        """Email the customer their download link and mark the order sent."""
        owner = await load_owner(owner_id)
        o = await _order(owner_id, oid)
        if o.get("status") == "ordered":
            raise HTTPException(status_code=409, detail="Take payment before sending the photos.")
        if o.get("status") == "refunded":
            raise HTTPException(status_code=409, detail="This order was refunded at the register, so its photos aren't sent.")
        link = body.delivery_link.strip()
        if not re.match(r"^https?://", link, re.I):
            raise HTTPException(status_code=422, detail="The download link must start with http:// or https://.")
        if not o.get("email"):
            raise HTTPException(status_code=422, detail="This order has no email address.")
        if isinstance(o.get("shootproof"), dict):
            # The order's own ShootProof gallery is switched off until now. Switched on first: if that
            # can't be done (or it is still empty) nothing is emailed and the order is not marked sent.
            from domains.photography import shootproof_galleries
            await shootproof_galleries.switch_on_for_order(_server_globals(), orders, {owner_field: owner_id, "id": oid}, o, link)
        sent_now = False
        try:
            sent_now = await email_service.send_event_photos_ready(to_email=o["email"], event=owner, order=o, link=link, message=body.message.strip())
        except Exception as exc:
            logger.warning("photo orders: photos-ready email failed for %s: %s", o.get("order_number"), exc)
        now = _now_iso()
        await orders.update_one({owner_field: owner_id, "id": oid}, {"$set": {
            "status": "sent", "delivery_link": link, "sent_at": now, "email_sent_now": bool(sent_now),
            "sent_by": {"id": user.get("id"), "name": user.get("name") or user.get("email") or ""}, "updated_at": now}})
        return await _view(owner_id, oid)

    @api.post(f"{path}/{{oid}}/mark-sent")
    async def photo_orders_mark_sent(owner_id: str, oid: str, user: dict = Depends(manage)):
        """The photos reached the customer some other way (handed over, sent
        from ShootProof itself, texted): mark the order sent WITHOUT emailing
        anyone and without touching its ShootProof gallery. Pressing it again
        on a sent order changes nothing."""
        o = await _order(owner_id, oid)
        if o.get("status") == "ordered":
            raise HTTPException(status_code=409, detail="Take payment before marking the photos sent.")
        if o.get("status") == "refunded":
            raise HTTPException(status_code=409, detail="This order was refunded at the register, so it can't be marked sent.")
        if o.get("status") == "sent":
            return await _view(owner_id, oid)
        now = _now_iso()
        await orders.update_one({owner_field: owner_id, "id": oid, "status": {"$in": ["paid", "ready"]}}, {"$set": {
            "status": "sent", "sent_at": now, "email_sent_now": False, "sent_manually": True,
            "sent_by": {"id": user.get("id"), "name": user.get("name") or user.get("email") or ""}, "updated_at": now}})
        return await _view(owner_id, oid)

    @api.get(f"{path}.csv")
    async def photo_orders_csv(owner_id: str, user: dict = Depends(manage)):
        owner = await load_owner(owner_id)
        await _refresh(owner_id)
        rows = await orders.find({owner_field: owner_id}, {"_id": 0}).sort("created_at", 1).to_list(5000)
        header = ["Order #", "Name", "Email", "Phone", "Dogs", "Contestant #s", "Shot reference", "Package", "Qty", "Digitals", "Print",
                  "Subtotal", "Tax", "Total", "Given back", "Status", "Receipt #", "Paid at", "Print status", "Download link", "Sent at", "Notes", "Photo use OK",
                  *[h for h, _ in csv_link_columns], "Created at"]
        data = [[r.get("order_number"), r.get("primary_contact"), r.get("email"), r.get("phone"), "; ".join(r.get("dogs") or []),
                 "; ".join(f"#{int(n):03d}" for n in (r.get("contestant_numbers") or [])), r.get("shot_ref"), r.get("package_name"), r.get("qty"),
                 (r.get("package") or {}).get("digitals"), (r.get("package") or {}).get("print"), r.get("subtotal"), r.get("tax_amount"), r.get("total"),
                 r.get("refunded_amount"), r.get("status"), r.get("receipt_number"), r.get("paid_at"), r.get("print_status"), r.get("delivery_link"), r.get("sent_at"),
                 r.get("notes"), "yes" if photo_use.given(r.get("photo_use")) else "no", *[r.get(f) for _, f in csv_link_columns], r.get("created_at")] for r in rows]
        out = io.StringIO()
        w = csv.writer(out)
        w.writerow(header)
        for row in data:
            w.writerow(["" if v is None else v for v in row])
        return Response(content=out.getvalue(), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{owner.get("slug") or "photo"}-photo-orders.csv"'})

    return {"photo_orders_summary": _summary, "photo_order_row": _order_row, "refresh_refunds": _refresh}
