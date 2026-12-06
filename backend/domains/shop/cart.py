"""The Shop cart: what a basket may contain, and how it is normalized.

Lifted out of server.py unchanged so the Shop cart has a home of its own —
server.py is at its size ceiling and a cart line needs more fields than it
had room for. Every rule here is the rule that was there before; the gift
card handling added on top is marked where it appears.

`_normalize_cart_lines` is the single choke point every checkout passes
through before pricing, stock, eligibility, idempotency or Stripe. A line
kind that is not accepted HERE cannot be bought, however well the rest of
the system understands it — which is exactly how gift cards were catalogued,
priced and fulfillable while still being unbuyable.
"""
from __future__ import annotations

from typing import Dict, List, Literal, Optional, Tuple

from fastapi import HTTPException
from pydantic import BaseModel, Field

from domains.shop.shipping import ShopShippingAddressIn


class ShopCartItemIn(BaseModel):
    # "booking_addons" = a booking's add-ons paid online (domains/shop/booking_addons.py).
    # "video_session" = a Video Help Session paid for online (domains/video_sessions/shop_line.py).
    # "photo_session" = a photography session's fee paid online (domains/photography/fee_online.py).
    kind: Literal["product", "credit_pack", "training_program", "gift_card", "booking_addons", "video_session", "photo_session"]
    ref_id: str = Field(min_length=1)
    quantity: int = Field(ge=1, le=50)
    # product lines only — which size/color/option. Required for a Printify
    # listing (it has no single sellable price/SKU of its own, only its
    # variants do — see _price_shop_cart); optional for a plain internal
    # product, which still sells at its own base price with no option
    # picked, exactly as it always has.
    variant_id: Optional[str] = None
    # product lines only — free-text fields a personalized Printify listing
    # needs (e.g. {"Name": "Rex", "Phone": "330-555-0101"}), validated
    # non-blank in _price_shop_cart against the product's own
    # printify_personalization_fields. Never priced; purely descriptive.
    personalization: Optional[Dict[str, str]] = None
    # Phase 5 — Online School commerce. Only meaningful for a
    # training_program line whose program is configured
    # purchase_fulfillment="online_school" (see _validate_shop_item_eligibility);
    # every other line kind/fulfillment ignores this field entirely, same
    # as before it existed. Never trusted as proof of ownership by itself —
    # ownership is re-validated server-side at eligibility-check time.
    dog_id: Optional[str] = None
    # gift_card lines only. Left out, the card goes to the buyer — the common
    # case of buying one for yourself, or to hand on yourself. Filled in, it
    # is a present: it goes straight to them with the name and message on it.
    #
    # These MUST survive normalization. A cart line rebuilt without them is a
    # gift card that quietly arrives at the wrong address with no message,
    # and nothing downstream can tell that anything was lost.
    recipient_email: Optional[str] = Field(default=None, max_length=200)
    recipient_name: Optional[str] = Field(default=None, max_length=120)
    gift_message: Optional[str] = Field(default=None, max_length=300)


class ShopPrintifyFulfillmentIn(BaseModel):
    """The pickup-or-ship choice for a cart's Printify line(s) — same
    concept and requirement as the register's own PrintifyFulfillmentIn
    (domains.pos.models), but asks only for the physical address: the
    name/email/phone Printify puts on the shipping label are the buyer's
    own (see server._queue_printify_shop_lines), never re-typed here.
    Required whenever the cart has a Printify line (checked against the
    line's own frozen `printify_fulfilled` snapshot, never re-derived from
    a client-supplied flag) — see domains.shop.checkout.create_checkout."""
    method: Literal["pickup", "ship"]
    shipping_address: Optional[ShopShippingAddressIn] = None


class ShopCheckoutIn(BaseModel):
    items: List[ShopCartItemIn] = Field(min_length=1, max_length=40)
    idempotency_key: str = Field(min_length=8, max_length=128)
    # Validated server-side against the actual buyer/cart in
    # domains.shop.checkout.create_checkout — never trusted as proof the
    # discount applies just because it's present here.
    discount_code: Optional[str] = Field(default=None, max_length=40)
    # Its presence IS the pickup-vs-ship choice (domains.shop.shipping) —
    # omitted or null means pickup, exactly as every cart worked before
    # this field existed.
    shipping_address: Optional[ShopShippingAddressIn] = None
    # The SEPARATE pickup-vs-ship choice for a Printify line, if any — see
    # ShopPrintifyFulfillmentIn. Independent of `shipping_address` above:
    # a cart with a Printify item is never FedEx-shippable (cart_shippable
    # requires every physical line be admin-flagged shippable, and a
    # Printify line never is), so the two fields are never both meaningful
    # on the same order.
    printify_fulfillment: Optional[ShopPrintifyFulfillmentIn] = None


def _gift_identity(item) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Who a gift card line is for, as a hashable key — and the one place
    gift details are validated.

    Returning a tuple rather than reading three fields separately means the
    aggregation key and the rebuilt line are guaranteed to agree: there is
    no way to key on one thing and rebuild with another.
    """
    email = (getattr(item, "recipient_email", None) or "").strip().lower() or None
    name = (getattr(item, "recipient_name", None) or "").strip() or None
    message = (getattr(item, "gift_message", None) or "").strip() or None
    if email and ("@" not in email or email.startswith("@") or email.endswith("@")):
        raise HTTPException(
            status_code=422,
            detail="Enter a valid email address for the gift card recipient.")
    if (name or message) and not email:
        # A name and a message with nowhere to send them is a present the
        # recipient never receives. Better to say so at the cart than to
        # deliver a blank card to the buyer.
        raise HTTPException(
            status_code=422,
            detail="Enter the email address to send this gift card to.")
    return (email, name, message)


def _normalize_cart_lines(items: List[ShopCartItemIn]) -> List[ShopCartItemIn]:
    """Aggregates duplicate (kind, ref_id) cart lines into ONE summed-
    quantity line each, in first-seen order — called before pricing, stock
    checks, idempotency fingerprinting, reservation, entitlement creation,
    or Stripe session creation, so a cart split into several small
    duplicate lines can never bypass a stock ceiling or eligibility check
    that only looked at each line individually.

    Explicitly validates kind/ref_id/quantity itself rather than trusting
    the caller's Pydantic model instance — the combined line below is built
    via `model_construct` (bypassing Pydantic's own per-line `le=50` cap,
    which was only ever a per-request-line sanity bound, not a true
    aggregate ceiling — the real ceiling is the stock check downstream),
    so this function is the one place a malformed line is guaranteed to be
    rejected with a clean 422, never an unhandled construction error.

    The aggregation key includes `variant_id` (product lines only) so two
    different sizes/colors of the same product stay as separate lines —
    without this, adding a Small and a Medium of the same Printify shirt
    would silently combine into one line carrying only one of the two
    variant ids, charging and producing the wrong size for half the order.

    Phase 5 — the aggregation key includes `dog_id` so two different dogs
    buying the same online_school-fulfillment program stay as separate
    lines (each needs its own enrollment) rather than being summed into a
    single quantity>1 line, which _validate_shop_item_eligibility rejects
    for that fulfillment kind. Every non-dog-targeted line (dog_id=None,
    i.e. every line kind/program that existed before Phase 5) aggregates
    exactly as it always has.

    Commerce-integrity hardening — a dog_id-carrying line represents ONE
    Online School entitlement for that one dog (dog_id is only ever set by
    the client for that purpose; see ShopCartItemIn.dog_id). Quantity must
    equal exactly 1 for such a line, enforced HERE, before pricing/stock/
    eligibility/Stripe ever run — not merely by _validate_shop_item_eligibility
    (defense-in-depth, kept below) and never only by hiding the UI quantity
    stepper. Rejects a single request line requesting >1, and rejects two
    requests for the SAME (kind, ref_id, dog_id) combining to >1 — neither
    a single oversized line nor a client re-submitting the same dog+course
    twice can turn into a quantity>1 charge for one entitlement."""
    combined: Dict[tuple, int] = {}
    order_seen: List[tuple] = []
    personalization_by_key: Dict[tuple, Optional[Dict[str, str]]] = {}
    for it in items:
        kind = it.kind
        ref_id = (it.ref_id or "").strip()
        qty = it.quantity
        dog_id = (it.dog_id or "").strip() or None
        variant_id = (it.variant_id or "").strip() or None if kind == "product" else None
        personalization = {k: (v or "").strip() for k, v in (it.personalization or {}).items()} if kind == "product" else None
        personalization = personalization or None
        if kind not in ("product", "credit_pack", "training_program", "gift_card", "booking_addons", "video_session", "photo_session"):
            raise HTTPException(status_code=422, detail="Invalid item kind in cart.")
        if not ref_id:
            raise HTTPException(status_code=422, detail="Invalid item in cart.")
        if not isinstance(qty, int) or isinstance(qty, bool) or qty <= 0:
            raise HTTPException(status_code=422, detail="Invalid quantity in cart.")
        if dog_id and qty != 1:
            raise HTTPException(status_code=422, detail="An Online School course can only be purchased one at a time per dog.")
        # A personalized line IS one physical customized item — unlike a
        # plain product, "quantity 2" has no honest meaning (two of exactly
        # whose name?). Same one-at-a-time rule as a dog-bound course line,
        # same reasoning.
        if personalization and qty != 1:
            raise HTTPException(status_code=422, detail="Add a personalized item one at a time, so each one's details stay its own.")
        # Two gift cards of the same value for DIFFERENT people are two
        # different things, so the gift identity is part of the key. Summing
        # them into one line would send both to whichever recipient happened
        # to be first. Two personalized items (different text) are the same
        # — never merged into one line just because they're the same product.
        gift = _gift_identity(it) if kind == "gift_card" else None
        personalization_key = tuple(sorted(personalization.items())) if personalization else None
        key = (kind, ref_id, dog_id, gift, variant_id, personalization_key)
        if key not in combined:
            order_seen.append(key)
            combined[key] = 0
            personalization_by_key[key] = personalization
        combined[key] += qty
        if dog_id and combined[key] > 1:
            raise HTTPException(status_code=422, detail="An Online School course can only be purchased one at a time per dog.")
    return [
        ShopCartItemIn.model_construct(
            kind=key[0], ref_id=key[1], quantity=combined[key], dog_id=key[2], variant_id=key[4],
            personalization=personalization_by_key[key],
            # Carried through explicitly. model_construct builds a NEW line
            # from exactly the fields named here, so anything left out is
            # gone — silently, with no error anywhere.
            recipient_email=(key[3] or (None, None, None))[0],
            recipient_name=(key[3] or (None, None, None))[1],
            gift_message=(key[3] or (None, None, None))[2])
        for key in order_seen
    ]
