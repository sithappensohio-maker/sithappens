"""The owner's growth switches, stored at settings.growth.

Each follow-up has an on/off switch, how many days to wait, and an optional
offer line the OWNER writes ("Your first daycare day is free"). The app
never invents an offer: with no offer line the email just invites them in.
"""
from __future__ import annotations

from typing import Any, Dict

DEFAULTS: Dict[str, Dict[str, Any]] = {
    "inquiry_followup": {"enabled": True, "days_after": 4, "offer_line": ""},
    "event_followup": {"enabled": True, "days_after": 2, "offer_line": ""},
}

MIN_DAYS, MAX_DAYS = 1, 30
MAX_OFFER = 300


def growth_settings(settings: dict | None) -> Dict[str, Dict[str, Any]]:
    stored = (settings or {}).get("growth") or {}
    out: Dict[str, Dict[str, Any]] = {}
    for key, default in DEFAULTS.items():
        row = {**default, **(stored.get(key) or {})}
        row["enabled"] = bool(row.get("enabled"))
        try:
            row["days_after"] = min(MAX_DAYS, max(MIN_DAYS, int(row.get("days_after"))))
        except (TypeError, ValueError):
            row["days_after"] = default["days_after"]
        row["offer_line"] = str(row.get("offer_line") or "").strip()[:MAX_OFFER]
        out[key] = row
    return out
