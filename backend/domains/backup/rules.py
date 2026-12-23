"""Per-collection rules for the in-app backup.

Most collections round-trip by `id` (or by a string `_id`, see
STRING_ID_COLLECTIONS in server.py). The few below need more, and each rule
is pinned by backend/test_backup_coverage_guard.py.
"""
import base64
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, Optional, Tuple

from domains.operations import audit_redact

# Fields left out of the backup file. Shop photo derivatives (thumb / card /
# pdp / zoom) are raw bytes that JSON cannot carry: the download crashed on
# them and the auto-backup wrote them as "b'\\xff..'" text, which a restore
# then served as broken pictures. The original upload (`data`) is kept, and
# shop/media.ensure_derivatives rebuilds the sizes the first time a photo is
# viewed.
OMIT_FIELDS: Dict[str, Tuple[str, ...]] = {
    "shop_media": ("derivatives", "derivatives_built_at"),
}

# Collections whose rows hold raw bytes that must come back as they were.
# A Theme Studio image (theme_assets) is stored only as its resized pictures,
# or as the original animation: unlike a Shop photo there is no original left
# to rebuild them from, so they cannot simply be left out. JSON cannot carry
# bytes (see OMIT_FIELDS above for what happened when it tried), so the file
# carries each one as {BYTES_KEY: "<base64>"} and a restore turns it back.
BINARY_COLLECTIONS = frozenset({"theme_assets", "website_photos"})
BYTES_KEY = "__bytes_b64__"


def encode_binary(value: Any) -> Any:
    """`value` with every bytes value (bson Binary is bytes) written as base64 text."""
    if isinstance(value, (bytes, bytearray)):
        return {BYTES_KEY: base64.b64encode(bytes(value)).decode("ascii")}
    if isinstance(value, dict):
        return {k: encode_binary(v) for k, v in value.items()}
    if isinstance(value, list):
        return [encode_binary(v) for v in value]
    return value


def decode_binary(value: Any) -> Any:
    """The reverse of encode_binary. Anything that is not exactly the marker
    shape is left as it is; text that is not valid base64 stays a marker
    rather than becoming wrong bytes."""
    if isinstance(value, dict):
        if set(value) == {BYTES_KEY} and isinstance(value[BYTES_KEY], str):
            try:
                return base64.b64decode(value[BYTES_KEY], validate=True)
            except ValueError:
                return value
        return {k: decode_binary(v) for k, v in value.items()}
    if isinstance(value, list):
        return [decode_binary(v) for v in value]
    return value


# Folders inside the School media folder that the nightly media archive leaves
# out, and that a media restore carries across untouched. Video-session clips
# (domains/video_sessions/clips.py) are several hundred megabytes each and the
# archive is rewritten in full every night.
MEDIA_DIRS_NOT_ARCHIVED: Tuple[str, ...] = ("video_session_clips",)

# Rows stored without an `id`. A merge matches them on their natural key (the
# one the code itself writes them by). The old fallback inserted a second
# copy: a unique index refused it (favourites), or — found by a full-size
# restore drill — every merge doubled the drawer sessions, email templates,
# sign-in links and notification log.
MERGE_KEYS: Dict[str, Tuple[str, ...]] = {
    "shop_favorites": ("client_id", "kind", "ref_id"),
    "cash_drawer_sessions": ("date",),
    "claim_tokens": ("token",),
    "email_templates": ("slug",),
    "email_optouts": ("email",),     # domains/growth: one row per unsubscribed address
    "notification_log": ("key",),
    "settings": ("key",),            # the key/value rows; the main row has an id
    "task_dismissals": ("item_id",),
    "vaccine_dismissals": ("dog_id",),
    "website_pages": ("key",),       # domains/website: one row per page
}


def record_key(collection: str, doc: dict) -> Optional[str]:
    """The key a merge matches a row by, and the key a hard delete is logged under (domains/backup/deletion_log.py).

    The row's `id`; else its natural key (MERGE_KEYS, joined); else its string `_id` (the string-_id collections).
    Both sides call this, so a logged delete and the backed-up copy of that row always agree on the key."""
    if doc.get("id"):
        return str(doc["id"])
    natural = MERGE_KEYS.get(collection)
    if natural and all(doc.get(f) is not None for f in natural):
        return "\x1f".join(str(doc[f]) for f in natural)
    if isinstance(doc.get("_id"), str) and doc["_id"]:
        return doc["_id"]
    return None


def _parse_stamp(value: Any) -> Optional[datetime]:
    """An ISO timestamp as an aware datetime (a naive one is read as UTC), or None when unreadable."""
    if not value:
        return None
    try:
        when = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=timezone.utc)


def merge_skips_logged_deletion(deleted_ats: Iterable[Any], backup_at: Any) -> bool:
    """Whether a merge must leave out a backed-up row (audit #8 follow-up).

    `deleted_ats` are the times the row was hard-deleted live, from the deletion log
    (domains/backup/deletion_log.py). The owner removed the row after the backup was taken when any of
    those deletions came at or after `backup_at`, so an older copy must not bring it back. A deletion
    before the backup leaves the row in the file. Deletions at the same instant are skipped (never
    resurrected). With no backup time, or a stamp that can't be read, every logged deletion counts."""
    stamps = list(deleted_ats)
    if not stamps:
        return False
    backup = _parse_stamp(backup_at)
    if backup is None:
        return True
    for stamp in stamps:
        deleted = _parse_stamp(stamp)
        if deleted is None or deleted >= backup:
            return True
    return False


def merge_filter(collection: str, doc: dict, is_string_id: bool):
    """How a merge finds the live copy of `doc`, or None when it can't."""
    if is_string_id:
        return None
    if doc.get("id"):
        return {"id": doc["id"]}
    natural = MERGE_KEYS.get(collection)
    if natural and all(doc.get(f) is not None for f in natural):
        return {f: doc[f] for f in natural}
    return None


# Sequences a merge may only raise. Records made after the backup stay in the
# database during a merge, so putting the counter back would hand their
# confirmation / contestant / photo-order numbers out a second time.
# A booking lives in one place: an open visit in bookings, a finished one in bookings_archive (audit #8).
MERGE_TWIN: Dict[str, str] = {"bookings": "bookings_archive", "bookings_archive": "bookings"}

MERGE_MAX_FIELDS: Dict[str, str] = {
    "event_counters": "seq",
}

# A backed-up row whose natural key a different live row already holds. On a
# fresh server, startup seeds Trunk or Treat under a new id, so the backup's
# real event collided on its slug. The backup's row takes the live one over,
# but only while nothing points at the live one yet (its registrations or
# photo orders would be orphaned); otherwise the live row is kept and
# reported.
MERGE_TAKEOVER: Dict[str, Tuple[str, Tuple[Tuple[str, str], ...]]] = {
    "events": ("slug", (("event_registrations", "event_id"), ("event_photo_orders", "event_id"))),
}

# Money and the state that goes with it (audit #8). A merge restore writes a backed-up row over the live
# one, so an older backup used to roll back a balance, a spent credit, a checkout, a void or a refund.
# For a row that already exists live, the fields below keep their live value: the backup's copy is written
# only when the row is missing. Every other field is still overwritten, so content (notes, names, phones)
# reverts as before. A row that is missing live is restored whole, as before.
#
# Lists name the fields the app itself writes after the backup was taken. A replace restore is the only
# way to put money back wholesale, and it is unchanged.
BOOKING_MONEY: Tuple[str, ...] = (
    "status", "checked_in_at", "checked_in_by", "checked_out_at", "checked_out_by", "checked_out_by_name",
    "checked_out_lat", "checked_out_lng", "cancelled_at", "financial_locked", "financial_locked_by",
    "financial_locked_at", "financial_revision", "financial_reopened_at", "financial_reopened_reason",
    "payment_status", "payment_method", "paid_at", "amount_paid", "balance_due", "actual_price",
    "credit_value", "credit_service_type", "credits_deducted", "credit_lot_ids", "credit_lot_redemptions",
    "cash_revenue", "gift_card_funded", "tax_amount", "tax_rate_pct", "taxable_cash_amount",
    "checkout_discount", "multi_dog_discount", "cancellation_fee", "cancellation_charged",
    "additional_cash_charge", "group_bill_claim", "group_bill_pending", "group_bill_claimed_at",
)

MERGE_KEEP_LIVE: Dict[str, Tuple[str, ...]] = {
    "clients": ("credits", "training_credits", "boarding_credits", "photography_credits", "account_balance", "low_credit_emailed_at"),
    "credit_lots": ("qty_remaining", "refund_status", "voided_at", "void_reason", "voided_by", "last_redeemed_at"),
    "gift_cards": ("balance", "status", "money_keys", "last_used_at", "voided_at", "voided_by",
                   "topup_attempts_applied", "recipient_email", "email_delivered_to", "email_delivered_at",
                   "email_sending_at", "email_queued_at", "code_emailed_at"),
    "gift_card_topup_attempts": ("status",),
    "invoices": ("total", "subtotal", "amount_paid", "balance", "status"),
    "payments": ("status", "voided_at", "refunded_amount", "refund_attempts_applied", "stripe_dispute_id",
                 "stripe_dispute_key", "stripe_dispute_status", "stripe_dispute_event",
                 "stripe_dispute_payment", "stripe_dispute_loss", "stripe_dispute_notes"),
    "pos_sales": ("status", "voided_at", "void_reason", "line_items"),
    "retail_sales": ("amount", "status", "voided_at", "void_reason"),
    "bookings": BOOKING_MONEY,
    "bookings_archive": BOOKING_MONEY,
    "payment_plans": ("installments", "status", "paid_total", "remaining_total"),
    "shop_orders": ("status", "paid_at", "paid_after_cancel", "shop_last_applied_attempt_id",
                    "stripe_active_attempt_id", "refund_reconciliation_required", "lines"),
    "shop_payment_attempts": ("status", "stripe_payment_intent_id"),
    "stripe_refund_attempts": ("status", "stripe_refund_id"),
    "stripe_disputes": ("status",),
    # pay_rate is the rate a shift was worked at (audit #24): a historical fact, never repriced by a restore
    "time_clock_entries": ("clock_in_at", "clock_out_at", "hours", "break_minutes", "pay_rate"),
    "daily_closeouts": ("status",),
    "estimated_tax_payments": ("voided", "void_reason", "voided_by", "voided_at"),
    "sales_tax_filings": ("status", "filed_at", "payments"),
    "cash_drawer_sessions": ("status", "closed_at", "closed_by"),
    # A bill's due date moves only when it is paid, undone or edited; rolling it back re-opened a due date
    # whose payment (an expense row, which a merge keeps) was already logged, inviting a second payment.
    "bills": ("next_due", "due_day"),
    # A training program is the real record of a student's progress and standing (the School's own status is
    # a copy of it). Its state and position are kept live, so an older backup cannot un-graduate, un-withdraw or
    # move a student back a lesson, and a finished session cannot be replayed.
    "dog_programs": ("status", "access_state", "completed_at", "on_hold_at", "graduated_by", "graduated_by_name",
                     "graduation_ready", "current_module_id", "current_lesson_id", "goal_progress", "sessions_count"),
    # School HQ's copy of a student's status. The daily pass copies it from dog_programs; keeping it live too
    # means the two stay in step at once after a restore.
    "school_enrollments": ("status", "access_state", "completed_at"),
    # A checkpoint's grading is one state machine: a graded checkpoint keeps its result and its advance decision.
    "checkpoint_submissions": ("status", "grading_plan", "last_advance_conflict_at", "handler_scores", "dog_scores",
                               "handler_overall", "dog_overall", "outcome", "prescription", "graded_at",
                               "graded_by", "graded_by_name", "progression_deferred_for_module_quiz",
                               "trainer_assist_hold_active"),
    # A session draft is completed exactly once: its status and completion record stay live, so a restored
    # draft cannot be completed again and write a second log.
    "training_session_drafts": ("status", "completing_started_at", "completion_plan", "completing_claim_token",
                                "completed_log_id", "completed_at", "completed_by", "completed_by_name", "recap_ready"),
    # A discount code's use count only goes up, and switching a code off is the owner's decision: an older
    # backup must not hand back uses already spent (its limit would let them be spent again) or switch a
    # retired code back on.
    "shop_discount_codes": ("uses_total", "active"),
    # A review's moderation is a decision about particular words. Its status, and the rating and text that
    # status was given to, stay live: an older backup cannot re-publish a review the owner rejected, or put a
    # published badge on words the client has since rewritten (a rewrite goes back to pending).
    "shop_product_reviews": ("status", "moderated_at", "moderated_by", "rating", "text", "updated_at"),
    # How far a photography session's photos have got, and whether a customer can see a gallery. An older
    # backup must not move a delivered session back to "editing", put back a gallery the owner unpublished,
    # or hide one a customer has already been given.
    "photo_sessions": ("stage", "stage_at", "stage_by", "timeline"),
    "photo_galleries": ("status", "published_at", "published_by", "delivered_at", "unpublished_at"),
    # A sorted bank row and the expense it wrote go together: an older backup must not put a Business row back
    # to unreviewed (its expense stays), or sorting it again would log the expense twice.
    "bank_transactions": ("status", "category", "business_amount", "personal_amount", "note", "decided_at",
                          "decided_by", "expense_id", "match_key", "match_label", "rule_id", "rule_label"),
}

# Append-only money records and one-per-thing guards. A row that exists live is never rewritten; a row
# that is missing is restored whole. (Claim rows are the replay guard for an idempotent money action: a
# stale "processing" copy would replay it.)
MERGE_INSERT_ONLY = frozenset({
    "payment_ledger", "credit_adjustments", "gift_card_transactions", "booking_financial_events",
    "till_adjustments", "pos_drawer_audit", "inventory_movements", "tax_payments", "training_session_log",
    "stripe_payouts", "stripe_balance_transactions", "stripe_webhook_events", "stripe_unlinked_refunds",
    "pos_sale_claims", "pos_sale_void_claims", "pos_sale_return_claims", "payment_topup_claims",
    "payment_void_claims", "refund_idempotency_claims", "shop_checkout_claims", "auto_receipt_email_claims",
    "financial_adjustment_claims", "tab_adjustment_claims", "stripe_terminal_payment_claims",
    "booking_checkout_stripe_terminal_claims", "desk_action_claims",
    # A staff payment is recorded once and never edited; undoing it deletes it (through the deletion log).
    "payroll_payments",
    # One row per paid order that used a discount code: written once, never edited. (The per-client limit
    # counts these rows.)
    "shop_discount_code_redemptions",
    # A Theme Studio image is written once under its own id and never changed; a new upload is a new row.
    "theme_assets",
})


def merge_update(collection: str, doc: dict) -> dict:
    """The write a merge makes for one backed-up row (audit #8).

    An insert-only collection is written only when the row is missing. A collection with protected
    fields writes its other fields as before, and its protected fields only when the row is inserted. Any
    other row is overwritten whole, as before."""
    if collection in MERGE_INSERT_ONLY:
        return {"$setOnInsert": dict(doc)}
    keep = MERGE_KEEP_LIVE.get(collection)
    if not keep:
        return {"$set": dict(doc)}
    kept = {k: v for k, v in doc.items() if k in keep}
    rest = {k: v for k, v in doc.items() if k not in keep}
    update: Dict[str, Dict[str, Any]] = {}
    if rest:
        update["$set"] = rest
    if kept:
        update["$setOnInsert"] = kept
    return update or {"$set": dict(doc)}


def protected_fields(collection: str) -> Tuple[str, ...]:
    """The fields a merge keeps live for this collection (for the restore summary)."""
    if collection in MERGE_INSERT_ONLY:
        return ("*",)
    return MERGE_KEEP_LIVE.get(collection, ())



def strip_omitted(collection: str, doc: dict) -> dict:
    """The document without the fields this collection never carries."""
    omit = OMIT_FIELDS.get(collection)
    if not omit:
        return doc
    return {k: v for k, v in doc.items() if k not in omit}


def restore_row(collection: str, doc: dict) -> dict:
    """What a restore writes: strip_omitted, and an Audit Log entry never
    comes back holding a PIN, a sign-in code or a reset link (audit #7) —
    an older backup predates the scrub."""
    doc = strip_omitted(collection, doc)
    if collection == "audit_log":
        doc = audit_redact.clean_row(doc)
    if collection in BINARY_COLLECTIONS:
        doc = decode_binary(doc)   # the file's base64 text back into bytes
    return doc
