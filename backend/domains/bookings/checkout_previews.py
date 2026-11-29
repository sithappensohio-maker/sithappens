"""Checkout previews: the discount, early-checkout, money-modifier and group previews
a checkout screen asks for before it charges (step 4 of the checkout pricing move).

They are built by build(), which server.py calls once with its globals, because their
dependency (require_employee_or_admin) is defined in server.py. Server helpers are read
at call time through _g, the same as checkout_quotes."""
from typing import Any, Dict, List, Optional

from fastapi import Depends, HTTPException


_server_globals: dict = {}


def configure(*, server_globals: dict) -> None:
    global _server_globals
    _server_globals = server_globals


def _g(name: str):
    return _server_globals[name]


def _half_day_base(row: dict, base: float, settings: dict, left_at: str) -> float:
    """A daycare visit's base at the half-day rate when the dog was here no longer
    than the half-day limit — the same rule check_out applies to the booked
    estimate when no price is typed, so the screen shows what is charged."""
    if row.get("service_type") != "daycare" or not row.get("checked_in_at") or base <= 0:
        return base
    rules = settings.get("booking_rules") or {}
    if not bool(rules.get("stay_pricing_enabled", True)):
        return base
    try:
        dt = _g("datetime")
        hours = (dt.fromisoformat(str(left_at).replace("Z", "+00:00"))
                 - dt.fromisoformat(str(row["checked_in_at"]).replace("Z", "+00:00"))).total_seconds() / 3600.0
    except Exception:
        return base
    if max(0.0, hours) <= float(rules.get("daycare_half_day_max_hours", 5)):
        return round(base * float(rules.get("half_day_pct", 50)) / 100.0, 2)
    return base


def build(server_globals: dict) -> dict:
    """Define the four preview handlers against the server globals and return them."""
    configure(server_globals=server_globals)

    async def discount_preview(booking_id: str, _: dict = Depends(_g("require_employee_or_admin"))):
        """Pre-checkout preview of the multi-dog discount that WILL apply at
        check-out time, given the current siblings already checked out today
        and the configured base/service price. Used by the checkout modal so
        the client sees the discount BEFORE submit."""
        booking = await _g("db").bookings.find_one({"id": booking_id}, {"_id": 0})
        if not booking:
            raise HTTPException(status_code=404, detail="Booking not found")
        booking, _rank_fields = await _g("group_rank").settle(_g("db"), booking, now=_g("now_iso")())
        settings = await _g("get_settings")()
        # Resolve a tentative price the same way check_out() would.
        tentative_price = float(booking.get("actual_price") or 0)
        # Sprint 110ar — Training visits are package-paid; never auto-suggest a
        # catalog price in the preview (admin types the amount manually when one
        # is owed). Without this the modal showed e.g. "$75" on a $0 visit.
        if tentative_price <= 0 and booking.get("service_type") != "training":
            default_svc = await _g("db").services.find_one(
                {"service_type": booking.get("service_type"), "is_default": True, "active": True},
                {"_id": 0},
            )
            if default_svc:
                unit = float(default_svc.get("base_price") or 0)
                # Sprint 110am — honour the client's legacy-pricing override in the
                # check-out preview so admins see the locked rate before confirming.
                pricing = await _g("resolve_client_price")(
                    _g("friends_family").payer_id(booking),
                    "service",
                    default_svc.get("id") or "",
                    unit,
                )
                unit = pricing["effective_price"]
                if (booked := await _g("_boarding_auto_base")(booking, settings)) > 0:   # the stay's booked rate: what checkout charges (audit #2)
                    tentative_price = booked
                elif booking.get("service_type") == "boarding":
                    ps = booking.get("pricing_snapshot") or {}
                    cutoff_time = ps.get("pickup_cutoff_time") or _g("_boarding_full_day_cutoff_from_rules")(settings.get("booking_rules") or {})
                    pickup_clock = booking.get("pickup_time") or cutoff_time
                    units = _g("_billable_boarding_units")(
                        booking.get("date"), booking.get("end_date"), pickup_clock,
                        legacy_minimum=1,
                        cutoff_time=cutoff_time,
                    )
                    late_fee = await _g("_boarding_late_pickup_daycare_fee")(
                        _g("friends_family").payer_id(booking), pickup_clock, cutoff_time,
                    )
                    tentative_price = (unit * units + float(late_fee.get("amount") or 0)) * _g("_group_row_price_factor")(booking)
                else:
                    tentative_price = unit
        preview_booking = {**booking, "actual_price": round(tentative_price, 2)}
        pre_applied = bool((booking.get("multi_dog_discount") or {}).get("pre_applied")) or _g("group_rank").group_priced(booking)
        disc = None if pre_applied else await _g("_compute_multi_dog_discount")(preview_booking, exclude_id=booking_id)
        # The late-pickup daycare fee is always cash, even when credits cover the nights,
        # so the screen shows it as due (the checkout charges the same figure; audit #3).
        late_pickup_fee_cash = 0.0
        if booking.get("service_type") == "boarding" and booking.get("end_date"):
            fee_cutoff = (booking.get("pricing_snapshot") or {}).get("pickup_cutoff_time") or _g("_boarding_full_day_cutoff_from_rules")(settings.get("booking_rules") or {})
            fee = await _g("_boarding_late_pickup_daycare_fee")(_g("friends_family").payer_id(booking), booking.get("pickup_time") or fee_cutoff, fee_cutoff)
            late_pickup_fee_cash = round(float(fee.get("amount") or 0) * _g("_group_row_price_factor")(booking), 2)
        return {
            "eligible": bool(disc and disc["amount"] > 0),
            "preview_base_price": round(tentative_price, 2),
            "late_pickup_fee_cash": late_pickup_fee_cash,
            "discount": disc,
        }

    async def early_checkout_quote(booking_id: str, _: dict = Depends(_g("require_employee_or_admin"))):
        """Boarding early-checkout pricing: what the stay is worth through TODAY.

        A dog leaving before the booked end_date was previously still quoted the
        full original span (the modal only handled EXTRA nights). This returns the
        same canonical quote (_quote_base_service_price: client-override rate,
        snapshot checkout time, nights + late-pickup daycare rule) with end_date =
        today and the pickup-day rule evaluated at the CURRENT business-local
        clock — the dog is walking out now, not at the originally planned pickup
        time.
        Returns {applicable: false} unless this is a boarding row being ended
        before its booked end date.
        """
        booking = await _g("db").bookings.find_one({"id": booking_id}, {"_id": 0})
        if not booking:
            raise HTTPException(status_code=404, detail="Booking not found")
        booking, _rank_fields = await _g("group_rank").settle(_g("db"), booking, now=_g("now_iso")())
        return (await early_stay_quote(booking)) or {"applicable": False}

    async def early_stay_quote(booking: dict):
        """The early-checkout quote for a settled booking row (see early_checkout_quote),
        or None unless it is a boarding row being ended before its booked end date.
        Checkout prices its surcharge from this same quote, so the two agree."""
        today = _g("business_today")().isoformat()
        now_clock = _g("datetime").now(_g("BUSINESS_TZ")).strftime("%H:%M")
        left = _g("booking_reopen").pricing_ts(booking, "")
        if left:  # a reopened checkout: the stay ended when the dog really left (audit #14)
            left_at = _g("datetime").fromisoformat(left.replace("Z", "+00:00")).astimezone(_g("BUSINESS_TZ"))
            today, now_clock = left_at.date().isoformat(), left_at.strftime("%H:%M")
        if (
            booking.get("service_type") != "boarding"
            or not booking.get("end_date")
            or today >= str(booking.get("end_date"))
            or today < str(booking.get("date") or today)
        ):
            return None
        ps = booking.get("pricing_snapshot") or {}
        settings = await _g("get_settings")()
        cutoff_time = ps.get("pickup_cutoff_time") or _g("_boarding_full_day_cutoff_from_rules")(settings.get("booking_rules") or {})
        quote = await _g("_quote_base_service_price")(
            client_id=_g("friends_family").payer_id(booking),  # the payer's rates on a friends & family visit
            service_type="boarding",
            start_date=booking.get("date"),
            end_date=today,
            pickup_time=now_clock,
            pickup_cutoff_time=cutoff_time,
            service_id=booking.get("service_id"),
            legacy_boarding_minimum=1,
        )
        units = float(quote.get("units") or 1)
        unit_price = float(quote.get("unit_price") or 0)
        late_fee_amount = float(quote.get("late_pickup_daycare_fee") or 0)
        price_factor = _g("_group_row_price_factor")(booking)
        base_price = round((unit_price * units + late_fee_amount) * price_factor, 2)
        # The credit units the nights stayed are worth (a credit checkout takes these,
        # not the booked span), and the late-pickup fee as cash due (see check_out).
        stay = {**booking, "end_date": today, "pickup_time": now_clock}
        return {
            "applicable": True,
            "actual_end_date": today,
            "original_end_date": booking.get("end_date"),
            "units": units,
            "unit_price": unit_price,
            "late_pickup_daycare_fee": round(late_fee_amount, 2),
            "late_pickup_cash": round(late_fee_amount * price_factor, 2),
            "credit_units": _g("_service_base_credit_units_for_booking")(stay),
            "base_price": base_price,
            "pickup_time_used": now_clock,
            "pickup_cutoff_time": cutoff_time,
        }

    async def money_modifier_preview(
        booking_id: str,
        _: dict = Depends(_g("require_employee_or_admin")),
    ):
        """Preview holiday/peak, late-pickup, and rounding rules for checkout."""
        booking = await _g("db").bookings.find_one({"id": booking_id}, {"_id": 0})
        if not booking:
            raise HTTPException(status_code=404, detail="Booking not found")
        booking, _rank_fields = await _g("group_rank").settle(_g("db"), booking, now=_g("now_iso")())
        settings = await _g("get_settings")()
        base_amount = max(
            0.0,
            round(float(booking.get("estimated_price") or 0) - _g("_booking_estimate_addon_total_from")(booking), 2),
        )
        boarding_auto = await _g("_boarding_auto_base")(booking, settings)
        if boarding_auto > 0:
            base_amount = boarding_auto
        if base_amount <= 0:
            base_preview = await _g("discount_preview")(booking_id, {})
            base_amount = float(base_preview.get("preview_base_price") or 0)
        checkout_ts = _g("booking_reopen").pricing_ts(booking, _g("now_iso")())
        base_amount = _half_day_base(booking, base_amount, settings, checkout_ts)   # a short daycare visit is surcharged on its half-day price
        result = _g("_money_modifier_breakdown")(booking, base_amount, settings, checkout_ts)
        # An early checkout's own surcharge, on the nights stayed, for the screen
        # to show when the early price is the one charged.
        early_stay = await early_stay_quote(booking)
        if early_stay:
            result["early"] = _g("_money_modifier_breakdown")(
                booking, float(early_stay.get("base_price") or 0), settings, checkout_ts,
                stay_end=early_stay.get("actual_end_date"),
            )
        tax_cfg = (settings.get("sales_tax") or {})
        applies = _g("_service_type_sales_taxable")(booking.get("service_type"), tax_cfg)
        result["sales_tax"] = {
            "enabled": bool(tax_cfg.get("enabled")),
            "rate_pct": float(tax_cfg.get("rate_pct") or 0),
            "label": tax_cfg.get("label") or "Sales Tax",
            "applies": applies,
        }
        # Tips, added on the spot (owner, 2026-10-18) — the owner's day_to_day
        # config, read fresh every checkout rather than cached on the screen.
        money_cfg = ((settings.get("day_to_day") or {}).get("money") or {})
        result["tipping"] = {
            "enabled": bool(money_cfg.get("tipping_enabled")),
            "presets_pct": [float(p) for p in (money_cfg.get("tip_presets_pct") or []) if float(p) > 0],
            "allow_custom": bool(money_cfg.get("tip_allow_custom", True)),
        }
        return result

    async def checkout_group_preview(
        booking_id: str,
        _: dict = Depends(_g("require_employee_or_admin")),
    ):
        """Return the household rows and a combined pre-checkout ticket preview."""
        anchor = await _g("db").bookings.find_one({"id": booking_id}, {"_id": 0})
        if not anchor:
            raise HTTPException(status_code=404, detail="Booking not found")
        rows = await _g("_active_household_checkout_rows")(anchor)
        settings = await _g("get_settings")()
        cfg = _g("_multi_dog_discount_config_for")(settings, anchor.get("service_type") or "")
        preview_rows: List[Dict[str, Any]] = []
        combined = 0.0
        discount_total = 0.0
        anchor_service = anchor.get("service_type") or "daycare"
        ticket_dogs = [r.get("dog_id") for r in rows if r.get("dog_id")]
        prior_q = {
            "client_id": anchor.get("client_id"),
            "date": anchor.get("date"),
            "service_type": {"$in": [anchor_service] + ([None, ""] if anchor_service == "daycare" else [])},
            "status": "completed",
            "checked_out_at": {"$exists": True, "$ne": None},
            # Only this family's own dogs — never one another family paid for (a friend's dog on a friends & family group).
            "bill_to_client_id": {"$in": [None, "", anchor.get("client_id")]},
            "$or": [{"multi_dog_discount": None}, {"multi_dog_discount.pre_applied": True}],
        }
        if ticket_dogs:
            prior_q["dog_id"] = {"$nin": ticket_dogs}   # a dog's own earlier visit is not a sibling
        prior_completed = await _g("db").bookings.count_documents(prior_q)
        for idx, row in enumerate(rows):
            row, _rank_fields = await _g("group_rank").settle(_g("db"), row, now=_g("now_iso")())
            row = await _g("_refresh_booking_price_for_current_override")(row)
            addons = _g("_booking_addon_total_from")(row)
            total = float(row.get("estimated_price") or row.get("actual_price") or 0)
            if total <= 0 and row.get("service_type") in ("daycare", "boarding"):
                quote = await _g("_quote_base_service_price")(
                    client_id=row.get("client_id"),
                    service_type=row.get("service_type"),
                    start_date=row.get("date"),
                    end_date=row.get("end_date"),
                    pickup_time=row.get("pickup_time"),
                    service_id=row.get("service_id"),
                    legacy_boarding_minimum=1,
                )
                total = round(float(quote.get("unit_price") or 0) * float(quote.get("units") or 1) + addons, 2)
            base = max(0.0, round(total - addons, 2))
            # A daycare dog here no longer than the half-day limit is charged the
            # half-day rate (check_out does this when no price is typed).
            full_day_base = base
            base = _half_day_base(row, base, settings, _g("booking_reopen").pricing_ts(row, _g("now_iso")()))
            if base != full_day_base:
                total = round(base + addons, 2)
            pre_applied =bool((row.get("multi_dog_discount") or {}).get("pre_applied")) or _g("group_rank").group_priced(row)
            predicted_discount = 0.0
            if (prior_completed + idx) > 0 and not pre_applied:
                predicted_discount = _g("_discount_amount_for_extra_dogs")(base, cfg, additional_dogs=1)
            row_total = max(0.0, round(total - predicted_discount, 2))
            out = dict(row)
            out["checkout_preview_total"] = row_total
            out["checkout_preview_discount"] = round(predicted_discount, 2)
            out["daycare_half_day"] = base != full_day_base
            # A dog leaving early in a household that leaves together: its total at the
            # early price (the same quote a single dog gets), None when it is not leaving early.
            early = await early_stay_quote(row)
            out["early_checkout_total"] = None
            if early:
                early_base = round(float(early.get("base_price") or 0), 2)
                early_discount = 0.0
                if (prior_completed + idx) > 0 and not pre_applied:
                    early_discount = _g("_discount_amount_for_extra_dogs")(early_base, cfg, additional_dogs=1)
                out["early_checkout_total"] = max(0.0, round(early_base + addons - early_discount, 2))
            # The late-pickup daycare fee this dog's own checkout charges in cash when
            # credits cover its nights (check_out charges it for EVERY dog; audit #3).
            out["late_pickup_fee_cash"] = 0.0
            if row.get("service_type") == "boarding" and row.get("end_date"):
                fee_cutoff = (row.get("pricing_snapshot") or {}).get("pickup_cutoff_time") or _g("_boarding_full_day_cutoff_from_rules")(settings.get("booking_rules") or {})
                fee = await _g("_boarding_late_pickup_daycare_fee")(_g("friends_family").payer_id(row), row.get("pickup_time") or fee_cutoff, fee_cutoff)
                out["late_pickup_fee_cash"] = round(float(fee.get("amount") or 0) * _g("_group_row_price_factor")(row), 2)
            # The holiday / peak rate, late-pickup rule and rounding this dog's own
            # checkout will add (check_out adds them to EVERY dog, not only the one
            # whose button was pressed) — so the screen's household total is the
            # amount really charged. Worked out the way check_out does.
            out["checkout_preview_modifier"] = 0.0
            out["early_checkout_modifier"] = None
            if not row.get("money_modifiers_applied_at") and not _g("prepaid_sessions").is_open(row):
                checkout_ts = _g("booking_reopen").pricing_ts(row, _g("now_iso")())
                modifier_base = max(0.0, round(
                    float(row.get("estimated_price") or 0) - _g("_booking_estimate_addon_total_from")(row), 2))
                boarding_auto = await _g("_boarding_auto_base")(row, settings)
                if boarding_auto > 0:
                    modifier_base = boarding_auto
                modifier_base = _half_day_base(row, modifier_base, settings, checkout_ts)
                if modifier_base <= 0:
                    modifier_base = base
                discounted_here = (prior_completed + idx) > 0 and not pre_applied

                def _after_discount(on_base: float, modifier: float) -> float:
                    # A sibling discount taken at checkout comes off the price AFTER the
                    # surcharge, so the surcharge this dog really pays is smaller by the
                    # discount's share of it.
                    if not discounted_here or not modifier:
                        return round(modifier, 2)
                    extra_off = (_g("_discount_amount_for_extra_dogs")(max(0.0, on_base + modifier), cfg, additional_dogs=1)
                                 - _g("_discount_amount_for_extra_dogs")(on_base, cfg, additional_dogs=1))
                    return round(modifier - extra_off, 2)

                if modifier_base > 0:
                    out["checkout_preview_modifier"] = _after_discount(base, float(_g("_money_modifier_breakdown")(
                        row, modifier_base, settings, checkout_ts).get("modifier_total") or 0))
                if early:
                    early_on = round(float(early.get("base_price") or 0), 2)
                    out["early_checkout_modifier"] = _after_discount(early_on, float(_g("_money_modifier_breakdown")(
                        row, early_on, settings, checkout_ts,
                        stay_end=early.get("actual_end_date")).get("modifier_total") or 0))
            preview_rows.append(out)
            combined += row_total
            discount_total += predicted_discount
        return {
            "bookings": preview_rows,
            "count": len(preview_rows),
            "is_group_checkout": len(preview_rows) > 1,
            "combined_total": round(combined, 2),
            "discount_total": round(discount_total, 2),
        }

    return {
        "discount_preview": discount_preview,
        "early_checkout_quote": early_checkout_quote,
        "early_stay_quote": early_stay_quote,
        "money_modifier_preview": money_modifier_preview,
        "checkout_group_preview": checkout_group_preview,
    }
