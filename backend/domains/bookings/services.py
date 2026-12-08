"""Booking-domain business services extracted in modernization Phase 5."""
from __future__ import annotations

from typing import Any, Optional
from fastapi import HTTPException

from domains.bookings.blocks import BookingBlocked
from domains.bookings import guards as booking_guards
from domains.photography import eligibility as photo_eligibility, service_fields as photo_service_fields

_db = None
_apply_booking_service_rules_fn = None
_create_booking_impl_fn = None
_check_out_impl_fn = None


def configure(*, db, apply_booking_service_rules, create_booking_impl, check_out_impl) -> None:
    global _db, _apply_booking_service_rules_fn, _create_booking_impl_fn, _check_out_impl_fn
    _db = db
    _apply_booking_service_rules_fn = apply_booking_service_rules
    _create_booking_impl_fn = create_booking_impl
    _check_out_impl_fn = check_out_impl


async def create_booking(body, user):
    """Stable Bookings-domain seam around the proven transaction body."""
    return await _create_booking_impl_fn(body, user)


async def check_out(booking_id, body, user):
    """Stable Bookings-domain seam around the proven checkout body."""
    return await _check_out_impl_fn(booking_id, body, user)

async def resolve_base_service_for_booking(body: BookingIn, user: dict) -> Optional[dict]:
    """Resolve a valid active base service and prevent category-rule bypasses.

    Clients must land on an exact catalog service. Legacy/category-only calls
    are safely mapped only when there is one unambiguous active default/base
    service. Staff (admin or employee) may still create a broad
    historical/manual booking — same class of bug as _require_booking_edit:
    this used to check role == "admin" only, so a role: employee account
    (front desk, trainer, any non-admin staff — even a manager) got the
    client-only "can't be booked online" refusal on a walk-in/manual booking
    whenever the catalog had no single unambiguous default service, even
    though _require_booking_edit already gates which staff may create a
    booking at all.
    """
    is_staff = user.get("role") in ("admin", "employee")
    if body.service_id:
        selected = await _db.services.find_one({"id": body.service_id}, {"_id": 0})
        if not selected or selected.get("active") is False:
            raise BookingBlocked(
                400, "That service isn't offered anymore. Please go back and pick another service.",
                code="service_unavailable", action="pick_service",
            )
        if selected.get("is_addon") is True:
            raise BookingBlocked(
                400, "Add-ons can't be booked on their own. Please pick a main service (like daycare or grooming) and add extras to it.",
                code="addon_as_service", action="pick_service",
            )
        booking_guards.refuse_photo_special_only(selected)
        booking_guards.refuse_video_session_only(selected)
        if not is_staff and photo_service_fields.is_private(selected):
            # A private photography session type is one the studio books for a
            # client; hiding it from the list is not what keeps it private.
            raise BookingBlocked(
                400, f"{selected.get('name') or 'That session'} isn't booked online. Please contact Sit Happens and we'll set it up for you.",
                code="service_not_online", action="contact_us",
            )
        if not is_staff and not await photo_eligibility.dog_may_book(_db, selected, getattr(body, "dog_id", None)):
            # A session type for training graduates only (photography/eligibility.py).
            # Checked here, for every way a client can make a booking, not only on the screen.
            raise BookingBlocked(400, photo_eligibility.refusal_words(selected), code="graduates_only", action="contact_us")
        if selected.get("service_type") != body.service_type:
            raise BookingBlocked(
                400, "That service doesn't match the type of booking you picked. Please go back and choose the service again.",
                code="service_mismatch", action="pick_service",
            )
        return await _apply_booking_service_rules_fn(_db, body, selected)

    candidates = await _db.services.find(
        {
            "active": True,
            "service_type": body.service_type,
            "$or": [{"is_addon": {"$ne": True}}, {"is_addon": {"$exists": False}}],
            **booking_guards.NOT_PHOTO_SPECIAL_ONLY,
        },
        {"_id": 0},
    ).sort([("is_default", -1), ("name", 1)]).to_list(50)
    if not is_staff:
        candidates = [svc for svc in candidates if not photo_service_fields.is_private(svc)]

    # Staff retain a deliberate manual fallback for historical cleanup.
    if is_staff:
        if len(candidates) == 1:
            body.service_id = candidates[0].get("id")
            return await _apply_booking_service_rules_fn(_db, body, candidates[0])
        defaults = [svc for svc in candidates if svc.get("is_default")]
        if len(defaults) == 1:
            body.service_id = defaults[0].get("id")
            return await _apply_booking_service_rules_fn(_db, body, defaults[0])
        return None

    if not candidates:
        raise BookingBlocked(
            400, f"{body.service_type.title()} can't be booked online right now. Please contact Sit Happens to book it.",
            code="service_not_online", action="contact_us",
        )
    defaults = [svc for svc in candidates if svc.get("is_default")]
    selected = candidates[0] if len(candidates) == 1 else (defaults[0] if len(defaults) == 1 else None)
    if selected is None:
        raise BookingBlocked(400, "Please choose the exact service you want to book.", code="service_required", action="pick_service")
    body.service_id = selected.get("id")
    return await _apply_booking_service_rules_fn(_db, body, selected)
