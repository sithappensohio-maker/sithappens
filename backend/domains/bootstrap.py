"""Explicit domain composition for the monolith-modernization bridge."""
from __future__ import annotations

import logging

from domains.bookings.routes import register_bookings_routes
from domains.gift_cards.routes import register_gift_card_routes
from domains.pos.routes import register_pos_routes
from domains.pricing.routes import register_pricing_routes
from domains.register.routes import register_register_routes
from domains.pricing import services as pricing_services
from domains.gift_cards import online as gift_card_online
from domains.shop import media as shop_media_services
from domains.shop.routes import register_shop_routes
from domains.shop.guest_routes import register_guest_shop_routes
from domains.shop import abandon as shop_abandon
from domains.shop.discovery_routes import register_shop_discovery_routes
from domains.shop.analytics_routes import register_shop_analytics_routes
from domains.shop.seo_routes import register_shop_seo_routes
from domains.shop import checkout as shop_checkout_services
from domains.gift_cards import shop as gift_card_shop
from domains.gift_cards import services as gift_card_services
from domains.pos import services as pos_services
from domains.bookings import services as booking_services
from domains.bookings import late_day as late_day_checkout
from domains.bookings import late_stay as late_stay_checkout
from domains.bookings import group_pricing as booking_group_pricing
from domains.bookings import friends_family
from domains.bookings import waitlist_spots
from domains.bookings import renewal_misses
from domains.bookings import checkout_prices
from domains.bookings import group_add as booking_group_add
from domains.bookings import care as care_domain
from domains.operations import end_of_day as end_of_day_domain
from domains.operations import data_export
from domains.school import ownership as school_ownership
from domains.school import curriculum_moves
from domains.school import structure_gate
from domains.clients import signup_claim
from domains.clients import reset_mfa
from domains.clients import archive as client_archive
from domains.bookings import prepaid_close
from domains.billing import tab_sync as billing_tab_sync, resolve as billing_resolve
from domains.register import services as register_services
from domains.school.routes import register_school_routes
from domains.training.routes import register_training_routes
from domains.training.services import repair_open_residential_spans
from domains.operations.routes import register_operations_routes
from domains.performance.routes import register_performance_routes
from domains.performance.middleware import install_request_timing
from domains.performance import services as performance_services

logger = logging.getLogger("sithappens")


class _LiveDbProxy:
    """Resolve the server module's CURRENT ``db`` global on every access.

    ``register_domains`` runs once at import time, but the legacy release-
    critical suite (see tests/test_shop_management.py::_call_server) drives
    server.py's financial facades in-process by temporarily rebinding
    ``server.db`` to a client created inside each test's own event loop.
    Snapshotting the import-time handle into the extracted domains broke
    that documented contract ("Event loop is closed" on every domain-backed
    call), so the domains get this proxy instead: attribute/item access is
    forwarded to whatever ``server.db`` is *right now*.  In production the
    global never changes, making this byte-for-byte equivalent to the
    direct handle.
    """

    def __init__(self, server_globals: dict):
        self._server_globals = server_globals

    def _current(self):
        return self._server_globals["db"]

    def __getattr__(self, name):
        return getattr(self._current(), name)

    def __getitem__(self, name):
        return self._current()[name]


def register_domains(
    *, app, api, db, server_globals: dict,
    get_current_user, require_admin_and_permission, perms_for,
    school_events, persist_school_media, school_media_data_url,
    school_media_file_path, require_school_access, checkpoint_overall_scores,
    program_model, create_program, update_program, now_iso,
    homework_template_model, create_homework_template,
    business_today, gid,
    staff_school_delivery_channels, school_delivery_channels,
    check_enrollment_module_readiness, enrollment_summary, effective_lessons,
    recommended_focus, booking_training_assignment_for_day,
    school_enrollment_for_client, compute_daily_progress, streak_count,
    client_safe_homework, client_practice_summary,
):
    """Register extracted domains and startup work once."""
    # Every domain reads the database through the live proxy so that
    # rebinding server.db (the legacy in-process test convention) reaches
    # the domains too — see _LiveDbProxy's docstring.
    db = _LiveDbProxy(server_globals)
    # Phase 5 financial kernel. The compatibility functions in server.py now
    # delegate to these services, so booking quotes, Quick Check-In, POS preview,
    # and POS checkout all share the same canonical pricing code.
    booking_services.configure(
        db=db, apply_booking_service_rules=server_globals["training_domain_services"].apply_booking_service_rules,
        create_booking_impl=server_globals["_create_booking_impl"],
        check_out_impl=server_globals["_check_out_endpoint_impl"],
    )
    register_services.configure(
        active_register_closeout=server_globals["_active_register_closeout"],
        closeout_rollover_cash=server_globals["_closeout_rollover_cash"],
        db=db,
        verify_password=server_globals["verify_password"],
        hash_password=server_globals["hash_password"],
        now_iso=now_iso,
        business_today=business_today,
        enforce_rate_limit=server_globals["_enforce_rate_limit"],
        client_ip=server_globals["_client_ip"],
        perms_for=server_globals["_perms_for"],
        issue_pos_token=server_globals["_issue_pos_token"],
        invalidate_auth_user_cache=server_globals["_invalidate_auth_user_cache"],
        normalize_payment_method=server_globals["_normalize_payment_method"],
        require_register_day_open=server_globals["_require_register_day_open"],
    )
    pricing_services.configure(
        db=db,
        business_today=business_today,
        billable_boarding_units=server_globals["_billable_boarding_units"],
        boarding_pickup_day_units=server_globals["_boarding_pickup_day_units"],
        get_settings=server_globals["get_settings"],
        clock_minutes=server_globals["_clock_minutes"],
        boarding_cutoff_from_rules=server_globals["_boarding_full_day_cutoff_from_rules"],
        boarding_free_cutoff_from_rules=server_globals["_boarding_free_pickup_cutoff_from_rules"],
        business_tz=server_globals["BUSINESS_TZ"],
        now_iso=now_iso,
        default_boarding_cutoff=server_globals["DEFAULT_BOARDING_FULL_DAY_PICKUP_CUTOFF"],
    )
    gift_card_online.configure(
        db=db, stripe_mod=server_globals["stripe"], now_iso=now_iso,
        business_today=business_today, logger=logger,
        amount_cents=server_globals["_stripe_amount_cents"],
        public_url=server_globals["_app_public_url"],
        expires_seconds=server_globals["STRIPE_CHECKOUT_EXPIRES_SECONDS"],
        email_service=server_globals["email_service"],
        on_refund=lambda refund: server_globals["_handle_refund_event"](refund))
    shop_media_services.configure(db=db, logger=logger)
    # The checkout engine reads server globals live rather than being
    # handed them: it needs about twenty of them, and the suite rebinds
    # server.db per test loop.
    shop_checkout_services.configure(server_globals=server_globals)
    late_day_checkout.configure(server_globals=server_globals)
    late_stay_checkout.configure(server_globals=server_globals)
    booking_group_pricing.configure(server_globals=server_globals)
    friends_family.configure(server_globals=server_globals)
    waitlist_spots.configure(server_globals=server_globals)
    renewal_misses.configure(server_globals=server_globals)
    checkout_prices.configure(server_globals=server_globals)
    booking_group_add.configure(server_globals=server_globals)
    care_domain.configure(server_globals=server_globals)
    end_of_day_domain.configure(server_globals=server_globals)
    data_export.configure(server_globals=server_globals)
    school_ownership.configure(server_globals=server_globals)
    signup_claim.configure(server_globals=server_globals)
    reset_mfa.configure(server_globals=server_globals)
    client_archive.configure(server_globals=server_globals)
    prepaid_close.configure(server_globals=server_globals)
    curriculum_moves.configure(server_globals=server_globals)
    structure_gate.configure(server_globals=server_globals)
    billing_tab_sync.configure(server_globals=server_globals)
    gift_card_shop.configure(
        db=db, logger=logger, get_settings=server_globals["get_settings"])
    gift_card_services.configure(
        db=db, now_iso=now_iso, business_today=business_today, logger=logger,
        # Sending a digital card lives with the online flow (it is the same
        # email either way); the domain only needs to be able to call it.
        email_sender=gift_card_online.email_card)

    pos_services.configure(
        db=db,
        resolve_client_price=pricing_services.resolve_client_price,
        get_settings=server_globals["get_settings"],
        credit_pack_display_fields=server_globals["_credit_pack_display_fields"],
        free_claim_program_blockers=server_globals["_free_claim_program_blockers"],
        logger=logger,
        create_sale_impl=server_globals["_create_pos_sale_impl"],
        sale_model=server_globals["PosSaleIn"],
        tender_model=server_globals["PosSaleTenderIn"],
        normalize_payment_method=server_globals["_normalize_payment_method"],
        perms_for=server_globals["_perms_for"],
        mutate_product_stock=server_globals["_mutate_product_stock"],
        require_register_day_open=server_globals["_require_register_day_open"],
        business_today=business_today,
    )

    performance_services.configure(
        db=db,
        compute_daily_progress=server_globals["_compute_daily_progress"],
        streak_count=server_globals["_streak_count"],
        client_safe_homework=server_globals["_client_safe_homework"],
        is_school_homework=server_globals["_is_school_homework"],
    )

    # HTTP ownership moves out of server.py without changing the proven endpoint
    # callables or dependency signatures. Registration order mirrors the legacy
    # route order within each domain.
    register_bookings_routes(api=api, server_globals=server_globals)
    late_day_checkout.register_late_day_routes(api=api, server_globals=server_globals)
    late_stay_checkout.register_late_stay_routes(api=api, server_globals=server_globals)
    billing_resolve.register_billing_routes(api=api, server_globals=server_globals)
    friends_family.register_routes(api=api, server_globals=server_globals)
    booking_group_add.register_routes(api=api, server_globals=server_globals)
    renewal_misses.register_routes(api=api, server_globals=server_globals)
    data_export.register_routes(api=api, server_globals=server_globals)
    client_archive.register_routes(api=api, server_globals=server_globals)
    prepaid_close.register_routes(api=api, server_globals=server_globals)
    curriculum_moves.register_routes(api=api, server_globals=server_globals)
    register_pricing_routes(api=api, server_globals=server_globals)
    _moved_operations = register_operations_routes(
        api=api, db=db,
        require_admin=server_globals["require_admin"],
        require_admin_and_permission=require_admin_and_permission,
        now_iso=now_iso, business_today=business_today,
        get_current_user=get_current_user,
        visit_filter=server_globals["_visit_filter"],
        client_visit_count=server_globals["_client_visit_count"],
        dog_visit_counts=server_globals["_dog_visit_counts"],
        job_scheduler=server_globals["job_scheduler"],
        scheduler_marker_ids=server_globals["SCHEDULER_MARKER_IDS"],
        scheduler_jobs=server_globals["_scheduler_jobs"],
        scheduler_task_ref=lambda: server_globals.get("_scheduler_task"),
        recheck_all_trophies=server_globals["recheck_all_trophies"],
        eligible_trophies=server_globals["_eligible_trophies"],
        logger=logger,
        business_day_utc_bounds=server_globals["_business_day_utc_bounds"],
    )
    # Re-export the moved endpoints under their original server-module names so the
    # in-process suite keeps calling them exactly as before (no duplicated logic).
    server_globals.update(_moved_operations or {})
    register_register_routes(api=api, server_globals=server_globals)
    register_pos_routes(api=api, server_globals=server_globals)
    register_gift_card_routes(api=api, server_globals=server_globals)
    register_performance_routes(
        api=api, db=db, server_globals=server_globals,
        get_current_user=get_current_user,
        require_clients_view=require_admin_and_permission("clients_view"),
        perms_for=perms_for, business_today=business_today,
    )
    _moved_school = register_school_routes(
        api=api, db=db, server_globals=server_globals,
        get_current_user=get_current_user,
        manage_school_dep=require_admin_and_permission("manage_school"),
        manage_training_content_dep=require_admin_and_permission("manage_training_content"),
        perms_for=perms_for, school_events=school_events,
        persist_school_media=persist_school_media,
        school_media_data_url=school_media_data_url,
        school_media_file_path=school_media_file_path,
        require_school_access=require_school_access,
        checkpoint_overall_scores=checkpoint_overall_scores,
        program_model=program_model, create_program=create_program,
        update_program=update_program, now_iso=now_iso,
        homework_template_model=homework_template_model,
        create_homework_template=create_homework_template,
        school_enrollment_for_client=school_enrollment_for_client,
        compute_daily_progress=compute_daily_progress, streak_count=streak_count,
        client_safe_homework=client_safe_homework, client_practice_summary=client_practice_summary,
    )
    server_globals.update(_moved_school or {})
    register_training_routes(
        api=api, db=db, get_current_user=get_current_user, perms_for=perms_for,
        manage_sessions_dep=require_admin_and_permission("manage_training_sessions"),
        business_today=business_today, gid=gid, now_iso=now_iso,
        staff_school_delivery_channels=staff_school_delivery_channels,
        school_delivery_channels=school_delivery_channels,
        check_enrollment_module_readiness=check_enrollment_module_readiness,
        enrollment_summary=enrollment_summary, effective_lessons=effective_lessons,
        recommended_focus=recommended_focus,
        booking_training_assignment_for_day=booking_training_assignment_for_day,
    )

    async def _repair_board_train_spans() -> None:
        try:
            repaired = await repair_open_residential_spans(db)
            if repaired:
                logger.info("Board & Train scheduling migration: repaired %d open booking span(s)", repaired)
        except Exception as exc:
            logger.warning("Board & Train scheduling migration skipped (non-fatal): %s", exc)

    register_shop_routes(api=api, server_globals=server_globals)
    register_guest_shop_routes(api=api, server_globals=server_globals)
    shop_abandon.configure(server_globals=server_globals)
    from domains.shop import booking_addons as shop_booking_addons  # a booking's add-ons paid online
    shop_booking_addons.configure(server_globals=server_globals)
    shop_abandon.register_abandon_routes(api=api, server_globals=server_globals)
    register_shop_discovery_routes(api=api, server_globals=server_globals)
    register_shop_analytics_routes(api=api, server_globals=server_globals)
    register_shop_seo_routes(api=api, server_globals=server_globals)
    from domains.public_site.seo_routes import register_site_seo_routes
    register_site_seo_routes(api=api, server_globals=server_globals)
    # The public marketing website (sithappensohiodogtraining.com) and the
    # admin's Website section. Reads business facts; stores only page words,
    # banners, website photos and website settings.
    from domains.website.routes import register_website_routes, ensure_indexes as _website_indexes
    register_website_routes(api=api, server_globals=server_globals)

    async def _website_index():
        try:
            await _website_indexes(server_globals["db"])
        except Exception as exc:   # an index hiccup must never stop the app starting
            logger.warning("website: index creation skipped (non-fatal): %s", exc)
    app.add_event_handler("startup", _website_index)
    from domains.growth.routes import register_growth_routes
    register_growth_routes(api=api, server_globals=server_globals)
    from domains.growth.share import register_share_routes
    register_share_routes(api=api, server_globals=server_globals)
    from domains.growth.share import ensure_indexes as _share_indexes

    async def _share_token_index():
        await _share_indexes(server_globals["db"])
    app.add_event_handler("startup", _share_token_index)

    install_request_timing(app)
    app.add_event_handler("startup", _repair_board_train_spans)
    app.add_event_handler("startup", gift_card_services.ensure_indexes)
