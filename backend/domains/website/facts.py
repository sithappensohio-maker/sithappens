"""Business facts for the public website, read from where the app keeps them.

Nothing in this module stores a price, an hour or an address. It takes the
settings document and the public services list (the same rows a booking is
priced from) and turns them into the small set of facts a marketing page
shows. Change daycare's price in Services and the website follows; there is
no second copy to forget.

Pure functions only — no database — so the rules are testable on their own.
"""
from __future__ import annotations

import re
from typing import Any, Dict, Iterable, List, Optional

from domains.public_site import seo_pages
from domains.shop import seo

DAYS = seo_pages.DAYS
DAY_LABEL = {d: d.capitalize() for d in DAYS}

# Which service row is "the" daycare day or boarding night when there are
# several of that type: the one the website settings pin, else the seeded
# slug, else the lowest positive price (never a pack or an add-on — those are
# already excluded by /public/services).
DEFAULT_SLUGS = {"daycare": "daycare_day", "boarding": "boarding_night"}


def money(value: Any) -> str:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return ""
    if v <= 0:
        return ""
    return f"${int(v)}" if v.is_integer() else f"${v:.2f}"


def _price(row: Optional[dict]) -> Optional[float]:
    if not row:
        return None
    try:
        p = float(row.get("base_price") or 0)
    except (TypeError, ValueError):
        return None
    return p if p > 0 else None


def pick_service(services: Iterable[dict], kind: str, pinned_id: Optional[str] = None) -> Optional[dict]:
    rows = [s for s in services or [] if s.get("service_type") == kind and _price(s)]
    if not rows:
        return None
    if pinned_id:
        hit = next((s for s in rows if s.get("id") == pinned_id), None)
        if hit:
            return hit
    slug = DEFAULT_SLUGS.get(kind)
    hit = next((s for s in rows if slug and s.get("slug") == slug), None)
    return hit or min(rows, key=_price)


def additional_dog_discount(settings: dict, kind: str) -> Optional[Dict[str, Any]]:
    """The household discount the checkout applies to the second and later dog."""
    rule = ((settings or {}).get("multi_dog_discount_by_service") or {}).get(kind) or {}
    if not rule.get("enabled"):
        return None
    try:
        value = float(rule.get("value") or 0)
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    mode = rule.get("mode") or "percent"
    if mode == "percent":
        shown = f"{int(value)}%" if value.is_integer() else f"{value:g}%"
    else:
        shown = money(value)
    return {"mode": mode, "value": value, "display": shown}


def _clock(value: str) -> str:
    """'06:00' → '6 AM', '18:30' → '6:30 PM'."""
    m = re.fullmatch(r"(\d{1,2}):(\d{2})", str(value or "").strip())
    if not m:
        return ""
    h, mins = int(m.group(1)), int(m.group(2))
    suffix = "AM" if h < 12 else "PM"
    h12 = h % 12 or 12
    return f"{h12} {suffix}" if mins == 0 else f"{h12}:{mins:02d} {suffix}"


def _day_text(row: Any) -> str:
    if not isinstance(row, dict) or row.get("closed") or not row.get("open") or not row.get("close"):
        return ""
    o, c = _clock(row["open"]), _clock(row["close"])
    return f"{o}–{c}" if o and c else ""


def hours_lines(business_hours: dict, closed_label: str = "Closed") -> List[Dict[str, str]]:
    """Consecutive days with the same hours grouped: Monday–Friday · 6 AM–6 PM."""
    out: List[Dict[str, str]] = []
    run_start = None
    run_text = None
    prev = None
    for day in DAYS:
        text = _day_text((business_hours or {}).get(day)) or closed_label
        if run_text is None:
            run_start, run_text = day, text
        elif text != run_text:
            out.append(_group(run_start, prev, run_text))
            run_start, run_text = day, text
        prev = day
    if run_text is not None:
        out.append(_group(run_start, prev, run_text))
    return out


def _group(first: str, last: str, text: str) -> Dict[str, str]:
    if first == last:
        days = DAY_LABEL[first]
    elif (first, last) == ("saturday", "sunday"):
        days = "Weekends"
    else:
        days = f"{DAY_LABEL[first]}–{DAY_LABEL[last]}"
    return {"days": days, "hours": text}


def hours_summary(lines: List[Dict[str, str]]) -> str:
    return "; ".join(f"{ln['days']}: {ln['hours']}" for ln in lines)


def build_facts(*, settings: dict, site: dict, services: List[dict], config: dict) -> Dict[str, Any]:
    """Everything a page may quote, with nothing invented.

    A price that cannot be found is None (and its token renders empty and is
    reported to the admin), never a guess."""
    settings = settings or {}
    config = config or {}
    pinned = config.get("price_services") or {}
    rules = settings.get("booking_rules") or {}

    daycare = pick_service(services, "daycare", pinned.get("daycare"))
    boarding = pick_service(services, "boarding", pinned.get("boarding"))
    daycare_price = _price(daycare)
    try:
        half_pct = float(rules.get("half_day_pct", 50))
    except (TypeError, ValueError):
        half_pct = 50.0
    half_price = round(daycare_price * half_pct / 100.0, 2) if daycare_price else None
    try:
        half_hours = float(rules.get("daycare_half_day_max_hours", 5))
    except (TypeError, ValueError):
        half_hours = 5.0

    closed_label = seo._text(config.get("closed_day_label")) or "Closed"
    lines = hours_lines(settings.get("business_hours") or {}, closed_label)
    hours_note = seo._text(config.get("hours_note"))

    address = ", ".join(x for x in (
        seo._text(site.get("address_line")),
        seo_pages.location(site),
    ) if x)
    if site.get("zip"):
        address = f"{address} {seo._text(site.get('zip'))}".strip()

    discount_daycare = additional_dog_discount(settings, "daycare")
    discount_boarding = additional_dog_discount(settings, "boarding")
    shared_discount = None
    if discount_daycare and discount_boarding and discount_daycare["display"] == discount_boarding["display"]:
        shared_discount = discount_daycare["display"]

    return {
        "business_name": seo.site_name(site),
        "phone": seo._text(site.get("phone")),
        "phone_href": "tel:" + re.sub(r"[^\d+]", "", site.get("phone") or "") if site.get("phone") else "",
        "email": seo._text(site.get("email")),
        "address": address,
        "address_parts": {k: seo._text(site.get(k)) for k in ("address_line", "city", "state", "zip")},
        "map_url": seo._text(site.get("map_url")),
        "service_area": seo._text(site.get("service_area")),
        "social": {k: seo._text(site.get(k)) for k in ("facebook_url", "instagram_url") if seo._text(site.get(k))},
        "hours": lines,
        "hours_note": hours_note,
        "hours_summary": hours_summary(lines) + (f". {hours_note}" if hours_note else ""),
        "business_hours": settings.get("business_hours") or {},
        "daycare": {
            "service_id": (daycare or {}).get("id"),
            "full_day": daycare_price,
            "full_day_display": money(daycare_price),
            "half_day": half_price,
            "half_day_display": money(half_price),
            "half_day_max_hours": half_hours,
            "additional_dog_discount": discount_daycare,
        },
        "boarding": {
            "service_id": (boarding or {}).get("id"),
            "nightly": _price(boarding),
            "nightly_display": money(_price(boarding)),
            "additional_dog_discount": discount_boarding,
        },
        "additional_dog_discount": shared_discount,
        "meet_greet_enabled": bool((settings.get("meet_greet") or {}).get("enabled", True)),
    }


# Tokens an editor may put in page text so a price or phone number is never
# typed twice. `{{daycare_price}}` in a sentence becomes "$30" today and "$32"
# the day the service price changes.
TOKENS = {
    "business_name": lambda f: f["business_name"],
    "phone": lambda f: f["phone"],
    "email": lambda f: f["email"],
    "address": lambda f: f["address"],
    "hours": lambda f: f["hours_summary"],
    "service_area": lambda f: f["service_area"],
    "daycare_price": lambda f: f["daycare"]["full_day_display"],
    "daycare_half_day_price": lambda f: f["daycare"]["half_day_display"],
    "daycare_half_day_hours": lambda f: (f"{f['daycare']['half_day_max_hours']:g}"
                                         if f["daycare"]["half_day_max_hours"] else ""),
    "boarding_price": lambda f: f["boarding"]["nightly_display"],
    "additional_dog_discount": lambda f: (f["additional_dog_discount"]
                                          or (f["daycare"]["additional_dog_discount"] or {}).get("display", "")),
    "daycare_additional_dog_discount": lambda f: (f["daycare"]["additional_dog_discount"] or {}).get("display", ""),
    "boarding_additional_dog_discount": lambda f: (f["boarding"]["additional_dog_discount"] or {}).get("display", ""),
}
TOKEN_RE = re.compile(r"\{\{\s*([a-z_]+)\s*\}\}")


def unknown_tokens(text: str) -> List[str]:
    return sorted({t for t in TOKEN_RE.findall(text or "") if t not in TOKENS})


def fill_tokens(text: str, facts: dict, missing: Optional[set] = None) -> str:
    """Replace every known token with today's fact. A fact that is empty is
    recorded in `missing` so the admin preview can say so."""
    if not text or "{{" not in text:
        return text

    def _sub(m):
        name = m.group(1)
        fn = TOKENS.get(name)
        value = fn(facts) if fn else ""
        if not value and missing is not None:
            missing.add(name)
        return value or ""

    return TOKEN_RE.sub(_sub, text)
