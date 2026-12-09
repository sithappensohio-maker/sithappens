"""The Audit Log's names for Photography Studio actions.

The Audit Log records every staff change on its own (server.audit_log_middleware);
this only gives those rows readable names, and one filter group.
"""
from __future__ import annotations

from typing import Optional

PREFIX = "/admin/photography/"

ACTIONS = (
    "photo_session_status_changed", "photo_session_notes_edited", "photo_session_checklist_changed",
    "photo_session_questionnaire_saved", "photo_session_moved",
    "photo_fee_paid", "photo_fee_waived", "photo_fee_given_back", "photo_fee_credit_used",
    "photo_gallery_deadline_changed",
    "photo_gallery_attached", "photo_gallery_edited", "photo_gallery_published", "photo_gallery_unpublished",
    "photo_gallery_removed", "photo_gallery_delivered", "photo_gallery_customer_emailed",
    "photo_external_sale_recorded", "photo_external_sale_edited", "photo_external_sale_deleted",
    "photo_settings_changed", "photo_service_cover_changed", "photo_service_cover_removed",
    "photo_session_types_added",
    "photo_shootproof_connect_started", "photo_shootproof_disconnected", "photo_shootproof_studio_chosen",
    "photo_shootproof_prices_chosen", "photo_gallery_made_in_shootproof", "photo_shootproof_orders_brought_in",
)


def action_for(method: str, path: str) -> Optional[str]:
    """The action name for a change under /admin/photography/, else None."""
    if "/portal/photography/sessions/" in path and path.endswith("/questionnaire"):
        return "photo_session_questionnaire_saved"   # the client's own save
    if PREFIX not in path:
        return None
    tail = path.split(PREFIX, 1)[1].strip("/")
    if tail.startswith("sessions/"):
        if tail.endswith("/fee/pay"):
            return "photo_fee_paid"
        if tail.endswith("/fee/waive"):
            return "photo_fee_waived"
        if tail.endswith("/fee/money-given-back"):
            return "photo_fee_given_back"
        if tail.endswith("/fee/credit"):
            return "photo_fee_credit_used"
        if tail.endswith("/stage"):
            return "photo_session_status_changed"
        if tail.endswith("/move"):
            return "photo_session_moved"
        if tail.endswith("/notes"):
            return "photo_session_notes_edited"
        if tail.endswith("/questionnaire"):
            return "photo_session_questionnaire_saved"
        if tail.endswith("/checklist"):
            return "photo_session_checklist_changed"
        if tail.endswith("/deadline"):
            return "photo_gallery_deadline_changed"
        if tail.endswith("/galleries"):
            return "photo_gallery_attached"
        if tail.endswith("/galleries/shootproof"):
            return "photo_gallery_made_in_shootproof"
    if tail.startswith("client-galleries"):   # a gallery for a customer with no session here
        return "photo_gallery_made_in_shootproof" if tail.endswith("/shootproof") else "photo_gallery_attached"
    if tail.startswith("galleries/"):
        if tail.endswith("/publish"):
            return "photo_gallery_published"
        if tail.endswith("/unpublish"):
            return "photo_gallery_unpublished"
        if tail.endswith("/deliver"):
            return "photo_gallery_delivered"          # published and the customer emailed
        if tail.endswith("/notify"):
            return "photo_gallery_customer_emailed"
        return "photo_gallery_removed" if method == "DELETE" else "photo_gallery_edited"
    if tail == "sales/shootproof":
        return "photo_shootproof_orders_brought_in"
    if tail.startswith("sales"):
        return {"POST": "photo_external_sale_recorded", "DELETE": "photo_external_sale_deleted"}.get(
            method, "photo_external_sale_edited")
    if tail.startswith("services/") and (tail.endswith("/cover") or tail.endswith("/cover/focus")):
        return "photo_service_cover_removed" if method == "DELETE" else "photo_service_cover_changed"
    if tail.startswith("catalog"):
        return "photo_session_types_added"
    if tail.startswith("shootproof"):
        # (Pressing Connect only opens ShootProof's page. Whether it ended up connected is on the Settings screen.)
        return {"shootproof/connect": "photo_shootproof_connect_started", "shootproof/disconnect": "photo_shootproof_disconnected",
                "shootproof/brand": "photo_shootproof_studio_chosen", "shootproof/price-sheet": "photo_shootproof_prices_chosen"}.get(tail)
    if tail.startswith("settings"):
        return "photo_settings_changed"
    return None
