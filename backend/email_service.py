"""Resend email service for booking notifications.
All sends are non-blocking (asyncio.to_thread) and best-effort —
failures log a warning but never break the booking flow."""
import asyncio
import base64
import hashlib
import io
import json
import logging
import os
import re
import html as _html_mod
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

import qrcode
import resend
from pymongo.errors import DuplicateKeyError

from email_templates_registry import get_template as _registry_get_template
from domains.bookings.blocks import pretty_date, pretty_time

logger = logging.getLogger(__name__)

RESEND_API_KEY = os.environ.get("RESEND_API_KEY", "")
SENDER_EMAIL = os.environ.get("SENDER_EMAIL", "onboarding@resend.dev")
ADMIN_NOTIFICATION_EMAIL = os.environ.get("ADMIN_NOTIFICATION_EMAIL", "")
APP_PUBLIC_URL = os.environ.get("APP_PUBLIC_URL", "")

if RESEND_API_KEY:
    resend.api_key = RESEND_API_KEY


# Sprint 110eg-4 — Last Resend send failure (string). Populated by `_send()`
# so admin-facing test endpoints can surface the real error to the UI.
last_send_error: str | None = None
# The outbox row the last _send call left waiting for Quiet Hours to end (None
# when it went out or failed). Read it straight after the await, before any other.
last_send_held_key: str | None = None


BRAND_GREEN = "#8cc63f"
BRAND_BLUE = "#00a9e0"
BRAND_DARK = "#0f172a"

# -------------------------------------------------------------------
# Customization layer
# -------------------------------------------------------------------
# Server passes its motor `db` handle once on startup so this module can
# look up `email_templates` overrides + `email_settings` branding without
# importing server.py (which would create a circular import).
_db = None

# Short in-process cache so we don't hit Mongo on every send.
# Cleared explicitly by the admin API when an override is saved.
_TEMPLATE_CACHE: dict = {}
_TEMPLATE_CACHE_TS: float = 0.0
_SETTINGS_CACHE: dict | None = None
_SETTINGS_CACHE_TS: float = 0.0
_CACHE_TTL_SECONDS = 30.0


def set_db(db_handle) -> None:
    """Called once from server.py at startup."""
    global _db
    _db = db_handle


def invalidate_template_cache() -> None:
    global _TEMPLATE_CACHE, _TEMPLATE_CACHE_TS
    _TEMPLATE_CACHE = {}
    _TEMPLATE_CACHE_TS = 0.0


def invalidate_settings_cache() -> None:
    global _SETTINGS_CACHE, _SETTINGS_CACHE_TS
    _SETTINGS_CACHE = None
    _SETTINGS_CACHE_TS = 0.0


async def _get_template_override(slug: str) -> dict:
    """Return the override row for `slug`, or {} if no customization exists."""
    global _TEMPLATE_CACHE, _TEMPLATE_CACHE_TS
    if _db is None:
        return {}
    now = time.monotonic()
    if now - _TEMPLATE_CACHE_TS > _CACHE_TTL_SECONDS:
        _TEMPLATE_CACHE = {}
        _TEMPLATE_CACHE_TS = now
    if slug in _TEMPLATE_CACHE:
        return _TEMPLATE_CACHE[slug]
    try:
        doc = await _db.email_templates.find_one({"slug": slug}, {"_id": 0}) or {}
    except Exception as e:
        logger.warning("email_templates lookup failed for %s: %s", slug, e)
        doc = {}
    _TEMPLATE_CACHE[slug] = doc
    return doc


async def _get_email_settings() -> dict:
    """Return the singleton branding doc, or {} if not customized."""
    global _SETTINGS_CACHE, _SETTINGS_CACHE_TS
    if _db is None:
        return {}
    now = time.monotonic()
    if _SETTINGS_CACHE is not None and (now - _SETTINGS_CACHE_TS) < _CACHE_TTL_SECONDS:
        return _SETTINGS_CACHE
    try:
        doc = await _db.email_settings.find_one({"_id": "singleton"}, {"_id": 0}) or {}
    except Exception as e:
        logger.warning("email_settings lookup failed: %s", e)
        doc = {}
    _SETTINGS_CACHE = doc
    _SETTINGS_CACHE_TS = now
    return doc


async def google_review_url(email_settings: Optional[dict] = None) -> str:
    """The business's ONE Google review link.

    It is set in Settings -> Review Links (settings.review_links.google_url) and
    used by the staff "Request Review" button and the report-card email alike. The
    Email Designer used to keep a second copy (email_settings.google_review_url); a
    link saved only there still works, so nothing an owner already set is lost.
    """
    link = ""
    if _db is not None:
        try:
            row = await _db.settings.find_one({"id": "global"}, {"_id": 0, "review_links.google_url": 1}) or {}
            link = str((row.get("review_links") or {}).get("google_url") or "").strip()
        except Exception as e:
            logger.warning("review link lookup failed: %s", e)
    if link:
        return link
    if email_settings is None:
        email_settings = await _get_email_settings()
    return str((email_settings or {}).get("google_review_url") or "").strip()


_VAR_RE = re.compile(r"\{\{\s*(\w+)\s*\}\}")


class TrustedHtml(str):
    """Markup that is ALREADY HTML and must not be escaped again.

    This is the ONLY way to get raw markup through the renderer, and it has
    to be asked for by name. Everything else — every client name, dog name,
    note, reason and title that reaches an email — is text, and text is
    escaped. That is the right way round: a new field added a year from now
    is safe because somebody did nothing, not because they remembered
    something.

    Wrap the smallest possible thing. `TrustedHtml("<br/>".join(...))` around
    a list whose ITEMS have been escaped is right; wrapping a whole string
    that still has a client's name inside it is how this gets defeated.
    """
    __slots__ = ()


def _h(value) -> str:
    """One value, ready to sit in HTML. TrustedHtml passes through untouched;
    everything else is escaped, quotes included, because these values land in
    attributes (`alt`, `title`) as well as in text."""
    if isinstance(value, TrustedHtml):
        return str(value)
    if value is None:
        return ""
    return _html_mod.escape(str(value), quote=True)


# Schemes we are willing to write into an href/src. An allowlist, because
# escaping does nothing about `javascript:` — the quotes are all perfectly
# well-formed, and the browser still runs it. `data:` is permitted for
# images only (the install-QR code is one, and an operator may paste a
# data-URL logo); `data:text/html` is exactly the thing being excluded.
_URL_SCHEME_OK = ("http://", "https://", "mailto:", "tel:", "sms:", "cid:", "data:image/")
_URL_RELATIVE_OK = ("/", "#", "./", "../")


def _safe_url(url) -> str:
    """A URL fit to put in an attribute, or "" if it is not a link we will
    write. Never returns something that could execute."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    low = raw.lower()
    if low.startswith(_URL_SCHEME_OK) or raw.startswith(_URL_RELATIVE_OK):
        return _html_mod.escape(raw, quote=True)
    return ""


def _substitute(text: str, ctx: dict, *, into: str) -> str:
    """Replace `{{var}}` placeholders using `ctx`. Missing vars stay as-is so
    the operator can spot typos in their template.

    `into` says what the result becomes, and there is no default, so every
    call site has to have decided:

      into="html"  the TEMPLATE is markup (an intro_html, an agreement) and
                   the VALUES are not. Each value is escaped on the way in,
                   unless it is TrustedHtml. The template's own tags survive.
      into="text"  the result is plain text — a subject line, or a title that
                   something downstream will escape when it places it. Values
                   go in as they are, and escaping happens once, later.

    Escaping in exactly one place is the whole point. Doing it here AND at
    output is how `Garrett &amp; Lexi` reaches somebody's inbox.
    """
    if into not in ("html", "text"):
        raise ValueError("_substitute(into=) must be 'html' or 'text'")
    if not text:
        return text
    escape_values = into == "html"

    def _r(m):
        k = m.group(1)
        if k in ctx and ctx[k] is not None:
            return _h(ctx[k]) if escape_values else str(ctx[k])
        return m.group(0)
    return _VAR_RE.sub(_r, text)


def _qr_data_url(url: str) -> str:
    """Return a base64 data: URL containing a 200x200 PNG QR code for `url`.
    Cached per-URL so we don't regenerate on every email send."""
    if url in _QR_CACHE:
        return _QR_CACHE[url]
    img = qrcode.make(url, box_size=6, border=2)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    data = base64.b64encode(buf.getvalue()).decode("ascii")
    data_url = f"data:image/png;base64,{data}"
    _QR_CACHE[url] = data_url
    return data_url


_QR_CACHE: dict = {}


def _install_footer() -> str:
    """Branded "Install the app" block (QR + iOS/Android steps) appended
    inside the white card of every client-facing email. No-op if APP_PUBLIC_URL
    isn't configured."""
    if not APP_PUBLIC_URL:
        return ""
    qr = _qr_data_url(APP_PUBLIC_URL)
    return f"""
<div style="margin-top:28px;border-top:1px solid #e2e8f0;padding-top:20px;">
  <p style="margin:0 0 12px 0;color:{BRAND_DARK};font-size:14px;font-weight:900;text-transform:uppercase;letter-spacing:0.08em;">📱 Install the app on your phone</p>
  <table cellpadding="0" cellspacing="0" style="width:100%;">
    <tr>
      <td style="vertical-align:top;width:120px;padding-right:16px;">
        <img src="{qr}" alt="Scan to open Sit Happens" width="110" height="110" style="display:block;border:4px solid #fff;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.08);" />
      </td>
      <td style="vertical-align:top;color:#334155;font-size:13px;line-height:1.55;">
        <strong style="color:{BRAND_DARK};">Scan the QR with your phone camera</strong> to open your client portal, then:
        <ul style="margin:8px 0 0 18px;padding:0;color:#334155;">
          <li><strong>iPhone:</strong> tap <span style="white-space:nowrap;">Share <span style="font-size:11px;">⬆️</span></span> → <em>Add to Home Screen</em></li>
          <li><strong>Android:</strong> tap the <span style="white-space:nowrap;">⋮ menu</span> → <em>Install app</em></li>
        </ul>
        <p style="margin:10px 0 0 0;color:#64748b;font-size:12px;">Opens in one tap — no app store needed.</p>
      </td>
    </tr>
  </table>
</div>"""


def _wrap(title: str, intro: str, rows: list, cta_text: str | None = None, cta_url: str | None = None, show_install: bool = True, body_html: str = "", settings: dict | None = None) -> str:
    """Render the standard branded email HTML.

    `settings` is the admin-customizable branding doc (logo, colors, signature,
    footer text). When omitted, the original hardcoded Sit Happens look is used.

    This function is where values become markup, so this is where escaping
    happens — once, and here.

      TEXT, escaped:  title, cta_text, brand_name, and every row key and
                      value. These carry client names, dog names, notes,
                      reasons, order details — anything somebody typed.
      URLs, checked:  cta_url and logo_url go into attributes, where escaping
                      alone would still happily run a `javascript:` link.
      HTML, as-is:    intro, body_html, signature_html, footer_html. These are
                      deliberately markup — an operator writes bold text and
                      links into them on purpose, and anything untrusted
                      inside them was escaped before it got here (see
                      _substitute).

    A row value that really is markup must say so by being TrustedHtml. There
    is exactly one of those today (the bulk-booking "Skipped" list), and it
    escapes its own parts before joining them.
    """
    s = settings or {}
    brand_green = s.get("brand_green") or BRAND_GREEN
    brand_blue = s.get("brand_blue") or BRAND_BLUE
    brand_dark = s.get("brand_dark") or BRAND_DARK
    brand_name = s.get("brand_name") or "Sit Happens"
    logo_url = s.get("logo_url") or ""
    signature_html = s.get("signature_html") or ""
    footer_html = s.get("footer_html") or "Sit Happens Dog Training · Daycare · Boarding<br/>You're receiving this because of activity on your Sit Happens account."
    rows_html = "".join(
        f'<tr><td style="padding:8px 0;color:#64748b;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;width:140px;">{_h(k)}</td>'
        f'<td style="padding:8px 0;color:#0f172a;font-size:15px;font-weight:600;">{_h(v)}</td></tr>'
        for k, v in rows
    )
    cta_href = _safe_url(cta_url)
    cta_html = (
        f'<a href="{cta_href}" style="display:inline-block;background:{brand_blue};color:#fff;text-decoration:none;'
        f'padding:14px 28px;border-radius:6px;font-weight:800;text-transform:uppercase;letter-spacing:0.1em;font-size:13px;">{_h(cta_text)}</a>'
        if cta_text and cta_href else ""
    )
    install_html = _install_footer() if show_install else ""
    rows_block = f'<table cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;margin:8px 0 20px 0;">{rows_html}</table>' if rows_html else ""
    logo_href = _safe_url(logo_url)
    logo_block = (
        f'<img src="{logo_href}" alt="{_h(brand_name)}" style="max-height:48px;max-width:200px;display:block;margin-bottom:10px;" />'
        if logo_href else ""
    )
    signature_block = (
        f'<div style="margin-top:20px;color:#334155;font-size:14px;line-height:1.6;">{signature_html}</div>'
        if signature_html else ""
    )
    return f"""<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
        <tr><td style="background:{brand_dark};padding:24px 32px;">
          {logo_block}
          <p style="margin:0;color:{brand_green};font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.25em;">{_h(brand_name)}</p>
          <h1 style="margin:6px 0 0 0;color:#fff;font-size:22px;font-weight:900;letter-spacing:-0.01em;">{_h(title)}</h1>
        </td></tr>
        <tr><td style="padding:28px 32px;">
          <p style="margin:0 0 18px 0;color:#334155;font-size:15px;line-height:1.5;">{intro}</p>
          {rows_block}
          {body_html}
          {cta_html}
          {signature_block}
          {install_html}
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;">
          <p style="margin:0;color:#94a3b8;font-size:12px;line-height:1.5;">{footer_html}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>"""


def _service_label(svc: str) -> str:
    return {"daycare": "Daycare", "boarding": "Boarding", "training": "Training", "grooming": "Grooming"}.get(svc, svc.title())


# Visits booked for a set time (server.TIME_SLOTTED_SERVICES) and Meet & Greets.
_TIMED_SERVICES = ("training", "grooming", "photography")


def _booking_label(booking: dict) -> str:
    """What the client booked, in their words — a Meet & Greet is stored as
    service_type "other" (audit #41)."""
    if booking.get("is_meet_greet"):
        return "Meet & Greet"
    if booking.get("is_video_session"):   # domains/video_sessions — also stored as "other"
        return "Video Help Session"
    label = _service_label(booking.get("service_type", ""))
    if booking.get("service_type") == "grooming" and booking.get("grooming_type"):
        label += " · " + ("Bath" if booking["grooming_type"] == "bath" else "Nail Trim")
    return label


def _appointment_time(booking: dict) -> str:
    """'2:30 PM' for a visit booked at a set time; '' for a stay or no time."""
    t = str(booking.get("time") or "").strip()
    if not t or not (booking.get("is_meet_greet") or booking.get("is_video_session") or booking.get("service_type") in _TIMED_SERVICES):
        return ""
    return pretty_time(t)


def _video_session_rows(booking: dict) -> list:
    """How a video session is joined. `video_join_url` is put on the booking
    by whoever sends the email (it lives in Settings, not on the booking)."""
    if not booking.get("is_video_session"):
        return []
    rows = [("Where", "On a video call from home. Your dog stays with you.")]
    if booking.get("video_join_url"):
        rows.append(("Join the call", booking["video_join_url"]))
    rows.append(("How to join", "Open the link a few minutes early, or use the Join button in your portal. We'll let you in when we're ready."))
    return rows


def _date_range(start: str, end: str | None) -> str:
    if end and end != start:
        return f"{start} → {end}"
    return start




def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _serialize_attachments(attachments: list | None) -> list:
    stored = []
    for item in attachments or []:
        raw = item.get("content", b"")
        if isinstance(raw, list):
            raw = bytes(raw)
        elif isinstance(raw, str):
            raw = raw.encode("utf-8")
        stored.append({
            "filename": item.get("filename") or "attachment",
            "content_b64": base64.b64encode(raw).decode("ascii"),
        })
    return stored


def _deserialize_attachments(attachments: list | None) -> list:
    restored = []
    for item in attachments or []:
        try:
            raw = base64.b64decode(item.get("content_b64") or "")
        except Exception:
            raw = b""
        restored.append({
            "filename": item.get("filename") or "attachment",
            "content": list(raw),
        })
    return restored


async def _queue_email(
    *,
    to_email: str,
    subject: str,
    html: str,
    outbox_key: str,
    on_success: dict | None,
    attachments: list | None,
    error: str,
    document_id: str | None = None,
    guard: dict | None = None,
) -> bool:
    """Persist an automated email for retry. The key is unique so repeated
    scheduler/check-out attempts update one pending row instead of duplicating it.

    `document_id`, when provided, is used as the Mongo `_id` for the upsert
    filter instead of `key`. Every Mongo collection's `_id` index is
    ALWAYS uniquely enforced with no schema change required — so two truly
    concurrent callers passing the SAME document_id can never both create a
    row: whichever loses the race hits a real DuplicateKeyError on its
    insert attempt, caught below and treated as "already queued by the
    other caller." Existing callers that omit document_id keep the exact
    prior behavior (upsert keyed on `key` alone, no new constraint) —
    unrelated automated emails are unaffected."""
    if _db is None or not to_email or not outbox_key:
        return False
    now = _utc_now_iso()
    filter_ = {"_id": document_id} if document_id else {"key": outbox_key}
    try:
        existing = await _db.email_outbox.find_one(filter_, {"_id": 0, "status": 1})
        if existing and existing.get("status") == "delivered_pending_stamp":
            return True
        try:
            await _db.email_outbox.update_one(
                filter_,
                {
                    "$setOnInsert": {
                        "key": outbox_key,
                        "to_email": to_email,
                        "subject": subject,
                        "html": html,
                        "attachments": _serialize_attachments(attachments),
                        "on_success": on_success or {},
                        "guard": guard or None,
                        "created_at": now,
                        "attempts": 0,
                    },
                    "$set": {
                        "status": "pending",
                        "last_error": error,
                        "next_attempt_at": now,
                        "updated_at": now,
                    },
                },
                upsert=True,
            )
        except DuplicateKeyError:
            pass  # a concurrent call already created this exact _id — the row exists either way
        logger.info("Queued automated email %s to %s (%s)", outbox_key, to_email, error)
        return True
    except Exception as exc:
        logger.error("Could not queue automated email %s: %s", outbox_key, exc)
        return False


async def _queue_delivery_stamp(outbox_key: str, on_success: dict, error: str) -> None:
    """Persist only the post-delivery stamp when Resend accepted the message
    but the database stamp failed. These rows are never resent."""
    if _db is None or not outbox_key:
        return
    now = _utc_now_iso()
    await _db.email_outbox.update_one(
        {"key": outbox_key},
        {
            "$setOnInsert": {"key": outbox_key, "created_at": now, "attempts": 0},
            "$set": {
                "status": "delivered_pending_stamp",
                "on_success": on_success,
                "delivered_at": now,
                "last_error": error,
                "updated_at": now,
            },
        },
        upsert=True,
    )


async def _apply_outbox_success(action: dict | None) -> None:
    if _db is None or not action:
        return
    kind = action.get("type")
    now = _utc_now_iso()
    if kind == "notification_log":
        key = action.get("key")
        if key:
            meta = dict(action.get("meta") or {})
            await _db.notification_log.update_one(
                {"key": key},
                {"$setOnInsert": {"key": key, "sent_at": now, **meta}},
                upsert=True,
            )
    elif kind == "client_low_credit":
        client_id = action.get("client_id")
        service_type = action.get("service_type")
        if client_id and service_type:
            await _db.clients.update_one(
                {"id": client_id},
                {"$set": {f"low_credit_emailed_at.{service_type}": {
                    "balance": action.get("balance"),
                    "at": now,
                }}},
            )
    elif kind == "gift_card_emailed":
        # A gift card's code really reached somebody — only now is the card
        # marked emailed (audit 2026-09-25 #56).
        card_id = action.get("card_id")
        if card_id:
            await _db.gift_cards.update_one({"id": card_id, "code_emailed_at": None},
                                            {"$set": {"code_emailed_at": now}})
            await _db.gift_cards.update_one(
                {"id": card_id},
                {"$set": {"email_delivered_at": now, "email_delivered_to": action.get("to") or ""},
                 "$unset": {"email_sending_at": ""}},
            )
            await _clear_gift_card_queue_flag(card_id)
    elif kind == "system_run":
        run_id = action.get("id")
        if run_id:
            await _db.system_runs.update_one(
                {"id": run_id},
                {"$set": {"id": run_id, "sent": 1, "sent_at": now, **(action.get("meta") or {})}},
                upsert=True,
            )
    elif kind == "bulk_email_sent":
        # A bulk email really went: only now is it on the family's timeline, and a
        # held one moves from "queued" to "sent" on its history row (a direct send
        # finds no history row yet — it is written after the loop and counts it).
        tl = dict(action.get("timeline") or {})
        if tl.get("id") and tl.get("client_id"):
            await _db.client_communications.update_one(
                {"id": tl["id"]}, {"$setOnInsert": {**tl, "type": "email", "occurred_at": now}}, upsert=True)
        await _mark_campaign_delivered(action, now)
        if action.get("history_id"):
            await _db.bulk_email_history.update_one({"id": action["history_id"], "queued_count": {"$gt": 0}},
                                                    {"$inc": {"success_count": 1, "queued_count": -1}})
    elif kind == "announcement_sent":
        # One family has the announcement now (audit #88): its marker stops a repeat, and the count is real.
        await _mark_campaign_delivered(action, now)
        if action.get("announcement_id"):
            await _db.announcement_broadcasts.update_one({"id": action["announcement_id"], "queued_count": {"$gt": 0}},
                                                         {"$inc": {"sent_count": 1, "queued_count": -1}})
    elif kind == "report_card_sent":
        # A Day-in-Pictures email that waited for Quiet Hours: stamped only while
        # it is still the visit's latest attempt (a Re-send replaces it).
        if action.get("booking_id") and action.get("attempted_at"):
            await _db.bookings.update_one(
                {"id": action["booking_id"], "report_card_email_attempted_at": action["attempted_at"]},
                {"$set": {"report_card_email_sent_at": now},
                 "$unset": {"report_card_email_queued_at": "", "report_card_email_error": ""}},
            )


async def _clear_gift_card_queue_flag(card_id: str | None) -> None:
    """A card says "queued" only while an email for it is really waiting."""
    if not card_id:
        return
    rx = "^" + re.escape(f"gift_card_delivered:{card_id}") + "(:|$)"
    if await _db.email_outbox.find_one({"key": {"$regex": rx}, "status": "pending"}, {"_id": 1}):
        return
    await _db.gift_cards.update_one({"id": card_id}, {"$unset": {"email_queued_at": ""}})


# Automatic client emails that wait in the outbox (quiet hours, a failed
# send). A family archived — or a dog removed — before the retry gets none of
# them (audit #36); receipts and anything staff sent by hand still go.
_AUTOMATIC_CLIENT_JOBS = {"birthday", "vaccine_expiry_30d", "hw_weekly_digest", "hw_reminder"}


async def _about_someone_gone(client_id: str | None, dog_id: str | None) -> bool:
    live = {"$in": [None, ""]}
    if dog_id:
        dog = await _db.dogs.find_one({"id": dog_id}, {"_id": 0, "deleted_at": 1, "owner_id": 1})
        if not dog or dog.get("deleted_at"):
            return True
        client_id = client_id or dog.get("owner_id")
    if client_id:
        return not await _db.clients.find_one({"id": client_id, "deleted_at": live}, {"_id": 1})
    return False


async def _outbox_row_still_wanted(action: dict | None) -> bool:
    """Checked right before a queued email is retried. A gift card's code is
    money: never send it for a card voided in the meantime, to an address
    staff have since corrected, or a second time once it has arrived."""
    if action and action.get("type") == "client_low_credit":
        if await _about_someone_gone(action.get("client_id"), None):
            return False
        # Only the balance the family was last warned about: a top-up, or a
        # further drop, while this waited makes it stale.
        svc = action.get("service_type")
        if not svc:
            return True
        field = {"training": "training_credits", "boarding": "boarding_credits"}.get(svc, "credits")
        c = await _db.clients.find_one({"id": action.get("client_id")}, {"_id": 0, "low_credit_emailed_at": 1, field: 1})
        stamp = ((c or {}).get("low_credit_emailed_at") or {}).get(svc)
        if not (isinstance(stamp, dict) and stamp.get("balance") == action.get("balance")):
            return False
        try:
            return float((c or {}).get(field) or 0) <= 2   # topped up by any route (a pack, a refund) while it waited
        except (TypeError, ValueError):
            return True
    # Already went out (sent directly while this copy waited): never a second one.
    if action and action.get("type") == "notification_log" and action.get("key") and \
            await _db.notification_log.find_one({"key": action["key"]}, {"_id": 1}):
        return False
    if action and action.get("type") == "system_run" and action.get("id") and \
            await _db.system_runs.find_one({"id": action["id"], "sent": 1}, {"_id": 1}):
        return False
    if action and (action.get("meta") or {}).get("kind") in ("photo_gallery_ready", "photo_gallery_expiring"):
        # A gallery unpublished, removed or expired while its email waited gets none.
        return await _photo_gallery_still_shown((action.get("meta") or {}).get("gallery_id"), (action.get("meta") or {}).get("url"))
    if action and (action.get("meta") or {}).get("kind") == "photo_shared_gallery":
        # Removed, changed or past its last day while the email waited: it never goes.
        return await _photo_shared_gallery_still_true(action.get("meta") or {})
    if action and (action.get("meta") or {}).get("kind") in PHOTO_SESSION_KINDS:
        # A session moved or cancelled while its email waited never gets the stale one.
        return await _photo_session_email_still_true(action.get("meta") or {})
    if action and (action.get("meta") or {}).get("kind") == "shop_order_ready":
        # Held overnight by Quiet Hours: only while it's still waiting to be collected.
        from domains.shop import pickup as shop_pickup
        return await shop_pickup.still_wanted(_db, (action.get("meta") or {}).get("order_id"))
    if action and (action.get("meta") or {}).get("kind") == "growth_followup":
        # Booked, unsubscribed, archived or closed while it waited: it never goes.
        from domains.growth import followups as growth_followups
        return await growth_followups.still_wanted(_db, action.get("meta") or {})
    if action and action.get("type") == "notification_log" and (action.get("meta") or {}).get("job") in _AUTOMATIC_CLIENT_JOBS:
        meta = action.get("meta") or {}
        return not await _about_someone_gone(meta.get("client_id"), meta.get("dog_id"))
    if not action or action.get("type") != "gift_card_emailed":
        return True
    card = await _db.gift_cards.find_one(
        {"id": action.get("card_id")},
        {"_id": 0, "status": 1, "recipient_email": 1, "email_delivered_at": 1})
    if not card or (card.get("status") or "") in ("voided", "stock"):
        return False
    if (card.get("recipient_email") or "").strip().lower() != (action.get("to") or "").strip().lower():
        return False
    if action.get("first") and card.get("email_delivered_at"):
        return False
    return True


def _day_log(hw: dict | None, day_number) -> dict:
    for lo in (hw or {}).get("section_logs") or []:
        try:
            if int(lo.get("day_number") or 0) == int(day_number or 0):
                return lo
        except (TypeError, ValueError):
            continue
    return {}


async def _hold_guard_ok(guard: dict | None) -> bool:
    """An email held for Quiet Hours goes only while what it says is still
    true: a booking approved at 10 pm and cancelled at 11 pm sends nothing in
    the morning. An unknown kind, or a check that errors, sends. (A document
    found without any projected field comes back as {}: test `is None`.)"""
    if not guard or _db is None:
        return True
    kind = guard.get("kind")
    try:
        if kind in ("booking_approved", "booking_rejected"):
            b = await _db.bookings.find_one({"id": guard.get("booking_id")}, {"_id": 0, "status": 1})
            status = ((b or {}).get("status") or "").lower()
            if kind == "booking_rejected":
                return status == "rejected"
            return b is not None and status not in ("cancelled", "canceled", "rejected", "no_show")
        if kind == "photo_gallery":
            # Published at 10 pm and taken back at 11 pm: nothing goes in the morning.
            return await _photo_gallery_still_shown(guard.get("gallery_id"), guard.get("url"))
        if kind == "photo_shared_gallery":
            return await _photo_shared_gallery_still_true(guard)
        if kind == "photo_session":
            return await _photo_session_email_still_true(guard)   # its meta: which email, which day and time
        if kind == "photo_session_cancelled":
            return await _photo_session_email_still_true({"kind": "photo_session_cancelled", "session_key": guard.get("session_key")})
        if kind == "report_card":
            b = await _db.bookings.find_one({"id": guard.get("booking_id")}, {"_id": 0, "report_card_email_attempted_at": 1})
            return b is not None and b.get("report_card_email_attempted_at") == guard.get("attempted_at")
        if kind in ("homework", "homework_day", "certificate"):
            hw = await _db.homework.find_one({"id": guard.get("homework_id")},
                                             {"_id": 0, "section_logs": 1, "certificate_uploaded_at": 1})
            if hw is None:
                return False
            if kind == "certificate":
                return bool(hw.get("certificate_uploaded_at"))
            if kind == "homework_day":
                log = _day_log(hw, guard.get("day_number"))
                return bool(log) and log.get("submission_status") == guard.get("status") \
                    and log.get("reviewed_at") == guard.get("reviewed_at")
            return True
        if kind == "announcement":
            a = await _db.announcements.find_one({"id": guard.get("announcement_id")}, {"_id": 0, "published": 1, "expires_on": 1})
            if a is None or not a.get("published", True):
                return False
            expires = (a.get("expires_on") or "").strip()
            if expires and expires < _ohio_now().date().isoformat():
                return False
        if kind in ("announcement", "marketing"):
            c = await _db.clients.find_one({"id": guard.get("client_id"), "deleted_at": {"$in": [None, ""]}},
                                           {"_id": 0, "marketing_email_opt_out": 1})
            return c is not None and not c.get("marketing_email_opt_out")
    except Exception as exc:
        logger.warning("Held email check %s failed, sending anyway: %s", kind, exc)
    return True


async def process_email_outbox(db_handle=None, limit: int = 50) -> dict:
    """Retry durable automated-email rows. Successful sends apply their
    delivery stamp only after Resend accepts the message."""
    global _db
    if db_handle is not None:
        _db = db_handle
    if _db is None:
        return {"sent": 0, "failed": 0, "reason": "database unavailable"}
    if await _is_in_quiet_hours():
        return {"sent": 0, "failed": 0, "quiet_hours": True}
    now = _utc_now_iso()
    # Finish delivery stamps that previously failed after Resend had already
    # accepted the email. Never resend those rows.
    delivered_rows = await _db.email_outbox.find(
        {"status": "delivered_pending_stamp"}, {"_id": 0},
    ).sort("created_at", 1).to_list(limit)
    stamped = 0
    for row in delivered_rows:
        try:
            await _apply_outbox_success(row.get("on_success"))
            await _db.email_outbox.delete_one({"key": row.get("key")})
            stamped += 1
        except Exception as exc:
            await _db.email_outbox.update_one(
                {"key": row.get("key")},
                {"$set": {"last_error": f"delivery stamp failed: {exc}", "updated_at": _utc_now_iso()}},
            )

    rows = await _db.email_outbox.find(
        {"status": "pending", "next_attempt_at": {"$lte": now}},
        {"_id": 0},
    ).sort("created_at", 1).to_list(max(0, limit - stamped))
    sent = 0
    failed = 0
    for row in rows:
        if not await _outbox_row_still_wanted(row.get("on_success")) or not await _hold_guard_ok(row.get("guard")):
            await _db.email_outbox.delete_one({"key": row.get("key"), "status": "pending"})
            action = row.get("on_success") or {}
            if action.get("type") == "gift_card_emailed":
                await _clear_gift_card_queue_flag(action.get("card_id"))
            if action.get("type") == "bulk_email_sent" and action.get("history_id"):
                await _db.bulk_email_history.update_one({"id": action["history_id"], "queued_count": {"$gt": 0}},
                                                        {"$inc": {"queued_count": -1}})
            if action.get("type") == "announcement_sent" and action.get("announcement_id"):
                # Cancelled before it went: unpublished, expired, or the family unsubscribed first (audit #88).
                await _db.announcement_broadcasts.update_one({"id": action["announcement_id"], "queued_count": {"$gt": 0}},
                                                             {"$inc": {"queued_count": -1, "cancelled_count": 1}})
            continue
        ok = await _send(
            row.get("to_email") or "",
            row.get("subject") or "",
            row.get("html") or "",
            outbox_key=row.get("key"),
            attachments=_deserialize_attachments(row.get("attachments")),
            queue_on_failure=False,
            from_outbox=True,
        )
        if ok:
            await _db.email_outbox.update_one(
                {"key": row.get("key")},
                {"$set": {"status": "delivered_pending_stamp", "delivered_at": _utc_now_iso()}},
            )
            try:
                await _apply_outbox_success(row.get("on_success"))
                await _db.email_outbox.delete_one({"key": row.get("key")})
                sent += 1
            except Exception as exc:
                failed += 1
                await _db.email_outbox.update_one(
                    {"key": row.get("key")},
                    {"$set": {"last_error": f"delivery stamp failed: {exc}", "updated_at": _utc_now_iso()}},
                )
        else:
            if last_send_error == "Quiet hours active":
                break   # Quiet Hours began mid-run: the rest wait, no attempt used
            err = last_send_error or "email_send_failed"
            action = row.get("on_success") or {}
            if action.get("type") == "report_card_sent" and action.get("booking_id") and action.get("attempted_at"):
                # A held Day-in-Pictures email that won't go says so on the visit
                # (its Retry replaces this copy); a later success clears it.
                await _db.bookings.update_one(
                    {"id": action["booking_id"], "report_card_email_attempted_at": action["attempted_at"],
                     "report_card_email_sent_at": {"$in": [None, ""]}},
                    {"$set": {"report_card_email_error": str(err)[:300]}})
            failed += 1
            attempts = int(row.get("attempts") or 0) + 1
            delay_minutes = min(360, 5 * (2 ** min(attempts - 1, 6)))
            await _db.email_outbox.update_one(
                {"key": row.get("key")},
                {"$set": {
                    "attempts": attempts,
                    "last_error": err,
                    "last_attempt_at": _utc_now_iso(),
                    "next_attempt_at": (datetime.now(timezone.utc) + timedelta(minutes=delay_minutes)).isoformat(),
                }},
            )
    return {"sent": sent, "stamped": stamped, "failed": failed, "checked": len(rows) + len(delivered_rows)}


def _hm_minutes(value) -> int | None:
    """"21:00" or "9:00" -> minutes after midnight; anything else -> None."""
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", str(value or ""))
    if not m or int(m.group(1)) > 23 or int(m.group(2)) > 59:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def _ohio_now() -> datetime:
    return datetime.now(ZoneInfo("America/New_York"))


async def _quiet_comms() -> dict:
    """The owner's Quiet Hours settings, read straight from the settings
    document: the email worker must never need server.py to know it is night."""
    if _db is None:
        return {}
    s = await _db.settings.find_one({"id": "global"}, {"_id": 0, "day_to_day.comms": 1}) or {}
    return (s.get("day_to_day") or {}).get("comms") or {}


async def _is_in_quiet_hours() -> bool:
    """True inside the owner's Quiet Hours (Ohio time). Times are compared as
    minutes, so "9:00" works; start == end means off (otherwise held emails
    would never leave)."""
    try:
        comms = await _quiet_comms()
        start = _hm_minutes(comms.get("quiet_hours_start"))
        end = _hm_minutes(comms.get("quiet_hours_end"))
        if not comms.get("quiet_hours_enabled") or start is None or end is None or start == end:
            return False
        now = _ohio_now()
        mins = now.hour * 60 + now.minute
        if end < start:   # spans midnight, e.g. 21:00 -> 08:00
            return mins >= start or mins < end
        return start <= mins < end
    except Exception:
        return False


async def _quiet_window_id() -> str:
    """The Ohio date the latest Quiet Hours window started on: the same for an
    email held at 23:30 and its twin at 07:00, different the next night."""
    now = _ohio_now()
    try:
        start = _hm_minutes((await _quiet_comms()).get("quiet_hours_start"))
    except Exception:
        start = None
    if start is None or now.hour * 60 + now.minute >= start:
        return now.date().isoformat()
    return (now.date() - timedelta(days=1)).isoformat()


def _held_key(window: str, to_email: str, subject: str, html: str, attachments: list | None,
              guard: dict | None, on_success: dict | None) -> str:
    """One held row per distinct email per Quiet Hours window: the same email
    twice in one night waits once; the same words another night are another email."""
    h = hashlib.sha256()
    for part in ((to_email or "").strip().lower(), subject or "", html or "",
                 json.dumps(guard or {}, sort_keys=True, default=str),
                 json.dumps(on_success or {}, sort_keys=True, default=str)):
        h.update(part.encode("utf-8") + b"\x00")
    for a in attachments or []:
        content = a.get("content") or b""
        data = bytes(content) if isinstance(content, (list, bytes, bytearray)) else str(content).encode("utf-8")
        h.update(str(a.get("filename") or "").encode("utf-8") + b"\x00" + hashlib.sha256(data).digest())
    return f"qh:{window}:{h.hexdigest()}"


async def _send(
    to_email: str,
    subject: str,
    html: str,
    *,
    outbox_key: str | None = None,
    on_success: dict | None = None,
    attachments: list | None = None,
    queue_on_failure: bool = False,
    bypass_quiet_hours: bool = False,
    hold_guard: dict | None = None,
    from_outbox: bool = False,
) -> bool:
    """Fire-and-forget send. Logs failures but never raises. Returns True on success.

    Sprint 110eg-4 — stores the last failure on `last_send_error` (module
    global) so admin-facing endpoints can surface the real Resend reason
    without forcing the operator to read backend logs.
    """
    global last_send_error, last_send_held_key
    last_send_error = None
    last_send_held_key = None
    if not RESEND_API_KEY:
        logger.warning("RESEND_API_KEY not set — skipping email to %s", to_email)
        if queue_on_failure and outbox_key:
            await _queue_email(to_email=to_email, subject=subject, html=html, outbox_key=outbox_key,
                               on_success=on_success, attachments=attachments, error="RESEND_API_KEY not set")
        last_send_error, last_send_held_key = "RESEND_API_KEY not set", None
        return False
    if not to_email:
        last_send_error = "Missing recipient address"
        return False
    # Quiet Hours: nothing is thrown away. An email that comes due inside the
    # window waits in the outbox and the email worker sends it once the window
    # ends. Only a person waiting on it right now (a sign-up or reset link, the
    # owner's own test sends) passes bypass_quiet_hours=True. `hold_guard` says
    # what must still be true when it finally goes (see _hold_guard_ok).
    if not bypass_quiet_hours and await _is_in_quiet_hours():
        logger.info("Email to %s held — quiet hours active. Subject: %s", to_email, subject)
        if from_outbox:
            last_send_error = "Quiet hours active"
            return False
        key = outbox_key or _held_key(await _quiet_window_id(), to_email, subject, html, attachments, hold_guard, on_success)
        held = await _queue_email(to_email=to_email, subject=subject, html=html, outbox_key=key,
                                  on_success=on_success, attachments=attachments, error="Quiet hours active",
                                  document_id=None if outbox_key else key, guard=hold_guard)
        # Set after the awaits: another request's _send may have run meanwhile.
        last_send_error = "Quiet hours active"
        last_send_held_key = key if held else None
        return False
    if not outbox_key and not from_outbox and _db is not None:
        # The same email is still waiting from the night: hurry that copy
        # along instead of sending a second one beside it.
        key = _held_key(await _quiet_window_id(), to_email, subject, html, attachments, hold_guard, on_success)
        try:
            row = await _db.email_outbox.find_one({"_id": key}, {"_id": 0, "status": 1})
            if row and row.get("status") == "pending":
                await _db.email_outbox.update_one({"_id": key, "status": "pending"},
                                                  {"$set": {"next_attempt_at": _utc_now_iso()}})
        except Exception:
            row = None
        if row and row.get("status") == "delivered_pending_stamp":
            last_send_error, last_send_held_key = None, None
            return True
        if row and row.get("status") == "pending":
            last_send_error = "Waiting in the outbox"
            last_send_held_key = key
            return False
    try:
        params = {"from": SENDER_EMAIL, "to": [to_email], "subject": subject, "html": html}
        if attachments:
            params["attachments"] = attachments
        # Replies land in the admin inbox instead of the unmonitored sender address
        if ADMIN_NOTIFICATION_EMAIL:
            params["reply_to"] = ADMIN_NOTIFICATION_EMAIL
        # Resend's Idempotency-Key header dedupes provider-side for 24h. We reuse
        # the durable outbox key (stable across retries of the same row) rather
        # than generating a per-attempt key, so a crash-after-send-before-stamp
        # retry can't double-send within that window. Local outbox retry state
        # remains the real long-term durability mechanism beyond 24h.
        options = {"idempotency_key": outbox_key} if outbox_key else None
        result = await asyncio.to_thread(resend.Emails.send, params, options)
        logger.info("Email sent to %s: %s", to_email, result.get("id") if isinstance(result, dict) else result)
        if on_success:
            try:
                await _apply_outbox_success(on_success)
            except Exception as stamp_exc:
                logger.error("Email delivered but delivery stamp failed for %s: %s", outbox_key, stamp_exc)
                if outbox_key:
                    try:
                        await _queue_delivery_stamp(outbox_key, on_success, str(stamp_exc))
                    except Exception as queue_exc:
                        logger.error("Could not preserve delivery stamp %s: %s", outbox_key, queue_exc)
        # Set after the awaits: another request's _send may have run meanwhile.
        last_send_error, last_send_held_key = None, None
        return True
    except Exception as e:
        logger.warning("Email send to %s failed: %s", to_email, e)
        if queue_on_failure and outbox_key:
            await _queue_email(to_email=to_email, subject=subject, html=html, outbox_key=outbox_key,
                               on_success=on_success, attachments=attachments, error=str(e))
        last_send_error, last_send_held_key = str(e), None
        return False


async def _render(
    *,
    slug: str,
    ctx: dict,
    rows: list,
    cta_url: str | None = None,
    body_html: str = "",
    show_install: bool = True,
    fallback_subject: str | None = None,
    fallback_title: str | None = None,
    fallback_intro: str | None = None,
    fallback_cta_text: str | None = None,
) -> tuple[str, str]:
    """Slug-aware render only — looks up admin overrides + branding, applies
    `{{var}}` substitution, renders branded HTML. Returns (subject, html) and
    never touches the network. Split out of `_dispatch` so a caller that
    needs to durably QUEUE an email (see `_queue_email`) can build the
    subject/html up front without also triggering a synchronous send.

    `fallback_*` args are used when both (a) no admin override exists and (b)
    the registry has no default for that field. In practice the registry
    always provides defaults — these fallbacks are belt-and-suspenders for
    legacy callers that pre-date the registry.
    """
    reg = _registry_get_template(slug) or {}
    override = await _get_template_override(slug)
    # A subject is a mail header, not markup — nothing escapes it, here or
    # later. A title IS destined for HTML, but _wrap is the one that puts it
    # there, so it escapes there; doing it twice is how "Garrett &amp; Lexi"
    # happens. intro_html is the operator's own markup with somebody else's
    # words dropped into it, which is exactly what into="html" is for.
    subject = _substitute(
        override.get("subject") or reg.get("default_subject") or fallback_subject or "",
        ctx, into="text",
    )
    title = _substitute(
        override.get("title") or reg.get("default_title") or fallback_title or "",
        ctx, into="text",
    )
    intro = _substitute(
        override.get("intro_html") or reg.get("default_intro_html") or fallback_intro or "",
        ctx, into="html",
    )
    # cta_text may legitimately be "" to hide the button; respect explicit empty strings
    if "cta_text" in override:
        cta_text_raw = override.get("cta_text") or ""
    elif "default_cta_text" in reg:
        cta_text_raw = reg.get("default_cta_text") or ""
    else:
        cta_text_raw = fallback_cta_text or ""
    cta_text = _substitute(cta_text_raw, ctx, into="text") if cta_text_raw else None
    signoff_html = _substitute(override.get("signoff_html") or "", ctx, into="html") if override.get("signoff_html") else ""
    settings = await _get_email_settings()
    html = _wrap(
        title=title,
        intro=intro,
        rows=rows,
        cta_text=cta_text,
        cta_url=cta_url,
        show_install=show_install,
        body_html=(body_html or "") + (signoff_html or ""),
        settings=settings,
    )
    return subject, html


async def _dispatch(
    *,
    slug: str,
    to_email: str,
    ctx: dict,
    rows: list,
    cta_url: str | None = None,
    body_html: str = "",
    show_install: bool = True,
    fallback_subject: str | None = None,
    fallback_title: str | None = None,
    fallback_intro: str | None = None,
    fallback_cta_text: str | None = None,
    outbox_key: str | None = None,
    on_success: dict | None = None,
    queue_on_failure: bool = False,
    bypass_quiet_hours: bool = False,
    hold_guard: dict | None = None,
) -> bool:
    """Render then send via Resend — unchanged behavior for every existing
    caller (see `_render` for the rendering half)."""
    if not to_email:
        return False
    subject, html = await _render(
        slug=slug, ctx=ctx, rows=rows, cta_url=cta_url, body_html=body_html,
        show_install=show_install, fallback_subject=fallback_subject,
        fallback_title=fallback_title, fallback_intro=fallback_intro,
        fallback_cta_text=fallback_cta_text,
    )
    return await _send(
        to_email, subject, html,
        outbox_key=outbox_key,
        on_success=on_success,
        queue_on_failure=queue_on_failure,
        bypass_quiet_hours=bypass_quiet_hours,
        hold_guard=hold_guard,
    )


async def notify_admin_new_booking(booking: dict, client: dict) -> None:
    """New booking arrived from the client portal — notify the operator."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    svc_label = _service_label(booking.get("service_type", ""))
    if booking.get("service_type") == "grooming" and booking.get("grooming_type"):
        gt = "Bath" if booking["grooming_type"] == "bath" else "Nail Trim"
        svc_label = f"{svc_label} · {gt}"
    rows = [
        ("Dog", booking.get("dog_name", "—")),
        ("Service", svc_label),
        ("Dates", _date_range(booking.get("date", ""), booking.get("end_date"))),
        ("Client", booking.get("client_name", "—")),
        ("Phone", client.get("phone", "—") or "—"),
        ("Email", client.get("email", "—") or "—"),
    ]
    if booking.get("notes"):
        rows.append(("Notes", booking["notes"]))
    if booking.get("kennel"):
        rows.append(("Kennel", booking["kennel"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_new_booking",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": booking.get("client_name", ""),
            "dog_name": booking.get("dog_name", ""),
            "service_label": svc_label,
            "date": booking.get("date", ""),
            "phone": client.get("phone", "") or "",
            "email": client.get("email", "") or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


# Same vocabulary as domains/public_site/routes.py's INQUIRY_INTERESTS — kept
# as its own small copy (not an import) so this module doesn't take on a
# dependency on domains.public_site, which itself imports email_service.
_MEET_GREET_INTEREST_LABELS = {
    "daycare": "Daycare", "boarding": "Boarding", "in_person_training": "In-person training",
    "online_school": "Online School", "grooming": "Grooming", "not_sure": "Not sure — help me choose",
}


async def notify_admin_meet_greet_request(booking: dict, client: dict) -> bool:
    """A Meet & Greet was requested from the public landing page — the
    operator must know IMMEDIATELY (when the request is CREATED, never on
    the requested appointment day).

    Durable by design (the production miss this fixes was a fire-and-forget
    admin email): routed through the email_outbox with a deterministic key,
    so quiet hours / provider failures leave a retryable row with the real
    failure reason instead of silently dropping the alert, and a successful
    send stamps notification_log so delivery is auditable. Returns True when
    the send succeeded right now; False means \"queued for retry / failed\" —
    either way the in-app Pending Action exists independently."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping Meet & Greet admin email")
        return False
    dog_name = booking.get("dog_name") or "—"
    client_name = booking.get("client_name") or client.get("name") or "—"
    when = f"{booking.get('date', '—')} at {booking.get('time', '—')}"
    rows = [
        ("Request", "Meet & Greet"),
        ("Client", client_name),
        ("Dog", dog_name),
        ("Phone", client.get("phone") or "—"),
        ("Email", client.get("email") or "—"),
        ("Requested for", when),
        ("Received", _utc_now_iso()),
    ]
    interests = booking.get("interested_services") or []
    if interests:
        rows.append(("Interested in", ", ".join(_MEET_GREET_INTEREST_LABELS.get(k, k) for k in interests)))
    if booking.get("notes"):
        rows.append(("Notes", booking["notes"]))
    key = f"admin_meet_greet_request:{booking.get('id')}"
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return await _dispatch(
        slug="admin_meet_greet_request",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={"client_name": client_name, "dog_name": dog_name,
             "date": booking.get("date", ""), "time": booking.get("time", "")},
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"New Meet & Greet Request — {dog_name} / {client_name}",
        fallback_title="🐾 New Meet & Greet request",
        fallback_intro=(
            f"{client_name} requested a Meet & Greet for {dog_name} on {when}. "
            "It's waiting for your review — approve or decline it from Bookings."
        ),
        fallback_cta_text="Review the request",
        outbox_key=key,
        on_success={"type": "notification_log", "key": key,
                    "meta": {"kind": "admin_meet_greet_request", "booking_id": booking.get("id")}},
        queue_on_failure=True,
    )


async def notify_admin_booking_approval(booking: dict, client: dict) -> bool:
    """A client submitted a booking that REQUIRES APPROVAL — same durable
    treatment as the Meet & Greet alert above (outbox retry on failure,
    notification_log stamp on success), because a pending booking that stays
    quiet is a request the business can miss."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping booking-approval admin email")
        return False
    svc_label = _service_label(booking.get("service_type", ""))
    if booking.get("service_type") == "grooming" and booking.get("grooming_type"):
        svc_label += " · " + ("Bath" if booking["grooming_type"] == "bath" else "Nail Trim")
    dog_name = booking.get("dog_name") or "—"
    client_name = booking.get("client_name") or client.get("name") or "—"
    rows = [
        ("Status", "PENDING APPROVAL"),
        ("Client", client_name),
        ("Dog", dog_name),
        ("Service", svc_label),
        ("Dates", _date_range(booking.get("date", ""), booking.get("end_date"))),
        ("Phone", client.get("phone") or "—"),
        ("Email", client.get("email") or "—"),
        ("Received", _utc_now_iso()),
    ]
    if booking.get("time"):
        rows.insert(5, ("Time", booking["time"]))
    if booking.get("notes"):
        rows.append(("Notes", booking["notes"]))
    key = f"admin_booking_approval:{booking.get('id')}"
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return await _dispatch(
        slug="admin_booking_approval",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={"client_name": client_name, "dog_name": dog_name, "service_label": svc_label,
             "date": booking.get("date", "")},
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"Booking Needs Approval — {dog_name} / {client_name}",
        fallback_title="⏳ Booking waiting on your approval",
        fallback_intro=(
            f"{client_name} requested {svc_label} for {dog_name} "
            f"({_date_range(booking.get('date', ''), booking.get('end_date'))}). "
            "It stays pending until you approve or decline it."
        ),
        fallback_cta_text="Review the booking",
        outbox_key=key,
        on_success={"type": "notification_log", "key": key,
                    "meta": {"kind": "admin_booking_approval", "booking_id": booking.get("id")}},
        queue_on_failure=True,
    )


async def queue_school_attention_email(event: dict, *, outbox_key: str) -> bool:
    """Durably queue the operator email for an attention-worthy Online School
    event (question, checkpoint, could-not-complete, Trainer Assist, …).

    Routes through the SAME email_outbox + idempotency mechanism every other
    automated email uses — a retried student action that produced the same
    ``outbox_key`` just re-affirms the one pending row, never a second email.
    Creating the in-app notification is the caller's job (school_events) and is
    independent of whether this email ever sends; this is a pure queue write
    (Mongo only, no network) so a crash after it still leaves the row for
    process_email_outbox to deliver."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning(
            "ADMIN_NOTIFICATION_EMAIL not set — skipping School attention email for %s",
            event.get("event_type"),
        )
        return False
    client_name = event.get("client_name") or "A student"
    dog = event.get("dog_name") or "—"
    course = event.get("program_name") or "—"
    lesson = event.get("lesson_name") or event.get("module_name") or "—"
    title = event.get("title") or "Online School — action needed"
    summary = event.get("summary") or ""
    rows = [
        ("Student", client_name),
        ("Dog", dog),
        ("Course", course),
        ("Lesson", lesson),
    ]
    if summary:
        rows.append(("Detail", summary))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    subject, html = await _render(
        slug="admin_school_attention",
        ctx={"client_name": client_name, "dog_name": dog, "title": title, "summary": summary},
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"\U0001F393 {title}",
        fallback_title=title,
        fallback_intro=summary or "A student needs your attention in the Online School.",
        fallback_cta_text="Open School HQ",
    )
    return await _queue_email(
        to_email=ADMIN_NOTIFICATION_EMAIL,
        subject=subject,
        html=html,
        outbox_key=outbox_key,
        on_success=None,
        attachments=None,
        error="school_attention",
    )


async def queue_admin_incident_alert(incident: dict) -> bool:
    """A serious incident (severe, a bite or an injury) logged by staff emails the owner
    at once. Other incidents are recorded and not emailed (audit #35). One email per incident."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping incident alert for %s", incident.get("id"))
        return False
    inc_id = incident.get("id") or ""
    dog = incident.get("dog_name") or "a dog"
    kind = str(incident.get("type") or "incident").replace("_", " ")
    subject = f"Incident logged · {dog} · {kind}"
    html = (f"<p>Staff logged a {str(incident.get('severity') or '').lower()} {kind} for {dog} "
            f"on {incident.get('date') or ''} at {incident.get('time') or ''}.</p>"
            f"<p>{(incident.get('description') or '').strip()}</p>"
            "<p>Please review it in the Incidents screen.</p>")
    return await _queue_email(
        to_email=ADMIN_NOTIFICATION_EMAIL, subject=subject, html=html,
        outbox_key=f"incident:owner:{inc_id}", on_success=None, attachments=None,
        error="queued_at_incident",
    )


def incident_needs_owner_email(incident: dict) -> bool:
    return str(incident.get("severity") or "").lower() == "severe" or str(incident.get("type") or "") in ("bite", "injury")


async def queue_admin_shop_order_needs_attention(order: dict) -> bool:
    """A paid Shop order has a line that could not be fulfilled. The owner's new-order
    email was sent at payment time, before fulfilment, so it always said "Needs attention:
    No". This second alert says so, once per order (audit #73)."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping needs-attention alert for order %s", order.get("id"))
        return False
    order_id = order.get("id") or ""
    order_number = order_id[:8].upper()
    failed = [l for l in (order.get("lines") or []) if l.get("fulfillment_status") == "failed"]
    names = ", ".join(str(l.get("name") or "item") for l in failed) or "an item"
    subject = f"Shop order needs attention · Order #{order_number}"
    html = (f"<p>Order #{order_number} is paid, but {names} could not be fulfilled automatically. "
            "Please check it in the Shop before handing it over.</p>")
    return await _queue_email(
        to_email=ADMIN_NOTIFICATION_EMAIL,
        subject=subject,
        html=html,
        outbox_key=f"shop:needs-attention:{order_id}",
        on_success=None,
        attachments=None,
        error="queued_at_fulfilment_failure",
    )


async def queue_admin_new_shop_order(order: dict, client: dict | None = None) -> bool:
    """A client Shop order just became PAID — durably QUEUE the operator
    alert into email_outbox with a deterministic key, before any network
    call. This is never a synchronous Resend send: rendering the template
    is pure computation, and _queue_email only ever touches Mongo. A crash
    right after this returns still leaves the row in email_outbox for
    process_email_outbox to pick up and eventually deliver — there is no
    window where queuing succeeds but the email is silently lost.

    Deduplication is the SAME mechanism every other automated email in this
    module already relies on: `_queue_email`'s upsert on `outbox_key` (see
    its docstring) — calling this again while the row is still
    pending/undelivered just re-affirms the same document, never creating a
    second one. Once delivered, `on_success` stamps notification_log with
    this order's key; callers should treat that as the ONLY signal that
    it's safe to skip queuing again (never a pre-send gate — see server.py's
    _queue_new_shop_order_notification)."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping new-shop-order admin notification for order %s", order.get("id"))
        return False
    order_id = order.get("id") or ""
    order_number = order_id[:8].upper()
    lines = order.get("lines") or []
    items_label = ", ".join(f"{l.get('quantity')}× {l.get('name')}" for l in lines) or "—"
    has_physical = any(l.get("kind") == "product" for l in lines)
    needs_attention = order.get("fulfillment_status") == "needs_attention"
    client_name = order.get("client_name") or (client or {}).get("name") or "—"
    rows = [
        ("Client", client_name),
        # The buyer's phone, so staff can ring a guest about a pickup (audit #74).
        ("Phone", (order.get("client_phone") or "").strip() or "—"),
        ("Order #", order_number),
        ("Total", f"${float(order.get('total') or 0):.2f}"),
        ("Items", items_label),
        ("Pickup required", "Yes" if has_physical else "No"),
        ("Needs attention", "Yes" if needs_attention else "No"),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    subject, html = await _render(
        slug="admin_new_shop_order",
        ctx={
            "client_name": client_name,
            "order_number": order_number,
            "total": f"{float(order.get('total') or 0):.2f}",
            "items": items_label,
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"New Sit Happens Shop Order — Order #{order_number}",
        fallback_title="🛍️ New Shop order",
        fallback_intro=f"{client_name} just paid for a Shop order.",
    )
    outbox_key = f"shop:new-order:{order_id}"
    return await _queue_email(
        to_email=ADMIN_NOTIFICATION_EMAIL,
        subject=subject,
        html=html,
        outbox_key=outbox_key,
        on_success={"type": "notification_log", "key": f"shop_order_new:{order_id}"},
        attachments=None,
        error="queued_at_payment_time",
        # Deterministic Mongo _id — every collection's _id index is always
        # uniquely enforced, so two truly concurrent queue attempts for the
        # SAME order can never both create a row, with no new index needed
        # on this shared legacy collection.
        document_id=outbox_key,
    )


async def queue_receipt_email(payload: dict, to_email: str, attempt_key: str) -> bool:
    """Generic receipt email — works for any of the canonical receipt
    payload shapes (invoice/pos_sale/tab_payment) built in server.py, since
    they all share the same client_name/line_items/payment_amount/
    payment_method/business_* fields. Durably QUEUED (never a synchronous
    send) via the same _queue_email upsert-on-key mechanism every other
    automated email uses — a resend of the SAME attempt_key just re-affirms
    the same row rather than creating a second send, and a failed delivery
    never touches any financial record; it's purely an email side effect."""
    if not to_email:
        return False
    business_name = payload.get("business_name") or "Sit Happens Dog Training"
    is_test = bool(payload.get("test_receipt"))
    rows_html = "".join(
        f'<tr><td style="padding:8px 12px;color:#0f172a;font-size:14px;font-weight:700;border-bottom:1px solid #e2e8f0;">'
        f'{_h(li.get("description") or "Item")}{" × " + _h(li.get("qty")) if li.get("qty") and li.get("qty") != 1 else ""}</td>'
        f'<td style="padding:8px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;border-bottom:1px solid #e2e8f0;">${float(li.get("amount") or 0):.2f}</td></tr>'
        for li in (payload.get("line_items") or [])
    )
    total = payload.get("invoice_total") or payload.get("total") or payload.get("payment_amount") or 0
    test_banner = (
        '<tr><td colspan="2" style="padding:10px 12px;background:#fef3c7;color:#92400e;font-size:12px;'
        'font-weight:900;text-transform:uppercase;letter-spacing:0.1em;text-align:center;">'
        'TEST RECEIPT — NOT A TRANSACTION</td></tr>'
        if is_test else ""
    )
    thank_you = payload.get("thank_you_message") or ""
    policy_footer = payload.get("policy_footer_message") or ""
    address_line = " · ".join(x for x in [payload.get("business_address"), payload.get("business_phone"), payload.get("business_email")] if x)
    body_html = f"""<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
        <tr><td style="background:{BRAND_DARK};padding:24px 32px;">
          <p style="margin:0;color:{BRAND_GREEN};font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.25em;">{_h(business_name)} · Receipt</p>
          <h1 style="margin:6px 0 0 0;color:#fff;font-size:20px;font-weight:900;">Receipt #{_h(payload.get("receipt_number") or "")}</h1>
        </td></tr>
        {test_banner}
        <tr><td style="padding:24px 32px;">
          <table cellpadding="0" cellspacing="0" style="width:100%;">{rows_html}</table>
          <table cellpadding="0" cellspacing="0" style="width:100%;margin-top:14px;border-top:2px solid #0f172a;">
            <tr><td style="padding:12px 12px 4px 12px;color:#0f172a;font-size:18px;font-weight:900;">Total</td>
                <td style="padding:12px 12px 4px 12px;color:{BRAND_GREEN};font-size:22px;font-weight:900;text-align:right;">${float(total or 0):.2f}</td></tr>
          </table>
          {f'<p style="margin:18px 0 0 0;color:#64748b;font-size:13px;">{_h(thank_you)}</p>' if thank_you else ""}
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;">
          <p style="margin:0;color:#94a3b8;font-size:12px;line-height:1.5;">{_h(business_name)}{f" · {_h(address_line)}" if address_line else ""}</p>
          {f'<p style="margin:8px 0 0 0;color:#94a3b8;font-size:11px;">{_h(policy_footer)}</p>' if policy_footer else ""}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>"""
    subject = f"{'TEST — ' if is_test else ''}Your {business_name} Receipt #{payload.get('receipt_number') or ''}"
    return await _queue_email(
        to_email=to_email, subject=subject, html=body_html, outbox_key=attempt_key,
        on_success=None, attachments=None, error="receipt_resend", document_id=attempt_key,
    )


async def notify_admin_bulk_booking(
    bookings: list,
    client: dict,
    *,
    service_type: str = "",
    skipped: list | None = None,
    kind: str = "multi-dates",
) -> None:
    """A client just created multiple bookings in one shot (recurring schedule
    or pick-specific-days). Send ONE summary email instead of N spammy alerts.
    `kind` is a short label like 'recurring' or 'multi-dates' that shows in the
    subject so the operator knows at a glance what flow triggered it.
    """
    if not ADMIN_NOTIFICATION_EMAIL or not bookings:
        return
    svc_label = _service_label(service_type or bookings[0].get("service_type", "")) if bookings else "—"
    dog_name = bookings[0].get("dog_name", "—") if bookings else "—"
    # Up to 10 dates inline; rest summarized.
    dates = [b.get("date") for b in bookings if b.get("date")]
    dates_preview = ", ".join(dates[:10])
    if len(dates) > 10:
        dates_preview += f" … (+{len(dates) - 10} more)"
    rows = [
        ("Client", client.get("name") or bookings[0].get("client_name", "—")),
        ("Dog", dog_name),
        ("Service", svc_label),
        ("Created", str(len(bookings))),
        ("Dates", dates_preview or "—"),
        ("Phone", client.get("phone") or "—"),
        ("Email", client.get("email") or "—"),
    ]
    if skipped:
        skipped_lines = [f"{s.get('date','?')} — {s.get('reason','?')}" for s in skipped[:6]]
        if len(skipped) > 6:
            skipped_lines.append(f"… (+{len(skipped) - 6} more)")
        # The only row in the whole system that is deliberately markup. Its
        # own lines carry a skip REASON, which is text somebody wrote, so
        # they are escaped before the <br/>s go between them.
        rows.append(("Skipped", TrustedHtml(
            "<br/>".join(_h(line) for line in skipped_lines))))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    kind_label = "recurring schedule" if kind == "recurring" else "multi-date booking"
    await _dispatch(
        slug="admin_bulk_booking",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client.get("name") or bookings[0].get("client_name", ""),
            "dog_name": dog_name,
            "service_label": svc_label,
            "count": len(bookings),
            "kind": kind_label,
            "dates_preview": dates_preview or "—",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_admin_new_client(user: dict, client: dict) -> None:
    """A new client just self-registered — let the operator know."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    rows = [
        ("Name", client.get("name") or user.get("name", "—")),
        ("Email", user.get("email", "—")),
        ("Phone", client.get("phone") or "—"),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_new_client",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client.get("name") or user.get("name", ""),
            "email": user.get("email", ""),
            "phone": client.get("phone", "") or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_graduation_ready(*, dog: dict, client: dict, enrollment: dict, mastered_pct=None, trainer_email: str = "", trainer_name: str = "") -> None:
    """A dog just satisfied its program's completion rule (owner rule
    2026-08-31: nothing completes automatically — this email tells the owner
    and the assigned trainer that an explicit graduation decision is waiting).
    Sent to ADMIN_NOTIFICATION_EMAIL and, when set, the assigned trainer."""
    program_name = ((enrollment or {}).get("program_snapshot") or {}).get("name") or "the program"
    ctx = {
        "client_name": (client or {}).get("name") or "—",
        "dog_name": (dog or {}).get("name") or "—",
        "program_name": program_name,
        "mastered_pct": f"{mastered_pct:g}" if isinstance(mastered_pct, (int, float)) else "100",
        "trainer_name": trainer_name or "—",
    }
    rows = [
        ("Dog", ctx["dog_name"]),
        ("Client", ctx["client_name"]),
        ("Program", program_name),
        ("Mastery", f"{ctx['mastered_pct']}%"),
        ("Next step", "Graduate from the Training Pipeline (or session workspace) when YOU decide the dog is done"),
    ]
    recipients = [e for e in {ADMIN_NOTIFICATION_EMAIL, (trainer_email or "").strip()} if e]
    for to_email in recipients:
        await _dispatch(slug="admin_graduation_ready", to_email=to_email, ctx=ctx, rows=rows)


async def notify_admin_vaccine_upload_pending(client: dict, dog: dict, vaccine: str, expires_on: str) -> None:
    """Client uploaded a vaccine certificate that needs admin review/approval."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    vaccine_label = {"rabies": "Rabies", "bordetella": "Bordetella", "dhpp": "DHPP"}.get((vaccine or "").lower(), (vaccine or "Vaccine").title())
    dog_name = dog.get("name", "—") if dog else "—"
    client_name = client.get("name") or dog.get("client_name") or "—"
    rows = [
        ("Client", client_name),
        ("Dog", dog_name),
        ("Vaccine", vaccine_label),
        ("Expiry submitted", expires_on or "—"),
        ("Status", "Waiting for admin approval"),
    ]
    if client.get("phone"):
        rows.append(("Phone", client["phone"]))
    if client.get("email"):
        rows.append(("Email", client["email"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_vaccine_upload_pending",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client_name,
            "dog_name": dog_name,
            "vaccine": vaccine_label,
            "expires_on": expires_on or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"Vaccine approval needed · {dog_name} · {vaccine_label}",
        fallback_title="💉 Vaccine approval waiting",
        fallback_intro=(
            f"{client_name} uploaded {vaccine_label} records for {dog_name}. "
            "Review and approve the upload before this vaccine unlocks booking."
        ),
        fallback_cta_text="Open admin dashboard",
    )


async def notify_admin_first_booking(booking: dict, client: dict) -> None:
    """🎉 The client just made their first-ever booking — celebrate it with the operator."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    svc_label = _service_label(booking.get("service_type", ""))
    if booking.get("service_type") == "grooming" and booking.get("grooming_type"):
        gt = "Bath" if booking["grooming_type"] == "bath" else "Nail Trim"
        svc_label = f"{svc_label} · {gt}"
    rows = [
        ("Client", client.get("name") or booking.get("client_name", "—")),
        ("Dog", booking.get("dog_name", "—")),
        ("Service", svc_label),
        ("Dates", _date_range(booking.get("date", ""), booking.get("end_date"))),
    ]
    if client.get("phone"):
        rows.append(("Phone", client["phone"]))
    if client.get("email"):
        rows.append(("Email", client["email"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    name = client.get("name") or booking.get("client_name", "A new client")
    await _dispatch(
        slug="admin_first_booking",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": name,
            "dog_name": booking.get("dog_name", ""),
            "service_label": svc_label,
            "date": booking.get("date", ""),
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_admin_quote_request(client: dict, item: dict, message: str) -> None:
    """A logged-in client requested pricing/availability for a service or program."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    name = client.get("name") or "—"
    kind = "Program" if item.get("kind") == "program" else "Service"
    item_label = item.get("name") or "—"
    rows = [
        ("Client", name),
        (kind, item_label),
    ]
    if item.get("price") is not None:
        rows.append(("Listed price", f"${float(item['price']):.2f}"))
    if client.get("phone"):
        rows.append(("Phone", client["phone"]))
    if client.get("email"):
        rows.append(("Email", client["email"]))
    if message:
        rows.append(("Message", message))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_quote_request",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": name,
            "item_name": item_label,
            "message": message or "",
            "phone": client.get("phone", "") or "",
            "email": client.get("email", "") or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_admin_help_request(client: dict, help_request: dict) -> None:
    """A client submitted feedback/a problem report/a suggestion from the
    portal's Need Help button. This is intentionally not a full ticket
    system (no replies), but the admin should still be alerted it exists
    rather than relying on noticing an unread-count badge."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    name = client.get("name") or "—"
    type_label = {
        "feedback": "Feedback", "problem": "Problem", "feature": "Feature idea",
        "booking": "Booking question", "other": "Other",
        "training": "Dog training question",   # "I need help" (domains/video_sessions/questions.py)
    }.get(help_request.get("type"), "Other")
    rows = [
        ("Client", name),
        ("Type", type_label),
        ("Subject", help_request.get("subject") or "—"),
        ("Message", help_request.get("message") or "—"),
    ]
    if client.get("phone"):
        rows.append(("Phone", client["phone"]))
    if client.get("email"):
        rows.append(("Email", client["email"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_help_request",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": name,
            "type_label": type_label,
            "subject": help_request.get("subject") or "",
            "message": help_request.get("message") or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"Need Help: {type_label} from {name}",
        fallback_title="New Need Help submission",
        fallback_intro=f"{name} submitted a {type_label.lower()} note from the client portal.",
    )


async def notify_client_quote_received(client: dict, item: dict, message: str) -> None:
    """Auto-responder: thank the client for their quote request so they know
    we got it and don't feel ghosted while we draft a real reply."""
    to_email = (client or {}).get("email") or ""
    if not to_email:
        return
    name = (client or {}).get("name") or "there"
    first_name = name.split()[0] if name else "there"
    kind = "training program" if item.get("kind") == "program" else "service"
    item_label = item.get("name") or "that"
    rows = [
        ("Interested in", item_label),
    ]
    if item.get("price"):
        rows.append(("Listed price", f"${float(item['price']):.2f}"))
    if message:
        rows.append(("Your message", message))
    intro = (
        f"Hey {_h(first_name)}! 🐾 Thanks for asking about <strong>{_h(item_label)}</strong> — "
        f"we got your request and someone will be in touch within <strong>24 hours</strong> "
        f"with availability and any other details you need."
        f"<br/><br/>"
        f"In the meantime, feel free to browse the rest of our {kind}s in the portal — "
        f"or reply to this email directly with any other questions."
    )
    await _dispatch(
        slug="client_quote_received",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": name,
            "item_name": item_label,
            "message": message or "",
        },
        rows=rows,
        cta_url=APP_PUBLIC_URL or None,
        show_install=False,
        # Legacy fallback: pre-registry callers used a long literal intro.
        # Registry default is shorter but functional.
        fallback_intro=intro,
        fallback_title="We got it — talk soon!",
        fallback_subject=f"We got your request about {item_label} — Sit Happens",
        fallback_cta_text="Open Client Portal" if APP_PUBLIC_URL else "",
    )



async def notify_client_referral_payout(referrer: dict, referred: dict, new_balance: int) -> bool:
    """Send a celebration email to the REFERRER when their referred friend
    completes their first appointment. Awards one free daycare day and
    surfaces the new balance.
    """
    to_email = (referrer or {}).get("email") or ""
    if not to_email:
        return False
    rname = (referrer or {}).get("name") or "there"
    first_name = rname.split()[0] if rname else "there"
    code = (referrer or {}).get("referral_code") or ""
    referred_name = (referred or {}).get("name") or "your friend"
    settings = await _get_email_settings()
    brand_name = (settings or {}).get("brand_name") or "Sit Happens"
    rows = [
        ("Bonus awarded", "1 free daycare day"),
        ("New daycare balance", str(new_balance)),
        ("Referred", referred_name),
        ("Your code", code),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return bool(await _dispatch(
        slug="client_referral_payout",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": rname,
            "referred_name": referred_name,
            "referral_code": code,
            "new_balance": str(new_balance),
            "brand_name": brand_name,
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    ))


async def notify_client_referral_welcome(referee: dict, referrer: dict, dog_name: str) -> bool:
    """Send a welcome email to the REFEREE (newly converted client) thanking
    them for joining via a referral and telling them their referrer just got
    rewarded. Includes their own referral code so the chain keeps going.
    """
    to_email = (referee or {}).get("email") or ""
    if not to_email:
        return False
    name = (referee or {}).get("name") or "there"
    first_name = name.split()[0] if name else "there"
    referrer_name = (referrer or {}).get("name") or "a friend"
    code = (referee or {}).get("referral_code") or ""
    settings = await _get_email_settings()
    brand_name = (settings or {}).get("brand_name") or "Sit Happens"
    rows = [
        ("Referred by", referrer_name),
        ("Your referral code", code or "—"),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return bool(await _dispatch(
        slug="client_referral_welcome",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": name,
            "dog_name": dog_name or "",
            "referrer_name": referrer_name,
            "referral_code": code,
            "brand_name": brand_name,
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    ))


async def notify_admin_trivia_milestone(client: dict, milestone: dict, earned_on: str) -> bool:
    """Sprint 110cv — Notify the operator that a client just earned a
    trivia-streak milestone so the perk can be handed over at next pickup.
    """
    if not ADMIN_NOTIFICATION_EMAIL:
        return False
    client_name = (client or {}).get("name") or "—"
    days = int((milestone or {}).get("days") or 0)
    label = (milestone or {}).get("label") or f"{days}-day streak"
    perk_type = (milestone or {}).get("perk_type") or ""
    rows = [
        ("Client", client_name),
        ("Streak", f"{days} days"),
        ("Perk", label),
        ("Earned on", earned_on or ""),
    ]
    cta_url = f"{APP_PUBLIC_URL}/clients" if APP_PUBLIC_URL else None
    return bool(await _dispatch(
        slug="admin_trivia_milestone",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client_name,
            "days": str(days),
            "reward_label": label,
            "perk_type": perk_type,
            "earned_on": earned_on or "",
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    ))


async def notify_admin_training_log(dog: dict, log: dict, client: dict) -> None:
    """A client logged a training note on their dog — notify the operator."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    rows = [
        ("Dog", dog.get("name", "—")),
        ("Client", client.get("name", "—")),
        ("Date", log.get("date", "—")),
    ]
    if log.get("tags"):
        rows.append(("Tags", ", ".join(log["tags"])))
    if log.get("note"):
        rows.append(("Note", log["note"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_training_log",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client.get("name", ""),
            "dog_name": dog.get("name", ""),
            "date": log.get("date", ""),
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_admin_homework_section_log(hw: dict, entry: dict, client: dict, dog: dict) -> None:
    """A client logged a homework session — notify the operator."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    section_name = "—"
    snap = hw.get("template_snapshot") or {}
    for s in snap.get("sections", []):
        if s.get("id") == entry.get("section_id"):
            section_name = s.get("name") or s.get("label") or section_name
            break
    rows = [
        ("Dog", dog.get("name", "—") if dog else "—"),
        ("Client", client.get("name", "—")),
        ("Homework", hw.get("title", "—")),
        ("Section", section_name),
        ("Date", entry.get("date", "—")),
    ]
    if entry.get("note"):
        rows.append(("Note", entry["note"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_homework_section_log",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client.get("name", ""),
            "dog_name": (dog or {}).get("name", "") if dog else "",
            "homework_title": hw.get("title", ""),
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_admin_homework_completed(hw: dict, client: dict, dog: dict) -> None:
    """A client marked a homework assignment as complete — notify the operator."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return
    rows = [
        ("Dog", dog.get("name", "—") if dog else "—"),
        ("Client", client.get("name", "—")),
        ("Homework", hw.get("title", "—")),
        ("Completed", hw.get("completed_at", "—")),
    ]
    if hw.get("completion_note"):
        rows.append(("Note", hw["completion_note"]))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="admin_homework_completed",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "client_name": client.get("name", ""),
            "dog_name": (dog or {}).get("name", "") if dog else "",
            "homework_title": hw.get("title", ""),
        },
        rows=rows,
        cta_url=cta_url,
        show_install=False,
    )


async def notify_trainer_monday_digest(data: dict, *, delivery_key: str | None = None, delivery_meta: dict | None = None, send_key: str | None = None) -> bool:
    # `send_key` is the provider's idempotency key for this send only; a manual re-send passes its own (review of 788d179).
    # `delivery_key` is still the week's key, the one stamped as sent.
    """Monday-morning digest to the operator (admin email)."""
    if not ADMIN_NOTIFICATION_EMAIL:
        return False
    week_start = data.get("week_start", "")
    week_end = data.get("week_end", "")

    def section(title: str, icon: str, rows_html: str, empty: str = "") -> str:
        if not rows_html and not empty:
            return ""
        return f"""
        <div style='margin:18px 0;'>
          <h3 style='margin:0 0 8px 0;color:{BRAND_DARK};font-size:15px;font-weight:900;text-transform:uppercase;letter-spacing:.06em;'>
            {icon} {_h(title)}
          </h3>
          {rows_html or f"<p style='margin:0;color:#94a3b8;font-style:italic;font-size:14px;'>{_h(empty)}</p>"}
        </div>
        """

    leaders_rows = "".join(
        f"<div style='padding:6px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"<strong style='color:{BRAND_GREEN};'>🔥 {_h(it['streak'])}-day</strong> · <strong>{_h(it['dog'])}</strong> ({_h(it['client'])}) — {_h(it['title'])}</div>"
        for it in data.get("streak_leaders", [])
    )

    lost_rows = "".join(
        f"<div style='padding:6px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"<strong>{_h(it['dog'])}</strong> ({_h(it['client'])}) lost a <strong>{_h(it['streak_was'])}-day</strong> streak on {_h(it['title'])}</div>"
        for it in data.get("lost_streak", [])
    )

    pending_rows = "".join(
        f"<div style='padding:6px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"<strong>Day {_h(it['day'])}</strong> · {_h(it['dog'])} ({_h(it['client'])}) · {_h(it['title'])} "
        f"<span style='color:#94a3b8;font-size:12px;'>· submitted {_h((it.get('submitted_at') or '')[:10])}</span></div>"
        for it in data.get("pending_reviews", [])
    )

    qs_rows = "".join(
        f"<div style='padding:8px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"<strong>{_h(it['dog'])}</strong> ({_h(it['client'])}) · Day {_h(it['day'])}<br/>"
        f"<em style='color:#475569;'>\"{_h(it.get('text','')[:240])}\"</em></div>"
        for it in data.get("unanswered_qs", [])
    )

    done_rows = "".join(
        f"<div style='padding:6px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"🎓 <strong>{_h(it['dog'])}</strong> ({_h(it['client'])}) finished <strong>{_h(it['title'])}</strong> on {_h(it['completed_at'])} "
        f"<span style='color:#dc2626;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.06em;'>· upload cert</span></div>"
        for it in data.get("just_completed", [])
    )

    vax_rows = "".join(
        f"<div style='padding:6px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:{BRAND_DARK};'>"
        f"<strong>{_h(it['dog'])}</strong> ({_h(it['client'])}) · {_h(it['vaccine'])} expires {_h(it['expires'])}</div>"
        for it in data.get("expiring_vax", [])
    )

    bookings_block = ""
    if data.get("week_bookings"):
        bookings_block = f"""
        <div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:18px 0;'>
          <p style='margin:0 0 4px 0;color:#64748b;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.08em;'>This week</p>
          <p style='margin:0;color:{BRAND_DARK};font-size:18px;font-weight:900;'>
            {data['week_bookings']} bookings · ${data.get('week_revenue_forecast', 0):,.2f} forecast
          </p>
        </div>
        """

    body_html = (
        bookings_block
        + section("Streak leaders 🔥", "🔥", leaders_rows, "No active streaks ≥ 3 days.")
        + section("Lost-the-streak nudges 📉", "📉", lost_rows, "Nobody needs a nudge — nice.")
        + section(f"Review queue ({len(data.get('pending_reviews', []))})", "⏳", pending_rows, "Inbox zero.")
        + section(f"Unanswered questions ({len(data.get('unanswered_qs', []))})", "❓", qs_rows, "All caught up.")
        + section(f"Just completed — upload certs ({len(data.get('just_completed', []))})", "🎓", done_rows, "No new completions this week.")
        + section(f"Vaccines expiring this week ({len(data.get('expiring_vax', []))})", "🩺", vax_rows, "")
    )

    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return bool(await _dispatch(
        slug="trainer_monday_digest",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={
            "week_label": f"{week_start} → {week_end}",
            "sessions_count": data.get("week_bookings", 0),
            "completions_count": len(data.get("just_completed", [])),
        },
        rows=[],
        cta_url=cta_url,
        show_install=False,
        body_html=body_html,
        fallback_title=f"🐾 Your Monday brief · {week_start} → {week_end}",
        fallback_intro="Here's your week ahead. Knock these out before the coffee gets cold.",
        fallback_subject=f"Monday brief · {week_start}",
        fallback_cta_text="Open Dashboard" if cta_url else "",
        outbox_key=send_key or delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))


async def notify_client_certificate_issued(hw: dict, client: dict) -> bool:
    """Tell the client their completion certificate is ready to download."""
    to_email = client.get("email", "")
    if not to_email:
        return False
    first_name = (client.get('name') or 'there').split(' ')[0]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    rows = [
        ("Dog", hw.get("dog_name", "—")),
        ("Plan", hw.get("title", "—")),
        ("Completed", hw.get("completed_at", "")[:10] if hw.get("completed_at") else "—"),
    ]
    return bool(await _dispatch(
        slug="client_certificate_issued",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": hw.get("dog_name", ""),
            "homework_title": hw.get("title", ""),
        },
        rows=rows,
        cta_url=cta_url,
        hold_guard={"kind": "certificate", "homework_id": hw.get("id")} if hw.get("id") else None,
    ))


async def notify_client_homework_reminder(client: dict, plans: list, *, delivery_key: str | None = None, delivery_meta: dict | None = None) -> bool:
    """Email the client a 'time to practice' nudge for their open daily-tracker
    plans. `plans` is a list of {hw_title, dog_name, today_focus, day_number, total_days}."""
    to_email = client.get("email", "")
    if not to_email or not plans:
        return False
    first_name = (client.get('name') or 'there').split(' ')[0]
    body_rows = "".join(
        f"""
        <div style='border:1px solid #e2e8f0;border-radius:10px;padding:14px;margin:10px 0;background:#fff;'>
          <p style='margin:0 0 4px 0;color:#64748b;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.08em;'>
            {_h(p.get('dog_name',''))} · {("Session " + str(p.get('day_number', 0))) if not p.get('total_days') else ("Day " + str(p.get('day_number', 0)) + " of " + str(p.get('total_days', 0)))}
          </p>
          <h3 style='margin:0 0 6px 0;color:{BRAND_DARK};font-size:17px;font-weight:900;'>{_h(p.get('hw_title',''))}</h3>
          <p style='margin:0;color:#0f172a;font-size:14px;'>Today's focus: <strong>{_h(p.get('today_focus',''))}</strong></p>
        </div>
        """
        for p in plans
    )
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    intro = (
        f"Hi {first_name} — it's training time. Here's what's on the schedule today. "
        f"Even 5 minutes counts. 🐾"
    )
    return bool(await _dispatch(
        slug="client_homework_reminder",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": plans[0].get("dog_name", "") if plans else "",
        },
        rows=[],
        cta_url=cta_url,
        body_html=body_rows,
        fallback_title="⏰ Time to practice",
        fallback_intro=intro,
        fallback_subject=f"Practice nudge · {plans[0].get('dog_name','')} 🐾",
        fallback_cta_text="Open Portal" if cta_url else "",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))


async def notify_client_weekly_homework_digest(client: dict, items: list, week_start: str, week_end: str, *, delivery_key: str | None = None, delivery_meta: dict | None = None) -> bool:
    """Sunday-night digest of the client's daily-tracker progress for the week.

    `items` is a list of dicts shaped:
        {hw_title, dog_name, total_days, approved_total, approved_this_week,
         streak, photos: [data_url, …], notes: [{day, focus, note}], next_focus}
    Returns True if an email was actually sent."""
    to_email = client.get("email", "")
    if not to_email or not items:
        return False
    first_name = (client.get('name') or 'there').split(' ')[0]
    rows = []
    for it in items:
        streak_chip = f"<span style='display:inline-block;background:{BRAND_GREEN}15;color:{BRAND_GREEN};font-weight:900;font-size:12px;letter-spacing:.08em;text-transform:uppercase;padding:2px 8px;border-radius:4px;'>🔥 {_h(it['streak'])}-day streak</span>" if it.get("streak", 0) > 0 else ""
        progress = (f"{it.get('approved_total', 0)} session{'s' if it.get('approved_total', 0) != 1 else ''} logged"
                    if not it.get("total_days") else f"{it.get('approved_total', 0)} of {it.get('total_days', 0)} approved")
        this_week = f"{it.get('approved_this_week', 0)} this week"
        notes_html = ""
        for n in (it.get("notes") or [])[:3]:
            notes_html += f"""
              <div style='background:#f8fafc;border-left:3px solid {BRAND_BLUE};padding:8px 12px;margin:6px 0;border-radius:4px;'>
                <p style='margin:0 0 4px 0;color:#64748b;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.06em;'>Day {_h(n['day'])} · {_h(n.get('focus',''))}</p>
                <p style='margin:0;color:#0f172a;font-size:14px;font-style:italic;'>"{_h(n['note'])}"</p>
              </div>
            """
        photos_html = ""
        for p in (it.get("photos") or [])[:3]:
            photos_html += f"<img src='{_safe_url(p)}' alt='' width='110' height='110' style='display:inline-block;width:110px;height:110px;object-fit:cover;border-radius:6px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.08);margin-right:6px;' />"
        next_html = ""
        if it.get("next_focus"):
            next_html = f"""
              <p style='margin:12px 0 0 0;color:{BRAND_DARK};font-size:14px;'>
                <span style='color:#64748b;font-weight:900;text-transform:uppercase;letter-spacing:.06em;font-size:11px;'>Up next:</span>
                <strong>{_h(it['next_focus'])}</strong>
              </p>
            """
        rows.append(f"""
          <div style='border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin:14px 0;background:#fff;'>
            <p style='margin:0 0 4px 0;color:#64748b;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.08em;'>{_h(it.get('dog_name',''))}</p>
            <h3 style='margin:0 0 8px 0;color:{BRAND_DARK};font-size:18px;font-weight:900;'>{_h(it.get('hw_title',''))}</h3>
            <p style='margin:0 0 10px 0;color:#475569;font-size:14px;'>
              {streak_chip} <span style='color:#64748b;'>{_h(progress)} · {_h(this_week)}</span>
            </p>
            {photos_html and f"<div style='margin:10px 0;'>{photos_html}</div>" or ""}
            {notes_html and f"<div style='margin-top:8px;'>{notes_html}</div>" or ""}
            {next_html}
          </div>
        """)
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    intro = (
        f"Hi {first_name}, here's your weekly training round-up for "
        f"<strong>{week_start} → {week_end}</strong>. Keep stacking days — your dog notices."
    )
    subject = f"Weekly training recap · {len(items)} plan{'s' if len(items)!=1 else ''} 🐾"
    return bool(await _dispatch(
        slug="client_weekly_homework_digest",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "week_label": f"{week_start} → {week_end}",
        },
        rows=[],
        cta_url=cta_url,
        body_html="".join(rows),
        fallback_title=f"🐾 Weekly Training Recap · {len(items)} plan{'s' if len(items)!=1 else ''} in flight",
        fallback_intro=intro,
        fallback_subject=subject,
        fallback_cta_text="Open Portal" if cta_url else "",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))


async def notify_client_day_reviewed(hw: dict, day_number: int, action: str, review_note: str, client: dict) -> None:
    """Tell the client whether their Day-N submission was approved or needs a redo."""
    to_email = client.get("email", "")
    if not to_email:
        return
    first_name = (client.get('name') or 'there').split(' ')[0]
    if action == "approved":
        emoji = "✅"
        verb = "approved your Day {n} check-in"
        body_intro = (
            f"Great work, {_h(first_name)}! Your trainer just <strong>approved Day {_h(day_number)}</strong> "
            f"for <strong>{_h(hw.get('dog_name', 'your pup'))}</strong>. Day {day_number + 1} is now unlocked."
        )
    else:
        emoji = "↩️"
        verb = "asked you to redo Day {n}"
        body_intro = (
            f"Hi {_h(first_name)}, your trainer sent <strong>Day {_h(day_number)}</strong> back for a redo. "
            f"Check the note below and re-submit when you're ready."
        )
    rows = [
        ("Dog", hw.get("dog_name", "—")),
        ("Plan", hw.get("title", "—")),
        ("Day", f"Day {day_number} of {hw.get('total_days') or '?'}"),
    ]
    if review_note:
        note = review_note if len(review_note) <= 400 else review_note[:400] + "…"
        rows.append(("Note from your trainer", note))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    action_emoji = emoji
    action_label = "approved" if action == "approved" else "needs a redo"
    subject = (
        f"Day {day_number} approved · {hw.get('dog_name','')}"
        if action == "approved"
        else f"Day {day_number} needs a redo · {hw.get('dog_name','')}"
    )
    await _dispatch(
        slug="client_day_reviewed",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": hw.get("dog_name", ""),
            "homework_title": hw.get("title", ""),
            "day_number": day_number,
            "action_label": action_label,
            "action_emoji": action_emoji,
            "review_note": review_note or "",
        },
        rows=rows,
        cta_url=cta_url,
        fallback_title=f"{emoji} {verb.format(n=day_number)} · {hw.get('dog_name','')}",
        fallback_intro=body_intro,
        fallback_subject=subject,
        fallback_cta_text="Open Portal" if cta_url else "",
        # A redo followed by an approval overnight sends only the approval.
        hold_guard={"kind": "homework_day", "homework_id": hw.get("id"), "day_number": day_number, "status": action,
                    "reviewed_at": _day_log(hw, day_number).get("reviewed_at")} if hw.get("id") else None,
    )


async def notify_client_checkpoint_graded(sub: dict, outcome: str, feedback: str, client: dict) -> None:
    """Online School Phase 2 — a trainer just graded a client's checkpoint
    submission. Caller (server.py's grading state machine) is responsible
    for ensuring this is dispatched at most once per graded submission —
    see the notification-claim CAS in the grading endpoint."""
    to_email = client.get("email", "")
    if not to_email:
        return
    first_name = (client.get("name") or "there").split(" ")[0]
    dog_name = sub.get("dog_name") or "your pup"
    lesson_name = sub.get("lesson_name") or "your checkpoint"
    if outcome == "advance":
        emoji = "🎉"
        headline = f"{lesson_name} — you're moving on!"
        body_intro = f"Great work, {first_name}! Your trainer reviewed {dog_name}'s checkpoint video and you're ready for the next lesson."
    elif outcome == "trainer_assist_recommended":
        emoji = "🤝"
        headline = f"{lesson_name} — your trainer recommends hands-on help"
        body_intro = f"Hi {first_name}, your trainer watched {dog_name}'s checkpoint video and thinks a bit of hands-on help would go a long way here. They'll be in touch."
    else:
        emoji = "🔁"
        headline = f"{lesson_name} — a bit more practice first"
        body_intro = f"Hi {first_name}, your trainer reviewed {dog_name}'s checkpoint video and has some practice for you before trying again."
    trainer_name = sub.get("graded_by_name") or ""
    rows = [("Dog", dog_name), ("Lesson", lesson_name)]
    if trainer_name:
        rows.append(("Reviewed by", trainer_name))
    if feedback:
        note = feedback if len(feedback) <= 400 else feedback[:400] + "…"
        rows.append(("Feedback from your trainer", note))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    await _dispatch(
        slug="client_checkpoint_graded",
        to_email=to_email,
        ctx={
            "first_name": first_name, "client_name": client.get("name", ""),
            "dog_name": dog_name, "lesson_name": lesson_name,
            "outcome": outcome, "feedback": feedback or "", "trainer_name": trainer_name,
        },
        rows=rows,
        cta_url=cta_url,
        fallback_title=f"{emoji} {headline}",
        fallback_intro=body_intro,
        fallback_subject=headline,
        fallback_cta_text="Open Portal" if cta_url else "",
    )


async def notify_client_homework_assigned(hw: dict, client: dict) -> None:
    """A client just got a new homework assignment — let them know."""
    to_email = client.get("email", "")
    if not to_email:
        return
    rows = [
        ("Dog", hw.get("dog_name", "—")),
        ("Assignment", hw.get("title", "—")),
    ]
    if hw.get("due_date"):
        rows.append(("Due", hw["due_date"]))
    if hw.get("assigned_by"):
        rows.append(("Assigned by", hw["assigned_by"]))
    if hw.get("instructions"):
        # Trim long instructions for the email preview
        notes = hw["instructions"]
        if len(notes) > 280:
            notes = notes[:280] + "…"
        rows.append(("Notes", notes))
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    first_name = (client.get('name') or 'there').split(' ')[0]
    await _dispatch(
        slug="client_homework_assigned",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": hw.get("dog_name", ""),
            "homework_title": hw.get("title", ""),
            "due_date": hw.get("due_date", "") or "",
            "assigned_by": hw.get("assigned_by", "") or "",
        },
        rows=rows,
        cta_url=cta_url,
        hold_guard={"kind": "homework", "homework_id": hw.get("id")} if hw.get("id") else None,
    )


async def notify_client_low_credits(client: dict, service_type: str, remaining: int) -> bool:
    """Heads-up to the client when their daycare/training/boarding credits hit
    the low-balance threshold (currently 2 or fewer)."""
    to_email = client.get("email", "")
    if not to_email:
        return False
    label_map = {"training": "Training", "boarding": "Boarding"}
    label = label_map.get(service_type, "Daycare")
    unit_map = {"training": "sessions", "boarding": "nights"}
    unit = unit_map.get(service_type, "days")
    rows = [
        ("Pool", f"{label} credits"),
        ("Remaining", f"{remaining} {unit}"),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    first_name = (client.get('name') or 'there').split(' ')[0]
    return bool(await _dispatch(
        slug="client_low_credits",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "service_label": label.lower(),
            "remaining": remaining,
            "unit": unit,
        },
        rows=rows,
        cta_url=cta_url,
        outbox_key=f"low_credit:{client.get('id')}:{service_type}:{remaining}" if client.get("id") else None,
        on_success={
            "type": "client_low_credit",
            "client_id": client.get("id"),
            "service_type": service_type,
            "balance": remaining,
        } if client.get("id") else None,
        queue_on_failure=bool(client.get("id")),
    ))


# What a pack line counts, by service. Daycare is the default.
_PACK_UNIT_LABELS = {"training": "training sessions", "boarding": "boarding nights"}


async def notify_client_pack_receipt(client: dict, lines: list, totals: dict, payment_method: str, note: str, sold_by: str, sold_at: str) -> None:
    """Email a receipt to the client after one or more credit packs are sold.
    `lines` is [{name, qty, unit_price, line_total, service_type}], totals is
    the same shape returned by /sell-packs."""
    to_email = client.get("email", "")
    if not to_email:
        return
    rows_html = "".join(
        f'<tr>'
        f'<td style="padding:10px 12px;color:#0f172a;font-size:14px;font-weight:700;border-bottom:1px solid #e2e8f0;">'
        f'{_h(ln["name"])}<br/><span style="font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:0.08em;">{_h(ln["qty"])} × ${ln["unit_price"]:.2f} · {_PACK_UNIT_LABELS.get(ln.get("service_type"), "daycare credits")}</span></td>'
        f'<td style="padding:10px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;border-bottom:1px solid #e2e8f0;">${ln["line_total"]:.2f}</td>'
        f'</tr>'
        for ln in lines
    )
    # Boarding is part of the charge too (audit #37); a daycare-only or training-only sale adds 0 for it.
    grand_total = round(sum((totals.get(k, {}).get("price", 0) or 0) for k in ("daycare", "training", "boarding")), 2)
    pool_breakdown = ""
    if totals.get("daycare", {}).get("qty", 0):
        pool_breakdown += f"<tr><td style='padding:6px 12px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;'>Daycare added</td><td style='padding:6px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;'>+{totals['daycare']['qty']} credits</td></tr>"
    if totals.get("training", {}).get("qty", 0):
        pool_breakdown += f"<tr><td style='padding:6px 12px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;'>Training added</td><td style='padding:6px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;'>+{totals['training']['qty']} sessions</td></tr>"
    if totals.get("boarding", {}).get("qty", 0):
        pool_breakdown += f"<tr><td style='padding:6px 12px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;'>Boarding added</td><td style='padding:6px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;'>+{totals['boarding']['qty']} nights</td></tr>"

    method_label = (payment_method or "cash").title()
    note_html = f'<p style="margin:14px 0 0 0;color:#64748b;font-size:13px;font-style:italic;">Note: {_h(note)}</p>' if note else ""
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    cta_html = (
        f'<a href="{cta_url}" style="display:inline-block;background:{BRAND_BLUE};color:#fff;text-decoration:none;'
        f'padding:14px 28px;border-radius:6px;font-weight:800;text-transform:uppercase;letter-spacing:0.1em;font-size:13px;margin-top:18px;">Open Portal</a>'
        if cta_url else ""
    )
    first_name = (client.get("name") or "there").split(" ")[0]
    body_html = f"""<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
        <tr><td style="background:{BRAND_DARK};padding:24px 32px;">
          <p style="margin:0;color:{BRAND_GREEN};font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.25em;">Sit Happens · Receipt</p>
          <h1 style="margin:6px 0 0 0;color:#fff;font-size:22px;font-weight:900;letter-spacing:-0.01em;">Thanks, {first_name}!</h1>
          <p style="margin:8px 0 0 0;color:#94a3b8;font-size:13px;">Your credit pack purchase has been recorded.</p>
        </td></tr>
        <tr><td style="padding:24px 32px;">
          <table cellpadding="0" cellspacing="0" style="width:100%;">{rows_html}</table>
          <table cellpadding="0" cellspacing="0" style="width:100%;margin-top:10px;">{pool_breakdown}</table>
          <table cellpadding="0" cellspacing="0" style="width:100%;margin-top:14px;border-top:2px solid #0f172a;">
            <tr>
              <td style="padding:12px 12px 4px 12px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:0.08em;font-weight:700;">Payment</td>
              <td style="padding:12px 12px 4px 12px;color:#0f172a;font-size:14px;font-weight:800;text-align:right;">{method_label}</td>
            </tr>
            <tr>
              <td style="padding:4px 12px 12px 12px;color:#0f172a;font-size:18px;font-weight:900;text-transform:uppercase;letter-spacing:0.04em;">Total charged</td>
              <td style="padding:4px 12px 12px 12px;color:{BRAND_GREEN};font-size:22px;font-weight:900;text-align:right;">${grand_total:.2f}</td>
            </tr>
          </table>
          {note_html}
          <p style="margin:18px 0 0 0;color:#64748b;font-size:12px;">Sold {sold_at[:10]} by {sold_by}. Credits never expire.</p>
          {cta_html}
          {_install_footer()}
        </td></tr>
        <tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;">
          <p style="margin:0;color:#94a3b8;font-size:12px;line-height:1.5;">Sit Happens Dog Training · Daycare · Boarding<br/>
          Questions about this receipt? Just reply to this email.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>"""
    # Pack receipts use a hand-crafted HTML layout (above) for the line-item
    # table. We still honor the admin's customized SUBJECT for this template
    # so they can change "Receipt · $X · Sit Happens credit packs" to match
    # their brand voice.
    reg = _registry_get_template("client_pack_receipt") or {}
    override = await _get_template_override("client_pack_receipt")
    ctx = {
        "first_name": first_name,
        "client_name": client.get("name", ""),
        "total_label": f"${grand_total:.2f}",
        "payment_method": method_label,
        "sold_by": sold_by,
        "sold_at": sold_at[:10] if sold_at else "",
    }
    subject = _substitute(
        override.get("subject")
        or reg.get("default_subject")
        or f"Receipt · ${grand_total:.2f} · Sit Happens credit packs",
        ctx, into="text",
    )
    await _send(to_email, subject, body_html)


async def notify_client_booking_approved(booking: dict, client: dict, policy_lines: Optional[list] = None) -> None:
    """Booking approved — let the client know.

    `policy_lines` (daycare/boarding): the stay policy generated from the live
    pricing settings (see server._stay_policy_payload), so the confirmation
    email restates exactly what checkout will charge — checkout time, late
    pickup fee, half-day rule — with no hand-written copy to drift.
    """
    to_email = client.get("email", "")
    if not to_email:
        return
    svc_label = _booking_label(booking)
    rows = [
        ("Dog", booking.get("dog_name", "—")),
        ("Service", svc_label),
        ("Dates", _date_range(booking.get("date", ""), booking.get("end_date"))),
    ]
    if _appointment_time(booking):   # a lesson, grooming, portrait or Meet & Greet is at a time (audit #41)
        rows.append(("Time", _appointment_time(booking)))
    if booking.get("dropoff_time"):
        rows.append(("Drop-off", booking["dropoff_time"]))
    if booking.get("pickup_time"):
        rows.append(("Pickup", booking["pickup_time"]))
    if booking.get("kennel"):
        rows.append(("Kennel", booking["kennel"]))
    rows.extend(_video_session_rows(booking))
    for line in (policy_lines or []):
        rows.append(("Policy", str(line)))
    await _dispatch(
        slug="client_booking_approved",
        to_email=to_email,
        ctx={
            "first_name": client.get('name', 'there').split(' ')[0],
            "client_name": client.get("name", ""),
            "dog_name": booking.get("dog_name", ""),
            "service_label": svc_label,
            "date_range": _date_range(booking.get("date", ""), booking.get("end_date")),
            "kennel": booking.get("kennel", "") or "",
        },
        rows=rows,
        hold_guard={"kind": "booking_approved", "booking_id": booking.get("id")} if booking.get("id") else None,
    )



async def notify_client_appointment_reminder(
    booking: dict, client: dict, *, delivery_key: str | None = None, delivery_meta: dict | None = None,
) -> bool:
    """The day-before nudge for a timed, confirmed appointment — training,
    grooming, photography, or a Meet & Greet (daily_jobs.run_appointment_
    reminder_job decides who's due one; this just sends it). Daycare/
    boarding never reach this — see that job's own docstring for why."""
    to_email = client.get("email", "")
    if not to_email:
        return False
    svc_label = _booking_label(booking)
    appt_time = _appointment_time(booking)
    first_name = (client.get("name") or "there").split(" ")[0]
    rows = [
        ("Dog", booking.get("dog_name", "—")),
        ("Service", svc_label),
        ("Date", booking.get("date", "")),
    ]
    if appt_time:
        rows.append(("Time", appt_time))
    rows.extend(_video_session_rows(booking))
    intro = (
        f"Hi {_h(first_name)} — just a reminder that <strong>{_h(booking.get('dog_name', 'your dog'))}</strong>'s "
        f"{_h(svc_label)} is coming up"
        + (f" at <strong>{_h(appt_time)}</strong> on {_h(booking.get('date', ''))}." if appt_time else f" on {_h(booking.get('date', ''))}.")
    )
    return bool(await _dispatch(
        slug="client_appointment_reminder",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": booking.get("dog_name", ""),
            "service_label": svc_label,
            "date": booking.get("date", ""),
            "time": appt_time,
        },
        rows=rows,
        fallback_title="⏰ See you soon!",
        fallback_intro=intro,
        fallback_subject=f"Reminder: {svc_label} for {booking.get('dog_name', 'your dog')} — {booking.get('date', '')}",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))


async def notify_client_video_session_missed(booking: dict, client: dict) -> bool:
    """A paid video session was missed: the client may pick a new time at no
    charge (domains/video_sessions). `booking` carries the missed date/time."""
    to_email = client.get("email", "")
    if not to_email:
        return False
    first_name = (client.get("name") or "there").split(" ")[0]
    when = f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"
    rows = [
        ("Dog", booking.get("dog_name", "—")),
        ("Missed session", when),
        ("What to do", "Open your portal, find your video session and tap Pick a new time. There is no charge."),
    ]
    return bool(await _dispatch(
        slug="client_video_session_missed",
        to_email=to_email,
        ctx={"first_name": first_name, "client_name": client.get("name", ""), "dog_name": booking.get("dog_name", ""),
             "missed_when": when},
        rows=rows,
        fallback_subject=f"We missed you: pick a new time for {booking.get('dog_name') or 'your'} video session",
        fallback_title="We missed you",
        fallback_intro=(f"Hi {_h(first_name)}, we didn't see you on the video call for <strong>{_h(booking.get('dog_name', 'your dog'))}</strong> "
                        f"on {_h(when)}. These things happen, so you can pick a new time once at no charge."),
        fallback_cta_text="Open Portal",
    ))


async def notify_client_help_question_answered(question: dict, client: dict) -> bool:
    """The trainer's written answer to a client's "I need help" question
    (domains/video_sessions/questions.py). Sent once per question."""
    to_email = client.get("email", "")
    reply = (question.get("reply") or "").strip()
    if not to_email or not reply:
        return False
    first_name = (client.get("name") or "there").split(" ")[0]
    dog = question.get("dog_name") or "your dog"
    rows = [("About", dog), ("You asked", (question.get("message") or "")[:600]), ("Our answer", reply)]
    if question.get("suggest_session"):
        rows.append(("Next step", "This is one we'd like to work through together. You can book a video session from your portal."))
    return bool(await _dispatch(
        slug="client_help_question_answered",
        to_email=to_email,
        ctx={"first_name": first_name, "client_name": client.get("name", ""), "dog_name": question.get("dog_name", "")},
        rows=rows,
        fallback_subject=f"Our answer to your question about {dog}",
        fallback_title="We've answered your question",
        fallback_intro=f"Hi {_h(first_name)}, here is our answer to what you asked about <strong>{_h(dog)}</strong>.",
        fallback_cta_text="Open Portal",
    ))


async def notify_client_video_session_summary(booking: dict, client: dict, summary: str) -> bool:
    """What the trainer wrote up for the client after a video session
    (domains/video_sessions/around_call.py). Sent once per session."""
    to_email = client.get("email", "")
    if not to_email or not (summary or "").strip():
        return False
    first_name = (client.get("name") or "there").split(" ")[0]
    when = f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"
    return bool(await _dispatch(
        slug="client_video_session_summary",
        to_email=to_email,
        ctx={"first_name": first_name, "client_name": client.get("name", ""), "dog_name": booking.get("dog_name", ""),
             "session_when": when},
        rows=[("Dog", booking.get("dog_name", "—")), ("Session", when), ("From your trainer", summary.strip())],
        fallback_subject=f"Your video session notes for {booking.get('dog_name') or 'your dog'}",
        fallback_title="Notes from your video session",
        fallback_intro=(f"Hi {_h(first_name)}, here is what we covered with <strong>{_h(booking.get('dog_name', 'your dog'))}</strong> "
                        f"on {_h(when)}. You can read this again any time in your portal."),
        fallback_cta_text="Open Portal",
    ))


async def notify_client_booking_rejected(booking: dict, client: dict) -> None:
    """Booking rejected — approve already emails the client; reject never
    did, so a declined request could sit with no explanation from the
    client's side unless staff happened to follow up by phone."""
    to_email = client.get("email", "")
    if not to_email:
        return
    svc_label = _booking_label(booking)
    first_name = client.get('name', 'there').split(' ')[0]
    rows = [
        ("Dog", booking.get("dog_name", "—")),
        ("Service", svc_label),
        ("Requested dates", _date_range(booking.get("date", ""), booking.get("end_date"))),
    ]
    if _appointment_time(booking):
        rows.append(("Requested time", _appointment_time(booking)))
    await _dispatch(
        slug="client_booking_rejected",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": booking.get("dog_name", ""),
            "service_label": svc_label,
        },
        rows=rows,
        fallback_subject="Your booking request couldn't be approved",
        fallback_title="Booking request declined",
        fallback_intro=(
            f"Hi {_h(first_name)} — we're not able to approve this booking request. "
            f"Reach out to us and we'll help find another time that works."
        ),
        hold_guard={"kind": "booking_rejected", "booking_id": booking.get("id")} if booking.get("id") else None,
    )


async def _build_report_card_email_body(booking: dict, client: dict, dog: dict | None = None) -> str:
    """Sprint 110cq — Build (but do not send) the HTML body of the
    Day-in-Pictures email. Extracted from `notify_client_report_card` so the
    admin preview endpoint and unit tests can render without sending."""
    dog_name = booking.get("dog_name") or (dog or {}).get("name") or "your dog"
    rc = booking.get("report_card") or {}
    feedings = booking.get("feeding_log") or []
    meds = booking.get("medication_log") or []
    bathroom = booking.get("bathroom_log") or {}

    settings = await _get_email_settings()
    brand_name = settings.get("brand_name") or "Sit Happens"

    body_parts: list[str] = []

    # ─── Photos grid (max 4) ──────────────────────────────────────────
    photos = (rc.get("photos") or [])[:4]
    if photos:
        rows_html = ""
        for i in range(0, len(photos), 2):
            row_cells = "".join(
                f'<td style="padding:4px;width:50%;"><img src="{_safe_url(p)}" alt="{_h(dog_name)}" '
                f'style="width:100%;max-width:240px;border-radius:10px;display:block;"/></td>'
                for p in photos[i:i+2]
            )
            rows_html += f"<tr>{row_cells}</tr>"
        body_parts.append(
            f'<div style="margin:18px 0;"><table cellpadding="0" cellspacing="0" '
            f'style="width:100%;border-collapse:separate;">{rows_html}</table></div>'
        )

    # ─── Mood tags ────────────────────────────────────────────────────
    tags = rc.get("mood_tags") or []
    if tags:
        chips = "".join(
            f'<span style="display:inline-block;background:#8cc63f15;border:1px solid #8cc63f55;'
            f'color:#577d22;border-radius:999px;padding:6px 12px;margin:2px;font-size:13px;'
            f'font-weight:800;text-transform:uppercase;letter-spacing:0.05em;">{_h(t if isinstance(t, str) else t.get("label", ""))}</span>'
            for t in tags
        )
        body_parts.append(f'<div style="margin:14px 0;">{chips}</div>')

    # ─── Staff note ───────────────────────────────────────────────────
    note = (rc.get("note") or "").strip()
    if note:
        body_parts.append(
            f'<div style="margin:16px 0;padding:14px;background:#f8fafc;border-left:4px solid #8cc63f;'
            f'border-radius:6px;"><p style="margin:0;color:#0f172a;font-style:italic;font-size:15px;'
            f'line-height:1.45;">"{_h(note)}"</p></div>'
        )

    # ─── Care log ─────────────────────────────────────────────────────
    care_chunks: list[str] = []
    if feedings:
        items = "".join(
            f'<li style="margin:4px 0;color:#0f172a;font-size:14px;">'
            f'<strong>Meal {f.get("index", 0) + 1}</strong> given'
            f'{(" · " + _h(_short_time(f.get("at")))) if f.get("at") else ""}'
            f'{(" · " + _h(f.get("by_name"))) if f.get("by_name") else ""}'
            f'{(" — " + _h(f.get("note"))) if f.get("note") else ""}'
            f'</li>'
            for f in feedings
        )
        care_chunks.append(
            f'<p style="margin:10px 0 4px 0;font-weight:800;color:#1e293b;text-transform:uppercase;'
            f'font-size:11px;letter-spacing:0.18em;">🥣 Meals</p>'
            f'<ul style="margin:0 0 8px 18px;padding:0;">{items}</ul>'
        )
    if meds:
        items = ""
        for m in meds:
            photo_html = ""
            if m.get("photo"):
                photo_html = (
                    f' <a href="{_safe_url(m["photo"])}" style="color:#3a99fb;text-decoration:none;'
                    f'font-weight:800;">📷 photo</a>'
                )
            items += (
                f'<li style="margin:4px 0;color:#0f172a;font-size:14px;">'
                f'<strong>{_h(m.get("label")) if m.get("label") else "Dose " + str((m.get("index") or 0) + 1)}</strong> given'
                f'{(" · " + _h(_short_time(m.get("at")))) if m.get("at") else ""}'
                f'{(" · " + _h(m.get("by_name"))) if m.get("by_name") else ""}'
                f'{(" — " + _h(m.get("note"))) if m.get("note") else ""}'
                f'{photo_html}'
                f'</li>'
            )
        care_chunks.append(
            f'<p style="margin:10px 0 4px 0;font-weight:800;color:#1e293b;text-transform:uppercase;'
            f'font-size:11px;letter-spacing:0.18em;">💊 Medications</p>'
            f'<ul style="margin:0 0 8px 18px;padding:0;">{items}</ul>'
        )
    if (bathroom.get("pee") or 0) + (bathroom.get("poop") or 0) > 0:
        chips = []
        if bathroom.get("pee"):
            chips.append(
                f'<span style="display:inline-block;background:#3a99fb1a;border:1px solid #3a99fb55;'
                f'color:#0c5fbb;border-radius:6px;padding:4px 10px;margin-right:6px;font-weight:800;'
                f'font-size:13px;">💧 {_h(bathroom["pee"])}</span>'
            )
        if bathroom.get("poop"):
            chips.append(
                f'<span style="display:inline-block;background:#f78c401a;border:1px solid #f78c4055;'
                f'color:#a85a18;border-radius:6px;padding:4px 10px;margin-right:6px;font-weight:800;'
                f'font-size:13px;">💩 {_h(bathroom["poop"])}</span>'
            )
        care_chunks.append(
            f'<p style="margin:10px 0 4px 0;font-weight:800;color:#1e293b;text-transform:uppercase;'
            f'font-size:11px;letter-spacing:0.18em;">🚽 Bathroom</p>'
            f'<div style="margin:0 0 8px 0;">{"".join(chips)}</div>'
        )

    if care_chunks:
        body_parts.append(
            f'<div style="margin:18px 0;padding:14px 16px;background:#f1f5f9;border-radius:10px;">'
            f'<p style="margin:0 0 8px 0;font-weight:800;color:#577d22;text-transform:uppercase;'
            f'font-size:12px;letter-spacing:0.22em;">📋 Care log</p>'
            + "".join(care_chunks) +
            f'</div>'
        )

    # ─── Sprint 110cq — Share + review CTA footer ──────────────────────
    referral_code = (client.get("referral_code") or "").upper()
    review_url = await google_review_url(settings)
    share_url = APP_PUBLIC_URL or ""
    if referral_code and share_url:
        share_url_with_ref = f"{share_url}/?ref={referral_code}"
    else:
        share_url_with_ref = share_url
    share_text = (
        settings.get("report_card_share_message")
        or f"My dog {dog_name} had the best day at {brand_name}! 🐾"
    )
    from urllib.parse import quote_plus
    fb_url = f"https://www.facebook.com/sharer/sharer.php?u={quote_plus(share_url_with_ref)}" if share_url_with_ref else ""
    x_url = (
        f"https://twitter.com/intent/tweet?text={quote_plus(share_text)}&url={quote_plus(share_url_with_ref)}"
        if share_url_with_ref else ""
    )

    share_pieces: list[str] = []
    if referral_code:
        share_pieces.append(
            f'<div style="margin:10px 0;padding:14px 16px;background:#ffffff;border:2px dashed #8cc63f;'
            f'border-radius:10px;text-align:center;">'
            f'<p style="margin:0;color:#577d22;font-size:11px;font-weight:800;text-transform:uppercase;'
            f'letter-spacing:0.22em;">Your referral code</p>'
            f'<p style="margin:6px 0 4px 0;color:#0f172a;font-size:28px;font-weight:900;letter-spacing:0.08em;">'
            f'{_h(referral_code)}</p>'
            f'<p style="margin:0;color:#64748b;font-size:13px;line-height:1.4;">'
            f'Share with a fellow dog parent — when they book their first visit, you both get credit. 🐾</p>'
            f'</div>'
        )
    button_cells: list[str] = []
    if fb_url:
        button_cells.append(
            f'<td style="padding:4px;">'
            f'<a href="{fb_url}" style="display:inline-block;background:#1877f2;color:#ffffff;'
            f'padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:800;font-size:13px;'
            f'text-transform:uppercase;letter-spacing:0.06em;">📘 Share on Facebook</a></td>'
        )
    if x_url:
        button_cells.append(
            f'<td style="padding:4px;">'
            f'<a href="{x_url}" style="display:inline-block;background:#0f1419;color:#ffffff;'
            f'padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:800;font-size:13px;'
            f'text-transform:uppercase;letter-spacing:0.06em;">𝕏 Share on X</a></td>'
        )
    if review_url:
        button_cells.append(
            f'<td style="padding:4px;">'
            f'<a href="{_safe_url(review_url)}" style="display:inline-block;background:#fbbf24;color:#0f172a;'
            f'padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:800;font-size:13px;'
            f'text-transform:uppercase;letter-spacing:0.06em;">⭐ Leave a Google review</a></td>'
        )
    if button_cells:
        rows_html = ""
        for i in range(0, len(button_cells), 2):
            rows_html += f"<tr>{''.join(button_cells[i:i+2])}</tr>"
        share_pieces.append(
            f'<div style="margin:8px 0 4px 0;text-align:center;">'
            f'<table cellpadding="0" cellspacing="0" style="margin:0 auto;border-collapse:separate;">'
            f'{rows_html}</table></div>'
        )
    if share_pieces:
        body_parts.append(
            f'<div style="margin:20px 0 4px 0;padding:18px 16px;background:#fefce8;border:1px solid '
            f'#fde68a;border-radius:12px;">'
            f'<p style="margin:0 0 10px 0;color:#854d0e;font-size:14px;font-weight:800;text-align:center;'
            f'text-transform:uppercase;letter-spacing:0.18em;">💚 Loved {_h(dog_name)}\'s day?</p>'
            f'<p style="margin:0 0 8px 0;color:#475569;font-size:14px;text-align:center;line-height:1.5;">'
            f'Help us out — it takes 10 seconds and means the world to a small business.</p>'
            + "".join(share_pieces) +
            f'</div>'
        )

    return "".join(body_parts)


async def notify_client_report_card(booking: dict, client: dict, dog: dict | None = None,
                                    *, attempt_at: str | None = None) -> bool:
    """Sprint 110cp — "Day in Pictures" email. Sent at check-out when a
    report card OR any care-log activity exists for the visit. The actual
    HTML body is built by `_build_report_card_email_body` so the admin
    preview endpoint can render the same content without sending.

    Idempotent: if the booking already has `report_card_email_sent_at`, this
    no-ops unless explicitly re-sent (caller clears the flag).
    """
    to_email = client.get("email", "")
    if not to_email:
        return False

    dog_name = booking.get("dog_name") or (dog or {}).get("name") or "your dog"
    first_name = (client.get("name") or "there").split(" ")[0]
    svc_label = _service_label(booking.get("service_type", ""))
    visit_date = booking.get("date") or ""

    settings = await _get_email_settings()
    brand_name = settings.get("brand_name") or "Sit Happens"

    body_html = await _build_report_card_email_body(booking, client, dog)

    rows = [
        ("Dog", dog_name),
        ("Service", svc_label),
        ("Date", visit_date),
    ]
    if booking.get("end_date") and booking["end_date"] != visit_date:
        rows.append(("Dates", _date_range(visit_date, booking["end_date"])))

    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    sent = await _dispatch(
        slug="client_report_card",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": dog_name,
            "service_label": svc_label,
            "visit_date": visit_date,
            "brand_name": brand_name,
        },
        rows=rows,
        cta_url=cta_url,
        body_html=body_html,
        # Held for Quiet Hours: goes only if no Re-send replaced this attempt,
        # and stamps the visit when it really goes.
        hold_guard={"kind": "report_card", "booking_id": booking.get("id"), "attempted_at": attempt_at} if attempt_at and booking.get("id") else None,
        on_success={"type": "report_card_sent", "booking_id": booking.get("id"), "attempted_at": attempt_at} if attempt_at and booking.get("id") else None,
    )
    return sent


def _short_time(iso: str | None) -> str:
    """Format an ISO datetime as `8:12 AM` for the email body."""
    if not iso:
        return ""
    try:
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        # The clock the family sees is the business's (Ohio), not UTC (audit #85).
        local = dt.astimezone(ZoneInfo("America/New_York"))
        hour = local.hour % 12 or 12
        return f"{hour}:{local.minute:02d} {'AM' if local.hour < 12 else 'PM'}"
    except Exception:
        return ""



async def send_account_claim(
    to_email: str,
    client_name: str,
    claim_url: str,
    is_reset: bool = False,
    expires_days: int = 7,
    critical: bool = True,
) -> bool:
    """Send a 'Claim your account' (or 'Reset your password') email to a client.
    The claim URL embeds a single-use token that the public /claim page consumes.
    `critical` (the default) sends even during Quiet Hours: someone is waiting
    on a sign-up or reset link, and the owner's rule is that those never wait.
    Returns True when the provider accepted it."""
    first = (client_name or "there").split(" ")[0]
    if is_reset:
        title = "Reset your password"
        intro = (
            f"Hi {first}, we received a request to reset the password on your Sit Happens portal. "
            f"Tap the button below to set a new one. The link expires in {expires_days} days."
        )
        subject = "Reset your Sit Happens password"
        cta_text = "Reset password"
    else:
        title = "Welcome — claim your account"
        intro = (
            f"Hi {first}, your Sit Happens client portal is ready. "
            f"Tap the button below to set your password and finish activating your account."
        )
        subject = "Activate your Sit Happens portal"
        cta_text = "Claim your account"

    instructions_html = f"""
<div style="margin:8px 0 20px 0;padding:18px 20px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">
  <p style="margin:0 0 10px 0;color:{BRAND_DARK};font-size:13px;font-weight:900;text-transform:uppercase;letter-spacing:0.1em;">How to {('reset your password' if is_reset else 'claim your account')}</p>
  <ol style="margin:0;padding-left:22px;color:#334155;font-size:14px;line-height:1.7;">
    <li>Tap the <strong>{cta_text}</strong> button below.</li>
    <li>Choose a password (at least 8 characters) and confirm it.</li>
    <li>You'll be signed in to your portal — bookmark it or install the app from your home screen.</li>
  </ol>
  <p style="margin:12px 0 0 0;color:#64748b;font-size:12px;">This link expires in {expires_days} days. If you didn't expect this email, you can ignore it.</p>
</div>"""

    html = _wrap(
        title=title,
        intro=intro + instructions_html,
        rows=[("Account", to_email)],
        cta_text=cta_text,
        cta_url=claim_url,
        settings=await _get_email_settings(),
    )
    # account_claim is a slightly different beast (dynamic title/intro per
    # is_reset flag) so we don't run it through _dispatch's registry path.
    # We still honor a custom subject override if one is set.
    override = await _get_template_override("account_claim")
    if override.get("subject"):
        subject = _substitute(override["subject"], {
            "first_name": first, "client_name": client_name, "dog_name_or_dogs": "",
        }, into="text")
    return await _send(to_email, subject, html, bypass_quiet_hours=critical)


async def send_meet_greet_request_received(
    to_email: str,
    client_name: str,
    dog_name: str,
    claim_url: str,
    expires_days: int = 7,
    requested_date: str = "",
    requested_time: str = "",
) -> None:
    """Sent to a prospect right after they submit the public 'Request a Meet
    & Greet' form on the landing page. Confirms receipt, repeats the day and
    time they asked for (not yet confirmed — audit #41) and hands them a
    claim link so they can set up (or reset) their portal password."""
    first = (client_name or "there").split(" ")[0]
    rows = [("Dog", dog_name)] if dog_name else []
    if requested_date:
        rows.append(("You asked for", pretty_date(requested_date) + (f" at {pretty_time(requested_time)}" if requested_time else "")))
    await _dispatch(
        slug="meet_greet_request_received",
        to_email=to_email,
        ctx={
            "first_name": first,
            "client_name": client_name or "",
            "dog_name": dog_name or "",
        },
        rows=rows,
        cta_url=claim_url,
        show_install=False,
        fallback_subject=f"Meet & Greet request received · {dog_name}" if dog_name else "Meet & Greet request received",
        fallback_title="🐾 Request received",
        fallback_intro=(
            f"Hi {first}, thanks for requesting a meet & greet"
            + (f" for {dog_name}" if dog_name else "")
            + f"! We'll be in touch shortly to confirm a time. In the meantime, tap below to set up your "
            f"portal password so you can track everything in one place. This link expires in {expires_days} days."
        ),
        fallback_cta_text="Set Up My Portal",
        bypass_quiet_hours=True,   # it carries their portal set-up link
    )


async def notify_admin_contact_inquiry(inquiry: dict, labels: dict) -> bool:
    """Someone filled in the public "Tell us about your dog" questionnaire —
    the operator must know now. Same durability contract as the Meet & Greet
    alert: outbox retry on failure, notification_log stamp on success. The
    `inquiries` row exists independently, so a lost email is never a lost lead."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping contact inquiry admin email")
        return False
    L = labels or {}
    def lab(group, key):
        return (L.get(group) or {}).get(key, key) if key else "—"
    name = inquiry.get("name") or "—"
    dog = inquiry.get("dog_name") or "—"
    email = inquiry.get("email") or ""
    phone = inquiry.get("phone") or ""
    interests = ", ".join(lab("interests", i) for i in (inquiry.get("interests") or [])) or "—"
    concerns = ", ".join(lab("concerns", c) for c in (inquiry.get("concerns") or [])) or "—"
    rows = [
        ("Name", name),
        ("Reach them by", lab("preferred_contact", inquiry.get("preferred_contact"))),
        ("Phone", phone or "—"),
        ("Email", email or "—"),
        ("Dog", f"{dog} · {inquiry.get('breed') or '—'} · {inquiry.get('dog_age') or '—'}"),
        ("Looking for", interests),
        ("Goals / concerns", concerns),
        ("Message", inquiry.get("message") or "—"),
    ]
    optional = [
        ("Sex", {"male": "Male", "female": "Female"}.get(inquiry.get("dog_sex"), "")),
        ("Spayed / neutered", lab("yes_no_unsure", inquiry.get("fixed")) if inquiry.get("fixed") else ""),
        ("Vaccines current", lab("yes_no_unsure", inquiry.get("vaccines_current")) if inquiry.get("vaccines_current") else ""),
        ("Previous training", inquiry.get("previous_training") or ""),
        ("Household", inquiry.get("household") or ""),
        ("Zip", inquiry.get("zip") or ""),
        ("Wants to start", lab("start_timing", inquiry.get("start_timing")) if inquiry.get("start_timing") else ""),
        ("Heard about us", inquiry.get("heard_from") or ""),
    ]
    rows += [(k, v) for k, v in optional if v]
    rows.append(("Received", inquiry.get("created_at") or _utc_now_iso()))
    links = []
    if email:
        links.append(f'<a href="{_safe_url("mailto:" + email)}" style="color:#00a9e0;font-weight:700">Reply by email</a>')
    if phone:
        tel = "".join(ch for ch in phone if ch.isdigit() or ch == "+")
        links.append(f'<a href="{_safe_url("tel:" + tel)}" style="color:#00a9e0;font-weight:700">Call {_h(phone)}</a>')
        links.append(f'<a href="{_safe_url("sms:" + tel)}" style="color:#00a9e0;font-weight:700">Text {_h(phone)}</a>')
    body_html = ('<p style="margin:16px 0 0;font-size:14px">' + " &nbsp;·&nbsp; ".join(links) + "</p>") if links else ""
    key = f"admin_contact_inquiry:{inquiry.get('id')}"
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return await _dispatch(
        slug="admin_contact_inquiry",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={"client_name": name, "dog_name": dog, "interests": interests, "concerns": concerns},
        rows=rows,
        body_html=body_html,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"New inquiry — {dog} / {name}",
        fallback_title="📬 New inquiry from the website",
        fallback_intro=f"{name} told us about {dog} and is looking for: {interests}. It's waiting for you under Inquiries.",
        fallback_cta_text="Open Inquiries",
        outbox_key=key,
        on_success={"type": "notification_log", "key": key,
                    "meta": {"kind": "admin_contact_inquiry", "inquiry_id": inquiry.get("id")}},
        queue_on_failure=True,
    )


async def notify_admin_event_registration(event: dict, registration: dict, total_registered: int) -> bool:
    """Someone preregistered for a public event — tell the operator, same
    durability contract as the inquiry alert (outbox retry, notification_log
    stamp). The registration row is the record; a lost email is never a lost
    registration."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping event registration admin email")
        return False
    name = registration.get("primary_contact") or "—"
    email = registration.get("email") or ""
    phone = registration.get("phone") or ""
    adults, children = int(registration.get("adults") or 0), int(registration.get("children") or 0)
    dogs = registration.get("dogs") or []
    entries = [d for d in dogs if d.get("costume_entered")]
    day, when = _event_when(event)
    heard = {"client": "Sit Happens client", "facebook": "Facebook", "instagram": "Instagram", "local_business": "Local business",
             "friend": "Friend / family", "flyer": "Flyer / QR code", "other": "Other"}.get(registration.get("heard_from") or "", "")
    if registration.get("heard_from_other"):
        heard = f"{heard}: {registration['heard_from_other']}"
    rows = [
        ("Event", f"{event.get('name') or ''} · {day}"),
        ("Confirmation #", registration.get("confirmation_number") or ""),
        ("Name", name),
        ("Phone", phone or "—"),
        ("Email", email or "—"),
        ("People", f"{adults} adult{'s' if adults != 1 else ''}, {children} child{'ren' if children != 1 else ''}"),
        ("Dogs", ", ".join(d.get("name", "") for d in dogs) or "none"),
        ("Costume contest", "; ".join(
            f"{d.get('name', '')}" + (f" ({d.get('costume_theme')})" if d.get("costume_theme") else "")
            + (f" — #{int(d['contestant_number']):03d}" if d.get("contestant_number") else "") for d in entries) or "not entered"),
        ("Heard about it", heard or "—"),
        ("Marketing consent", "yes" if registration.get("marketing_consent") else "no"),
        ("Registered so far", str(total_registered)),
        ("Received", registration.get("created_at") or _utc_now_iso()),
    ]
    links = []
    if email:
        links.append(f'<a href="{_safe_url("mailto:" + email)}" style="color:#00a9e0;font-weight:700">Reply by email</a>')
    if phone:
        tel = "".join(ch for ch in phone if ch.isdigit() or ch == "+")
        links.append(f'<a href="{_safe_url("tel:" + tel)}" style="color:#00a9e0;font-weight:700">Call {_h(phone)}</a>')
    body_html = ('<p style="margin:16px 0 0;font-size:14px">' + " &nbsp;·&nbsp; ".join(links) + "</p>") if links else ""
    key = f"admin_event_registration:{registration.get('id')}"
    cta_url = f"{APP_PUBLIC_URL}/admin/events" if APP_PUBLIC_URL else None
    return await _dispatch(
        slug="admin_event_registration",
        to_email=ADMIN_NOTIFICATION_EMAIL,
        ctx={"client_name": name, "event_name": event.get("name") or "", "confirmation_number": registration.get("confirmation_number") or "",
             "people": str(adults + children), "dogs": str(len(dogs)), "total_registered": str(total_registered)},
        rows=rows,
        body_html=body_html,
        cta_url=cta_url,
        show_install=False,
        fallback_subject=f"New preregistration — {name} · {event.get('name') or 'event'} ({total_registered} so far)",
        fallback_title="🎃 New event preregistration",
        fallback_intro=(f"{name} just preregistered for {event.get('name') or 'the event'}: {adults + children} people, "
                        f"{len(dogs)} dog{'s' if len(dogs) != 1 else ''}. That makes {total_registered} household"
                        f"{'s' if total_registered != 1 else ''} so far. The full list is under Events."),
        fallback_cta_text="Open Events",
        outbox_key=key,
        on_success={"type": "notification_log", "key": key,
                    "meta": {"kind": "admin_event_registration", "registration_id": registration.get("id"), "event_id": event.get("id")}},
        queue_on_failure=True,
    )


def _photo_gallery_rows(gallery: dict, session: dict, *, direct: bool = False) -> list:
    rows = [("Gallery", gallery.get("title") or "Your photos")]
    if direct and gallery.get("gallery_pin"):
        rows.append(("Gallery PIN", gallery["gallery_pin"]))   # the button opens the gallery itself, which asks for it
    if session.get("service_name"):
        rows.append(("Session", session["service_name"]))
    if session.get("pets"):
        rows.append(("Pets", session["pets"]))
    if session.get("date"):
        rows.append(("Session date", session["date"]))
    if gallery.get("expires_on"):
        rows.append(("Available until", gallery["expires_on"]))
    return rows


def _photo_gallery_cta(gallery: Optional[dict] = None, *, direct: bool = False) -> Optional[str]:
    # A customer with a portal login: their portal, where they sign in to open
    # the gallery, so the gallery's own address (and PIN) stay out of an email
    # that can be forwarded. A customer with NO login (owner's choice,
    # 2026-12): the gallery itself, as the event emails do, since a sign-in
    # they don't have would stop them at the door.
    if direct and (gallery or {}).get("url"):
        return gallery["url"]
    return f"{APP_PUBLIC_URL}/portal?view=photography" if APP_PUBLIC_URL else None


async def send_photo_gallery_ready(client: dict, gallery: dict, session: dict, *, delivery_key: str, direct: bool = False) -> bool:
    """A customer's private photo gallery has been published
    (domains/photography/galleries.py decides when, and that it is sent once).
    Durable: held in Quiet Hours and retried from the outbox; dropped if the
    gallery is taken back before it goes, or (`direct`) its link changes
    (`_hold_guard_ok`, `_outbox_row_still_wanted`). `direct`: the customer has
    no portal login, so the button opens the gallery itself."""
    to_email = (client.get("email") or "").strip()
    if not to_email:
        return False
    first = (client.get("name") or "there").split(" ")[0]
    pets = session.get("pets") or "your pet"
    direct = bool(direct and gallery.get("url"))
    meta = {"kind": "photo_gallery_ready", "gallery_id": gallery.get("id"), "client_id": client.get("id"),
            **({"url": gallery["url"]} if direct else {})}
    how = ("Tap the button to open it, pick your favourites and order digital images, prints and other keepsakes."
           if direct else "Sign in to view them, pick your favourites and order digital images, prints and other keepsakes.")
    return bool(await _dispatch(
        slug="photo_gallery_ready",
        to_email=to_email,
        ctx={"first_name": first, "client_name": client.get("name") or "", "pet_names": pets,
             "gallery_title": gallery.get("title") or "Your photos", "session_name": session.get("service_name") or "",
             "session_date": session.get("date") or "", "expires_on": gallery.get("expires_on") or "", "how_to_open": how},
        rows=_photo_gallery_rows(gallery, session, direct=direct),
        cta_url=_photo_gallery_cta(gallery, direct=direct),
        show_install=False,
        fallback_subject=f"{pets}'s photos are ready",
        fallback_title="📸 Your photos are ready!",
        fallback_intro=(f"Hi {_h(first)}, <strong>{_h(pets)}</strong>'s photographs are edited and waiting in your private "
                        f"gallery. {how}"),
        fallback_cta_text="View your gallery",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": meta},
        queue_on_failure=True,
        hold_guard={"kind": "photo_gallery", "gallery_id": gallery.get("id"), **({"url": gallery["url"]} if direct else {})},
    ))


async def send_photo_gallery_expiring(client: dict, gallery: dict, session: dict, *, delivery_key: str, direct: bool = False) -> bool:
    """A published gallery is about to reach its expiry date: one reminder.
    `direct` as for send_photo_gallery_ready."""
    to_email = (client.get("email") or "").strip()
    if not to_email:
        return False
    first = (client.get("name") or "there").split(" ")[0]
    pets = session.get("pets") or "your pet"
    direct = bool(direct and gallery.get("url"))
    meta = {"kind": "photo_gallery_expiring", "gallery_id": gallery.get("id"), "client_id": client.get("id"),
            **({"url": gallery["url"]} if direct else {})}
    return bool(await _dispatch(
        slug="photo_gallery_expiring",
        to_email=to_email,
        ctx={"first_name": first, "client_name": client.get("name") or "", "pet_names": pets,
             "gallery_title": gallery.get("title") or "Your photos", "expires_on": gallery.get("expires_on") or ""},
        rows=_photo_gallery_rows(gallery, session, direct=direct),
        cta_url=_photo_gallery_cta(gallery, direct=direct),
        show_install=False,
        fallback_subject=f"Last chance: {pets}'s gallery closes {gallery.get('expires_on') or 'soon'}",
        fallback_title="⏳ Your gallery is closing soon",
        fallback_intro=(f"Hi {_h(first)}, <strong>{_h(pets)}</strong>'s gallery is available until "
                        f"<strong>{_h(gallery.get('expires_on') or 'soon')}</strong>. If there are images or prints you'd like, "
                        "now is the time to order them."),
        fallback_cta_text="View your gallery",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": meta},
        queue_on_failure=True,
        hold_guard={"kind": "photo_gallery", "gallery_id": gallery.get("id"), **({"url": gallery["url"]} if direct else {})},
    ))


async def _photo_gallery_still_shown(gallery_id: Optional[str], url: Optional[str] = None) -> bool:
    """Whether a gallery is still with its customer: published and not past its expiry date.
    `url`: the email carries the gallery's own link, so it must still be that link."""
    g = await _db.photo_galleries.find_one({"id": gallery_id}, {"_id": 0, "status": 1, "expires_on": 1, "url": 1}) if gallery_id else None
    if g is None or g.get("status") != "published":
        return False
    if url and g.get("url") != url:
        return False
    return not (g.get("expires_on") and str(g["expires_on"]) < _ohio_now().date().isoformat())


# ───────────────────────────── one shared gallery for everyone who came to an event
#
# domains/photo_orders/shared_gallery.py decides who is told and that each
# person is told once. This is the one email that carries a gallery's link
# (and PIN): the people at an event mostly have no account to sign in to.
# A private session gallery's link is emailed only to a customer with no portal
# login (see _photo_gallery_cta).

async def send_photo_shared_gallery(person: dict, owner: dict, gallery: dict, *, delivery_key: str, meta: dict) -> bool:
    to_email = (person.get("email") or "").strip()
    if not to_email:
        return False
    first = (person.get("name") or "there").split(" ")[0]
    event_name = owner.get("name") or "our event"
    rows = [("Gallery", gallery.get("title") or f"{event_name} photos")]
    if person.get("pets"):
        rows.append(("Dogs", person["pets"]))
    if gallery.get("gallery_pin"):
        rows.append(("Gallery PIN", gallery["gallery_pin"]))
    if gallery.get("expires_on"):
        rows.append(("Available until", gallery["expires_on"]))
    if gallery.get("message"):
        rows.append(("A note from us", gallery["message"]))
    return bool(await _dispatch(
        slug="photo_shared_gallery", to_email=to_email,
        ctx={"first_name": first, "client_name": person.get("name") or "", "event_name": event_name,
             "gallery_title": gallery.get("title") or "", "expires_on": gallery.get("expires_on") or ""},
        rows=rows, cta_url=gallery.get("url"), show_install=False,
        fallback_subject=f"The photos from {event_name} are ready",
        fallback_title="📸 The event photos are ready!",
        fallback_intro=(f"Hi {_h(first)}, thank you for coming to <strong>{_h(event_name)}</strong>. The photos are edited "
                        "and waiting in the gallery. Have a look, pick your favourites and order any you'd like to keep."),
        fallback_cta_text="View the gallery",
        outbox_key=delivery_key, on_success={"type": "notification_log", "key": delivery_key, "meta": meta},
        queue_on_failure=True, hold_guard={**meta, "kind": "photo_shared_gallery"}))


async def _photo_shared_gallery_still_true(meta: dict) -> bool:
    """A shared gallery's email that waited goes only while the gallery is
    still there, still the same link and PIN (its version), and not past its last day."""
    g = await _db.photo_shared_galleries.find_one({"id": meta.get("gallery_id")}, {"_id": 0, "version": 1, "expires_on": 1})
    if g is None or f"v{int(g.get('version') or 1)}" != meta.get("version"):
        return False
    return not (g.get("expires_on") and str(g["expires_on"]) < _ohio_now().date().isoformat())


# ───────────────────────────── a photography session: booked, coming up, moved, cancelled
#
# domains/photography/session_emails.py decides who gets which and that each
# goes once. `s` is what it worked out about the session for THIS customer:
# their own pets only, and the fee only when they are the one paying it.

PHOTO_SESSION_KINDS = ("photo_session_confirmed", "photo_session_reminder", "photo_session_rescheduled", "photo_session_cancelled")


def _photo_session_rows(s: dict, *, fee: bool = True) -> list:
    rows = [("Session", s.get("service_name") or "Photography session")]
    if s.get("pets"):
        rows.append(("Pets", s["pets"]))
    rows.append(("Date", s.get("date_words") or s.get("date") or ""))
    if s.get("time_words"):
        rows.append(("Time", s["time_words"]))
    if s.get("location"):
        rows.append(("Where", s["location"]))
    if fee and s.get("fee_words"):
        rows.append(("Session fee", s["fee_words"]))
    return rows


def _photo_session_block(title: str, text: str) -> str:
    """One titled paragraph of the studio's own wording (prep, policy), escaped."""
    text = str(text or "").strip()
    if not text:
        return ""
    return (f'<p style="margin:18px 0 4px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#64748b">{_h(title)}</p>'
            f'<p style="margin:0;font-size:15px;line-height:1.6;color:#0f172a">{_h(text).replace(chr(10), "<br/>")}</p>')


def _photo_session_ctx(client: dict, s: dict) -> dict:
    return {"first_name": (client.get("name") or "there").split(" ")[0], "client_name": client.get("name") or "",
            "pet_names": s.get("pets") or "your pet", "session_name": s.get("service_name") or "Photography session",
            "session_date": s.get("date_words") or "", "session_time": s.get("time_words") or "",
            "location": s.get("location") or ""}


async def _send_photo_session(slug: str, client: dict, s: dict, *, delivery_key: str, rows: list, body_html: str = "",
                              extra_ctx: Optional[dict] = None, guard: Optional[dict] = None, **fallback) -> bool:
    to_email = (client.get("email") or "").strip()
    if not to_email:
        return False
    meta = {"kind": slug, "session_key": s.get("session_key"), "client_id": client.get("id"),
            "date": s.get("date"), "time": s.get("time")}
    return bool(await _dispatch(
        slug=slug, to_email=to_email, ctx={**_photo_session_ctx(client, s), **(extra_ctx or {})},
        rows=rows, body_html=body_html, cta_url=_photo_gallery_cta(), show_install=False,
        outbox_key=delivery_key, on_success={"type": "notification_log", "key": delivery_key, "meta": meta},
        queue_on_failure=True, hold_guard=guard or {**meta, "kind": "photo_session"}, **fallback))


async def send_photo_session_confirmed(client: dict, s: dict, *, delivery_key: str) -> bool:
    """The session is really booked: when, where, the fee, how to get ready."""
    c = _photo_session_ctx(client, s)
    body = (_photo_session_block("What the session fee covers", s.get("notice"))
            + _photo_session_block("Getting ready", s.get("prep"))
            + _photo_session_block("If your plans change", s.get("policy"))
            + (_photo_session_block("Your photos", f"Your private gallery is usually ready about {s['gallery_days']} days after your "
                                                   "session. We'll email you as soon as it is.") if s.get("gallery_days") else ""))
    return await _send_photo_session(
        "photo_session_confirmed", client, s, delivery_key=delivery_key, rows=_photo_session_rows(s), body_html=body,
        fallback_subject=f"You're booked: {c['session_name']} on {c['session_date']}",
        fallback_title="📸 Your photo session is booked",
        fallback_intro=(f"Hi {_h(c['first_name'])}, <strong>{_h(c['pet_names'])}</strong>'s {_h(c['session_name'])} is booked for "
                        f"<strong>{_h(c['session_date'])}</strong>" + (f" at <strong>{_h(c['session_time'])}</strong>" if c["session_time"] else "")
                        + ". Everything you need to know is below."),
        fallback_cta_text="View your session")


async def send_photo_session_reminder(client: dict, s: dict, *, delivery_key: str) -> bool:
    """The session is coming up: one reminder for the whole session, with how to get ready."""
    c = _photo_session_ctx(client, s)
    return await _send_photo_session(
        "photo_session_reminder", client, s, delivery_key=delivery_key, rows=_photo_session_rows(s),
        body_html=_photo_session_block("Getting ready", s.get("prep")),
        fallback_subject=f"Reminder: {c['pet_names']}'s photo session is {c['session_date']}",
        fallback_title="⏰ Your photo session is coming up",
        fallback_intro=(f"Hi {_h(c['first_name'])}, a reminder that <strong>{_h(c['pet_names'])}</strong>'s {_h(c['session_name'])} is on "
                        f"<strong>{_h(c['session_date'])}</strong>" + (f" at <strong>{_h(c['session_time'])}</strong>" if c["session_time"] else "")
                        + ". We're looking forward to it."),
        fallback_cta_text="View your session")


async def send_photo_session_rescheduled(client: dict, s: dict, *, delivery_key: str) -> bool:
    """The session has a new day or time. `s["was_words"]` is when it used to be."""
    c = _photo_session_ctx(client, s)
    rows = _photo_session_rows(s, fee=False)
    if s.get("was_words"):
        rows.append(("Was", s["was_words"]))
    return await _send_photo_session(
        "photo_session_rescheduled", client, s, delivery_key=delivery_key, rows=rows,
        body_html=_photo_session_block("Getting ready", s.get("prep")),
        extra_ctx={"previous_time": s.get("was_words") or ""},
        fallback_subject=f"New time for {c['pet_names']}'s photo session: {c['session_date']}",
        fallback_title="📅 Your photo session has a new time",
        fallback_intro=(f"Hi {_h(c['first_name'])}, <strong>{_h(c['pet_names'])}</strong>'s {_h(c['session_name'])} is now on "
                        f"<strong>{_h(c['session_date'])}</strong>" + (f" at <strong>{_h(c['session_time'])}</strong>" if c["session_time"] else "")
                        + ". If that doesn't work for you, just let us know."),
        fallback_cta_text="View your session")


async def send_photo_session_cancelled(client: dict, s: dict, *, delivery_key: str) -> bool:
    """The session is off. `s["refund_words"]` says what happens to the fee (only for whoever paid it)."""
    c = _photo_session_ctx(client, s)
    rows = _photo_session_rows(s, fee=False)
    if s.get("refund_words"):
        rows.append(("Session fee", s["refund_words"]))
    return await _send_photo_session(
        "photo_session_cancelled", client, s, delivery_key=delivery_key, rows=rows,
        extra_ctx={"refund_note": s.get("refund_words") or ""},
        guard={"kind": "photo_session_cancelled", "session_key": s.get("session_key")},
        fallback_subject=f"Cancelled: {c['pet_names']}'s photo session on {c['session_date']}",
        fallback_title="Your photo session was cancelled",
        fallback_intro=(f"Hi {_h(c['first_name'])}, <strong>{_h(c['pet_names'])}</strong>'s {_h(c['session_name'])} on "
                        f"<strong>{_h(c['session_date'])}</strong> has been cancelled. We'd love to see you another time: "
                        "you can book a new session whenever you're ready."),
        fallback_cta_text="Book a new session")


async def _photo_session_rows_now(session_key: Optional[str]) -> list:
    """The session's booking rows as they are right now (a multi-dog session is a group)."""
    if not session_key:
        return []
    return await _db.bookings.find(
        {"service_type": "photography", "$or": [{"id": session_key}, {"group_id": session_key}]},
        {"_id": 0, "status": 1, "date": 1, "time": 1}).to_list(50)


async def _photo_session_email_still_true(meta: dict) -> bool:
    """Checked before a held or queued session email finally goes. "Cancelled"
    goes only while the session is still off. The others go only while it is
    still on at the day and time the email says (so a session moved or
    cancelled while its email waited never gets the stale one)."""
    rows = await _photo_session_rows_now(meta.get("session_key"))
    live = [r for r in rows if (r.get("status") or "") not in ("cancelled", "canceled", "rejected")]
    if meta.get("kind") == "photo_session_cancelled":
        return not live
    return any(r.get("status") == "approved" and r.get("date") == meta.get("date")
               and (r.get("time") or "") == (meta.get("time") or "") for r in live)


async def send_event_photos_ready(to_email: str, event: dict, order: dict, link: str, message: str = "") -> bool:
    """The customer's event photos are edited and ready: one email with the
    download link (and a line about any framed print). Durable via the
    outbox like the other event emails."""
    first = (order.get("primary_contact") or "there").split(" ")[0]
    pkg = order.get("package") or {}
    rows = [("Order #", order.get("order_number") or ""), ("Package", f"{order.get('package_name') or ''}" + (f" × {order.get('qty')}" if int(order.get("qty") or 1) > 1 else ""))]
    if order.get("dogs"):
        rows.append(("Dogs", ", ".join(order["dogs"])))
    if pkg.get("print"):
        rows.append(("Framed print", f"{pkg['print']} — we'll let you know when it's ready to pick up"))
    if message:
        rows.append(("A note from us", message))
    return await _dispatch(
        slug="event_photos_ready",
        to_email=to_email,
        ctx={"first_name": first, "client_name": order.get("primary_contact") or "", "event_name": event.get("name") or "",
             "order_number": order.get("order_number") or "", "package_name": order.get("package_name") or ""},
        rows=rows,
        cta_url=link,
        show_install=False,
        fallback_subject=f"Your {event.get('photos_title') or 'event'} photos are ready",
        fallback_title="📸 Your photos are ready!",
        fallback_intro=(f"Hi {first}, your edited photos from {event.get('name') or 'our event'} are ready. "
                        "Tap the button to download them — and thank you for coming."),
        fallback_cta_text="Download your photos",
        outbox_key=f"event_photos_ready:{order.get('id')}",
        on_success={"type": "notification_log", "key": f"event_photos_ready:{order.get('id')}",
                    "meta": {"kind": "event_photos_ready", "order_id": order.get("id"), "event_id": event.get("id")}},
        queue_on_failure=True,
    )


async def send_shop_order_ready(to_email: str, order: dict, *, client_name: str, lines: list,
                                site: dict, is_guest: bool) -> bool:
    """A Shop order with things to collect is ready at the front desk. Sent
    once, by whoever moves it to ready_for_pickup; durable via the outbox so
    Quiet Hours hold it until morning rather than lose it."""
    oid = order.get("id") or ""
    ref = oid[:8].upper()
    items = ", ".join(f"{int(l.get('quantity') or 1)}× {l.get('name') or 'Item'}" for l in lines)
    city_line = " ".join(x for x in (f"{site['city']}," if site.get("city") else "", site.get("state") or "", site.get("zip") or "") if x)
    address = ", ".join(x for x in (site.get("address_line"), city_line) if x)
    pickup_at = " — ".join(x for x in (site.get("business_name") or "Sit Happens", address) if x)
    rows = [("Order #", ref), ("Items", items), ("Pick up at", pickup_at)]
    if site.get("phone"):
        rows.append(("Questions?", site["phone"]))
    first = (client_name or "").split(" ")[0] or "there"
    return await _dispatch(
        slug="client_shop_order_ready",
        to_email=to_email,
        ctx={"first_name": first, "client_name": client_name or "", "order_number": ref, "items": items,
             "pickup_address": pickup_at, "business_phone": site.get("phone") or ""},
        rows=rows,
        cta_url=(f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL and not is_guest else None),
        show_install=False,
        fallback_subject="Your order is ready for pickup — Order #{{order_number}}",
        fallback_title="🛍️ Your order is ready for pickup",
        fallback_intro=("Hi {{first_name}}, your order <strong>#{{order_number}}</strong> is bagged and waiting for you "
                        "at Sit Happens. Just give your name or order number at the front desk."),
        fallback_cta_text="Open Sit Happens",
        outbox_key=f"shop_order_ready:{oid}",
        on_success={"type": "notification_log", "key": f"shop_order_ready:{oid}",
                    "meta": {"kind": "shop_order_ready", "order_id": oid}},
        queue_on_failure=True,
    )


async def send_shop_cart_recovery(to_email: str, order: dict, *, client_name: str, checkout_url: str) -> bool:
    """A Shop checkout was started and never finished — nudge once, while
    the checkout page is still open (domains.shop.abandon's sweep only
    calls this with time left before Stripe's own ~30-minute page expiry),
    with a direct link straight back to it rather than a dead one or a
    "go re-shop" message.

    Deliberately NOT durable the way most automated emails are: the sweep
    already skips calling this during Quiet Hours (see abandon.py) rather
    than letting it queue, and this passes queue_on_failure=False for the
    same reason — a transient send failure here should just mean no nudge
    this time, never a retry hours later that delivers a checkout link
    Stripe has long since expired."""
    oid = order.get("id") or ""
    ref = oid[:8].upper()
    lines = order.get("lines") or []
    items = ", ".join(f"{int(l.get('quantity') or 1)}× {l.get('name') or 'Item'}" for l in lines)
    first = (client_name or "").split(" ")[0] or "there"
    total = f"{float(order.get('total') or 0):.2f}"
    rows = [("Order #", ref), ("Items", items), ("Total", f"${total}")]
    return await _dispatch(
        slug="client_shop_cart_recovery",
        to_email=to_email,
        ctx={"first_name": first, "order_number": ref, "items": items, "total": total},
        rows=rows,
        cta_url=checkout_url,
        show_install=False,
        fallback_subject="You left something in your cart",
        fallback_title="🛍️ Still want this?",
        fallback_intro=("Hi {{first_name}}, you started checking out at Sit Happens but didn't finish. "
                        "Your cart (<strong>{{items}}</strong>, ${{total}}) is still waiting — pick up right "
                        "where you left off."),
        fallback_cta_text="Finish checking out",
        outbox_key=f"shop_cart_recovery:{oid}",
        on_success={"type": "notification_log", "key": f"shop_cart_recovery:{oid}",
                    "meta": {"kind": "shop_cart_recovery", "order_id": oid}},
        queue_on_failure=False,
    )


async def send_shop_order_shipped(to_email: str, order: dict, *, client_name: str, tracking_number: str | None = None) -> bool:
    """A self-fulfilled Shop order (domains.shop.shipping) has shipped —
    sent once, by whoever presses Mark Shipped. Durable via the outbox so
    Quiet Hours hold it rather than lose it, same as send_shop_order_ready."""
    oid = order.get("id") or ""
    ref = oid[:8].upper()
    lines = order.get("lines") or []
    items = ", ".join(f"{int(l.get('quantity') or 1)}× {l.get('name') or 'Item'}" for l in lines)
    first = (client_name or "").split(" ")[0] or "there"
    rows = [("Order #", ref), ("Items", items)]
    if tracking_number:
        rows.append(("Tracking number", tracking_number))
    return await _dispatch(
        slug="client_shop_order_shipped",
        to_email=to_email,
        ctx={"first_name": first, "order_number": ref, "items": items, "tracking_number": tracking_number or ""},
        rows=rows,
        cta_url=None,
        show_install=False,
        fallback_subject="Your order has shipped — Order #{{order_number}}",
        fallback_title="📦 Your order is on its way",
        fallback_intro="Hi {{first_name}}, your order <strong>#{{order_number}}</strong> has shipped via FedEx.",
        outbox_key=f"shop_order_shipped:{oid}",
        on_success={"type": "notification_log", "key": f"shop_order_shipped:{oid}",
                    "meta": {"kind": "shop_order_shipped", "order_id": oid}},
        queue_on_failure=True,
    )


def _event_when(event: dict) -> tuple:
    """('Saturday, October 24, 2026', '2:00 PM – 5:00 PM') in the business timezone."""
    try:
        tz = ZoneInfo("America/New_York")
        start = datetime.fromisoformat(str(event.get("start_at")).replace("Z", "+00:00")).astimezone(tz)
        day = start.strftime("%A, %B %d, %Y").replace(" 0", " ")
        fmt = lambda d: d.strftime("%I:%M %p").lstrip("0")
        end_raw = event.get("end_at")
        if end_raw:
            end = datetime.fromisoformat(str(end_raw).replace("Z", "+00:00")).astimezone(tz)
            return day, f"{fmt(start)} – {fmt(end)}"
        return day, fmt(start)
    except Exception:
        return str(event.get("start_at") or ""), ""


async def send_event_registration_confirmed(to_email: str, event: dict, registration: dict,
                                            *, outbox_key: str | None = None) -> bool:
    """Short 'you're registered' note for a public event preregistration.
    No portal link and no ticket — the confirmation number is all the door
    needs. Returns whether an email actually went out (False when email is
    not configured), so the page can say so honestly."""
    first = (registration.get("primary_contact") or "there").split(" ")[0]
    day, when = _event_when(event)
    dogs = registration.get("dogs") or []
    adults, children = int(registration.get("adults") or 0), int(registration.get("children") or 0)
    rows = [
        ("Confirmation #", registration.get("confirmation_number") or ""),
        ("Event", event.get("name") or ""),
        ("When", f"{day} · {when}".strip(" ·")),
        ("Where", " ".join(x for x in (event.get("location_name"), event.get("location_address")) if x)),
        ("People", f"{adults} adult{'s' if adults != 1 else ''}, {children} child{'ren' if children != 1 else ''}"),
    ]
    if dogs:
        rows.append(("Dogs", ", ".join(d.get("name", "") for d in dogs)))
    entries = [d for d in dogs if d.get("costume_entered")]
    if entries:
        rows.append(("Costume contest", "; ".join(
            f"{d.get('name', '')} — Contestant #{int(d['contestant_number']):03d}" if d.get("contestant_number") else d.get("name", "")
            for d in entries)))
    else:
        rows.append(("Costume contest", "Not entered (you can still enter at the door)"))
    return await _dispatch(
        slug="event_registration_confirmed",
        to_email=to_email,
        ctx={"first_name": first, "client_name": registration.get("primary_contact") or "", "event_name": event.get("name") or "",
             "event_day": day, "event_time": when, "confirmation_number": registration.get("confirmation_number") or ""},
        rows=rows,
        cta_url=f"{APP_PUBLIC_URL}/events/{event.get('slug')}" if APP_PUBLIC_URL and event.get("slug") else None,
        show_install=False,
        fallback_subject=f"You're registered — {event.get('name') or 'Sit Happens event'}",
        fallback_title="🎃 You're registered!",
        fallback_intro=(
            f"Hi {first}, you're on the list for {event.get('name') or 'our event'} on {day}, {when}. "
            "No ticket needed — just give your name or confirmation number at the check-in table. "
            "Dogs must stay leashed (no retractable leashes)."
        ),
        fallback_cta_text="Event details",
        # A re-send needs its own key: the provider swallows a repeat of the
        # same key for 24h (events_domain re-sends to an already-registered email).
        outbox_key=outbox_key or f"event_registration_confirmed:{registration.get('id')}",
        queue_on_failure=True,
    )


async def send_contact_inquiry_received(to_email: str, client_name: str, dog_name: str) -> None:
    """Short acknowledgement to the person who filled in the questionnaire.
    No portal link — they are not a client yet; the operator replies personally."""
    first = (client_name or "there").split(" ")[0]
    rows = [("Dog", dog_name)] if dog_name else []
    await _dispatch(
        slug="contact_inquiry_received",
        to_email=to_email,
        ctx={"first_name": first, "client_name": client_name or "", "dog_name": dog_name or ""},
        rows=rows,
        show_install=False,
        fallback_subject=f"Got it — we'll be in touch about {dog_name}" if dog_name else "Got it — we'll be in touch",
        fallback_title="🐾 Got it!",
        fallback_intro=(
            f"Hi {first}, thanks for telling us about {dog_name or 'your dog'}. "
            "We read every one of these ourselves and will reach out within one business day."
        ),
    )


GROWTH_FOLLOWUP_SLUGS = {"inquiry": "growth_inquiry_followup", "event": "growth_event_followup"}


async def queue_growth_followup(*, to_email: str, kind: str, first_name: str, dog_name: str = "",
                                event_name: str = "", offer_line: str = "", meet_greet: bool = True,
                                base_url: str = "", unsubscribe: str = "", key: str, meta: dict) -> bool:
    """One follow-up to someone who reached out (an inquiry) or showed up (an
    event, a Photo Special) but has not booked. Marketing email: it carries an
    Unsubscribe link, is queued durably, and waits out Quiet Hours. Whether it
    is still wanted is re-checked right before it goes (_outbox_row_still_wanted)."""
    if not to_email or not unsubscribe:
        return False
    dog = dog_name or "your dog"
    base = (base_url or APP_PUBLIC_URL or "").rstrip("/")
    cta_url = f"{base}/?meet_greet=1" if meet_greet else f"{base}/contact"
    cta_text = "Book a free Meet & Greet" if meet_greet else "Tell us about your dog"
    if kind == "inquiry":
        subject = f"Still thinking about {dog}'s next step?"
        title = f"🐾 Still thinking it over?"
        intro = (f"Hi {first_name}, thanks again for telling us about {dog}. Whenever you're ready, "
                 + ("the easiest next step is a free Meet & Greet: we meet " + dog + ", talk through your goals "
                    "and suggest a plan. No pressure." if meet_greet else "we'd love to hear more about what you're looking for.")
                 + " Questions? Just reply to this email.")
    else:
        subject = f"Thanks for coming to {event_name}!" if event_name else "Thanks for coming by!"
        title = "🐾 Great to meet you!"
        intro = (f"Hi {first_name}, thanks for spending time with us{' at ' + event_name if event_name else ''}. "
                 f"If {dog} had fun, there's plenty more where that came from: daycare, boarding and training. "
                 + ("Start with a free Meet & Greet so we can get to know " + dog + "." if meet_greet else ""))
    offer_html = (f"<p style='margin:0 0 12px;font-size:15px;line-height:1.55;font-weight:700;'>{_h(offer_line)}</p>"
                  if offer_line else "")
    ctx = {"first_name": first_name, "dog_name": dog, "event_name": event_name, "offer_line": offer_line}
    subject, html = await _render(
        slug=GROWTH_FOLLOWUP_SLUGS.get(kind, "growth_event_followup"), ctx=ctx, rows=[],
        cta_url=cta_url, body_html=offer_html, show_install=False,
        fallback_subject=subject, fallback_title=title, fallback_intro=intro, fallback_cta_text=cta_text,
    )
    footer = (f"<div style='margin-top:28px;padding-top:14px;border-top:1px solid #ddd;font-size:11px;color:#777'>"
              f"Marketing email · <a href='{_safe_url(unsubscribe)}' style='color:#777'>Unsubscribe</a></div>")
    html = html.replace("</body>", footer + "</body>") if "</body>" in html else html + footer
    return await _queue_email(
        to_email=to_email, subject=subject, html=html, outbox_key=key,
        on_success={"type": "notification_log", "key": key, "meta": meta},
        attachments=None, error="queued_for_background_send",
        guard={"kind": "marketing", "client_id": meta.get("client_id")} if meta.get("client_id") else None,
    )


# A branded graphic (not a per-dog photo) hosted as a frontend static asset,
# same as the admin-settings logo. Shown whole, never CSS-cropped: Outlook's
# Word rendering engine ignores object-fit, so a crop that depended on it
# would silently break there. Width-only scaling keeps the full card intact
# on every client.
BIRTHDAY_CARD_IMAGE_PATH = "/email/birthday-card.jpg"


async def notify_client_dog_birthday(client: dict, dog: dict, *, delivery_key: str | None = None, delivery_meta: dict | None = None) -> bool:
    """Wish the owner a happy birthday for their dog. Every card carries the
    same branded birthday graphic — no discount code, just a card."""
    to_email = client.get("email", "")
    if not to_email:
        return False
    dog_name = (dog.get("name") or "your pup").strip()
    breed = (dog.get("breed") or "").strip()
    first_name = (client.get("name") or "there").split(" ")[0]
    intro = (
        f"Hi {_h(first_name)} — it's a special day! 🎂<br/><br/>"
        f"All of us at Sit Happens want to wish <strong>{_h(dog_name)}</strong> "
        f"the happiest birthday. Whether it's their 1st or their 15th, every "
        f"birthday with a great pup is one worth celebrating."
    )
    rows = [
        ("Birthday Pup", dog_name + (f" · {breed}" if breed else "")),
        ("From", "The Sit Happens crew 🐾"),
    ]
    # body_html — unlike intro/title, which an admin can override from
    # Settings → Email Templates (see _render) — always reaches the send, so
    # it's the one place a caller can guarantee something shows up no matter
    # how the text above it has been customized. A relative src means
    # nothing inside an email client (no page origin to resolve against), so
    # an unconfigured APP_PUBLIC_URL degrades to no image rather than a
    # broken icon.
    body_html = (
        f'<div style="margin:4px 0 20px 0;">'
        f'<img src="{APP_PUBLIC_URL}{BIRTHDAY_CARD_IMAGE_PATH}" alt="Happy Birthday, {_h(dog_name)}!" '
        f'style="display:block;width:100%;height:auto;border-radius:10px;" />'
        f"</div>"
    ) if APP_PUBLIC_URL else ""
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    return bool(await _dispatch(
        slug="client_dog_birthday",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": dog_name,
            "age": dog.get("age", "") or "",
        },
        rows=rows,
        body_html=body_html,
        cta_url=cta_url,
        fallback_title=f"🎉 Happy birthday, {dog_name}!",
        fallback_intro=intro,
        fallback_subject=f"🎂 Happy birthday, {dog_name}!",
        fallback_cta_text="Open Portal" if cta_url else "",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))


async def notify_client_vaccine_expiring(client: dict, dog: dict, vaccines_expiring: list, *, delivery_key: str | None = None, delivery_meta: dict | None = None) -> bool:
    """Heads-up that one or more of a dog's vaccines expires in ~30 days.
    `vaccines_expiring` is [{"name": "Rabies", "expires_on": "2026-06-15"}, ...]."""
    to_email = client.get("email", "")
    if not to_email or not vaccines_expiring:
        return False
    dog_name = (dog.get("name") or "your dog").strip()
    first_name = (client.get("name") or "there").split(" ")[0]
    list_html = "".join(
        f'<li style="margin:4px 0;color:#0f172a;"><strong>{_h(v["name"])}</strong> — expires {_h(v["expires_on"])}</li>'
        for v in vaccines_expiring
    )
    intro = (
        f"Hi {_h(first_name)}, a quick heads-up — <strong>{_h(dog_name)}</strong>'s "
        f"vaccines are coming up for renewal in the next 30 days. Please book "
        f"your vet visit and upload the updated record through your portal so "
        f"we never have to turn {dog_name} away at drop-off."
        f'<ul style="margin:14px 0 0 18px;padding:0;">{list_html}</ul>'
    )
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    rows = [("Dog", dog_name), ("Renewals due", str(len(vaccines_expiring)))]
    return bool(await _dispatch(
        slug="client_vaccine_expiring",
        to_email=to_email,
        ctx={
            "first_name": first_name,
            "client_name": client.get("name", ""),
            "dog_name": dog_name,
        },
        rows=rows,
        cta_url=cta_url,
        fallback_title=f"📋 Vaccine renewal coming up for {dog_name}",
        fallback_intro=intro,
        fallback_subject=f"📋 {dog_name}: vaccine renewal in 30 days",
        fallback_cta_text="Upload Updated Record" if cta_url else "",
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
    ))



async def notify_admin_pl_report(pdf_bytes: bytes, start_date: str, end_date: str, summary: dict, *, delivery_key: str | None = None, delivery_meta: dict | None = None,
                                 bypass_quiet_hours: bool = False) -> bool:
    """Email the admin a Profit & Loss PDF report as an attachment.
    `summary` is the dict returned by `pl_report.build_pl_data` — used to
    render KPI snapshots in the email body."""
    if not ADMIN_NOTIFICATION_EMAIL:
        logger.warning("ADMIN_NOTIFICATION_EMAIL not set — skipping P&L email")
        return False

    service_income = summary.get("income", {}).get("completed_total", 0)
    retail_income = summary.get("retail", {}).get("total", 0)
    # Step 4B-4 — net income drives the profit stack; gross/refunds shown as
    # their own honest lines. Older snapshots carried net in gross_total.
    income = summary.get("income", {}).get("net_total")
    if income is None:
        income = summary.get("income", {}).get("gross_total") or (service_income + retail_income)
    gross = summary.get("income", {}).get("gross_total") or income
    refunds = summary.get("income", {}).get("refunds_reversals_total", 0)
    expenses = summary.get("expenses", {}).get("total", 0)
    net = summary.get("net", 0)
    net_color = "#16a34a" if net >= 0 else "#dc2626"
    rows = [
        ("Period", f"{start_date} → {end_date}"),
        ("Service income", f"${service_income:,.2f}"),
        ("Retail income", f"${retail_income:,.2f}"),
        ("Gross collected", f"${gross:,.2f}"),
        ("Refunds & reversals", f"${refunds:,.2f}"),
        ("Net income", f"${income:,.2f}"),
        ("Expenses", f"${expenses:,.2f}"),
        ("Net profit", f"${net:,.2f}"),
        ("Completed bookings", str(summary.get("income", {}).get("completed_count", 0))),
    ]
    cta_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None
    period_label = f"{start_date} → {end_date}"
    reg = _registry_get_template("admin_pl_report") or {}
    override = await _get_template_override("admin_pl_report")
    ctx = {
        "period_label": period_label,
        "revenue": f"${income:,.2f}",
        "expenses": f"${expenses:,.2f}",
        "net": f"${net:,.2f}",
    }
    title = _substitute(override.get("title") or reg.get("default_title") or f"📊 P&L Report · {period_label}", ctx, into="text")
    intro = _substitute(override.get("intro_html") or reg.get("default_intro_html") or (
        f"Your monthly Profit & Loss report is attached as a PDF. "
        f"<strong style='color:{net_color}'>Net: ${net:,.2f}</strong> for this period."
    ), ctx, into="html")
    subject = _substitute(override.get("subject") or reg.get("default_subject") or f"📊 P&L Report · {period_label} · Net ${net:,.2f}", ctx, into="text")
    html = _wrap(
        title=title,
        intro=intro,
        rows=rows,
        cta_text="Open Income Dashboard" if cta_url else None,
        cta_url=cta_url + "#income" if cta_url else None,
        show_install=False,
        settings=await _get_email_settings(),
    )

    attachment_name = f"PL_Report_{start_date}_to_{end_date}.pdf"
    return bool(await _send(
        ADMIN_NOTIFICATION_EMAIL,
        subject,
        html,
        attachments=[{"filename": attachment_name, "content": list(pdf_bytes)}],
        outbox_key=delivery_key,
        on_success={"type": "notification_log", "key": delivery_key, "meta": delivery_meta or {}} if delivery_key else None,
        queue_on_failure=bool(delivery_key),
        bypass_quiet_hours=bypass_quiet_hours,
    ))



# Sprint 110di-5 — Broadcast a new portal announcement to every client with
# an email on file. Best-effort, fire-and-forget: failures per-recipient just
# log and move on so one bad address can't choke the whole blast.
async def broadcast_announcement_email(announcement: dict) -> dict:
    """Queue one email per family for a freshly-published portal announcement (audit #88).

    Each family gets its own outbox row, so the broadcast survives a restart and the
    email worker sends it, honouring Quiet Hours and the family's unsubscribe. The
    announcement_broadcasts row counts what really went out: sent, cancelled (the
    announcement was unpublished or expired, or the family unsubscribed first) and
    failed to queue. A family that already has it, or is waiting for it, is skipped,
    so a resumed fan-out never mails anyone twice. Returns `{sent, skipped, queued}`
    so callers can surface a quick summary."""
    ann_id = announcement.get("id") or ""
    if _db is None:
        return {"sent": 0, "skipped": 0, "queued": 0, "reason": "db not bound"}
    title = (announcement.get("title") or "").strip() or "Update from Sit Happens"
    body = (announcement.get("body") or "").strip()
    image = announcement.get("image") or ""
    portal_url = f"{APP_PUBLIC_URL}/" if APP_PUBLIC_URL else None

    # An announcement body is typed as PLAIN TEXT in the admin UI, so it is
    # escaped and then its newlines — and only its newlines — become markup.
    # Uses the shared escaper rather than a hand-rolled one, so there is a
    # single place where "what counts as escaped" is decided.
    body_html_safe = TrustedHtml(_h(body).replace("\n", "<br/>"))
    image_html = (
        f"<div style='margin:12px 0;'><img src='{_safe_url(image)}' alt='' "
        f"style='max-width:100%;border-radius:10px;border:1px solid #e2e8f0;'/></div>"
        if _safe_url(image) else ""
    )
    body_html = (
        f"<div style='font-size:15px;line-height:1.55;color:#0f172a;'>"
        f"{image_html}{_h(body_html_safe)}</div>"
    )

    campaign = f"announcement:{ann_id}"
    families = [c async for c in _db.clients.find(
        {"email": {"$exists": True, "$ne": ""}, "marketing_email_opt_out": {"$ne": True},
         "deleted_at": {"$in": [None, ""]}}, {"_id": 0, "id": 1, "name": 1, "email": 1})]   # never an archived family (audit #36)
    reached = {row["who"] async for row in _db.bulk_email_deliveries.find({"campaign": campaign}, {"_id": 0, "who": 1})}
    prefix = f"announcement:{ann_id}:"
    waiting = {row["key"][len(prefix):] async for row in _db.email_outbox.find(
        {"key": {"$regex": "^" + re.escape(prefix)}}, {"_id": 0, "key": 1})}

    todo: list = []
    skipped = 0
    for c in families:
        addr = (c.get("email") or "").strip()
        who = str(c.get("id") or "")
        if not addr or not who:
            skipped += 1
            continue
        if who in reached or who in waiting:
            skipped += 1
            continue
        todo.append((c, addr, who))

    now = _utc_now_iso()
    await _db.announcement_broadcasts.update_one(
        {"id": ann_id},
        {"$set": {"status": "queueing", "title": title, "updated_at": now},
         "$inc": {"queued_count": len(todo)},
         "$setOnInsert": {"id": ann_id, "announcement_id": ann_id, "sent_count": 0, "cancelled_count": 0,
                          "failed_count": 0, "started_at": now}},
        upsert=True)

    failed = 0
    for n, (c, addr, who) in enumerate(todo, 1):
        try:
            first = (c.get("name") or "there").split(" ")[0]
            subject, html = await _render(
                slug="announcement_broadcast",
                ctx={"first_name": first, "client_name": c.get("name", ""), "title": title},
                rows=[], cta_url=portal_url, body_html=body_html, show_install=True,
                fallback_subject=f"📣 {title}", fallback_title=f"📣 {title}",
                fallback_intro=f"Hi {first} — quick update from the Sit Happens team:",
                fallback_cta_text="Open Portal" if portal_url else "",
            )
            queued = await _queue_email(
                to_email=addr, subject=subject, html=html,
                outbox_key=f"{prefix}{who}",
                on_success={"type": "announcement_sent", "announcement_id": ann_id, "campaign": campaign, "who": who},
                attachments=None, error="queued_for_background_send",
                # Held for Quiet Hours: not if it's unpublished, expired, or they unsubscribe first.
                guard={"kind": "announcement", "announcement_id": ann_id, "client_id": c.get("id")} if ann_id and c.get("id") else None,
            )
            if not queued:
                raise RuntimeError("the email could not be queued")
        except Exception as exc:
            failed += 1
            logger.error("Announcement %s: could not queue the email for %s: %s", ann_id, addr, exc)
        if n % 50 == 0:
            await _db.announcement_broadcasts.update_one({"id": ann_id}, {"$set": {"updated_at": _utc_now_iso()}})

    done = _utc_now_iso()
    update: dict = {"$set": {"status": "queued", "finished_at": done, "updated_at": done}}
    if failed:
        update["$inc"] = {"queued_count": -failed, "failed_count": failed}
    await _db.announcement_broadcasts.update_one({"id": ann_id}, update)
    logger.info("Announcement '%s' broadcast — queued=%s skipped=%s failed=%s", title, len(todo) - failed, skipped, failed)
    return {"sent": 0, "skipped": skipped, "queued": len(todo) - failed, "failed": failed}


async def resume_stalled_broadcasts() -> dict:
    """A fan-out a restart cut short is picked up again (audit #88). A broadcast still
    'queueing' with no progress for ten minutes is run again; families it already
    queued or delivered are skipped, so nothing goes out twice. A broadcast whose
    announcement was unpublished meanwhile is stopped."""
    if _db is None:
        return {"resumed": 0}
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    stalled = [b async for b in _db.announcement_broadcasts.find(
        {"status": "queueing", "updated_at": {"$lt": cutoff}}, {"_id": 0, "announcement_id": 1})]
    resumed = 0
    for b in stalled:
        ann = await _db.announcements.find_one({"id": b["announcement_id"]}, {"_id": 0})
        if ann and ann.get("published", True):
            await broadcast_announcement_email(ann)
            resumed += 1
        else:
            await _db.announcement_broadcasts.update_one({"id": b["announcement_id"]}, {"$set": {"status": "stopped", "updated_at": _utc_now_iso()}})
    return {"resumed": resumed}


async def _mark_campaign_delivered(action: dict, now: str) -> None:
    """A family has this message now: a repeat of the same campaign skips them (audit #40, #88)."""
    if not (action.get("campaign") and action.get("who")):
        return
    marker = f"{action['campaign']}:{action['who']}"
    await _db.bulk_email_deliveries.update_one(
        {"id": marker},
        {"$setOnInsert": {"id": marker, "campaign": action["campaign"], "who": action["who"],
                          "history_id": action.get("history_id"), "sent_at": now}},
        upsert=True)


