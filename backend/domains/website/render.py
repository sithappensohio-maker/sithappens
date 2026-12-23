"""Stored page content + live business facts → what the website prints.

Pure: given a page's saved content, today's facts, the website settings and
the photo records it points at, return the payload the website container
renders. The admin preview runs the very same function on the draft, so a
preview can never differ from what publishing produces.
"""
from __future__ import annotations

import copy
import re
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from domains.public_site import seo_pages
from domains.shop import seo as _shop_seo
from domains.website import content as content_mod
from domains.website import facts as facts_mod

DEFAULT_CANONICAL = "https://www.sithappensohiodogtraining.com"
DEFAULT_BOOKING = "https://sithappens.app"

# book:<service> → path in the client app. One table, so the booking address
# can change (deep links, a new portal route) without editing any page.
# Daycare and boarding open the portal's booking wizard on that service
# (a guest signs in or creates an account first and comes straight back).
BOOKING_PATHS = {
    "daycare": "/portal?book=daycare",
    "boarding": "/portal?book=boarding",
    "training": "/training",
    "photography": "/photography",
}


def resolve_href(href: str, facts: dict, config: dict) -> Dict[str, Optional[str]]:
    """{'href': where the link goes, 'action': a form the site opens instead, or None}."""
    booking = (config.get("booking_base_url") or DEFAULT_BOOKING).rstrip("/")
    if href == "action:meet_greet":
        return {"href": "#meet-greet", "action": "meet_greet"}
    if href == "action:contact":
        return {"href": "/contact#form", "action": "contact"}
    if href == "action:call":
        return {"href": facts.get("phone_href") or "/contact", "action": None}
    if href == "action:text":
        digits = re.sub(r"[^\d+]", "", facts.get("phone") or "")
        return {"href": f"sms:{digits}" if digits else "/contact", "action": None}
    if href == "portal:login":
        return {"href": f"{booking}/login", "action": None}
    if href.startswith("book:"):
        path = BOOKING_PATHS.get(href.split(":", 1)[1], "")
        return {"href": f"{booking}{path}", "action": None}
    return {"href": href, "action": None}


def _photo(photo_id: Optional[str], photos: Dict[str, dict]) -> Optional[Dict[str, Any]]:
    if not photo_id:
        return None
    p = photos.get(photo_id)
    if not p:
        return None
    sizes = {k: {"w": v.get("w"), "h": v.get("h")} for k, v in (p.get("derivatives") or {}).items()}
    return {"id": photo_id, "alt": p.get("alt") or "", "caption": p.get("caption") or "",
            "decorative": bool(p.get("decorative")), "sizes": sizes}


def _text(value: str, facts: dict, missing: set) -> str:
    return facts_mod.fill_tokens(value or "", facts, missing)


def _buttons(buttons: List[dict], facts: dict, config: dict, missing: set) -> List[dict]:
    out = []
    for b in buttons or []:
        r = resolve_href(b.get("href") or "", facts, config)
        out.append({"label": _text(b.get("label"), facts, missing), "style": b.get("style") or "primary", **r})
    return out


def _pricing_block(service: str, facts: dict) -> Dict[str, Any]:
    if service == "daycare":
        d = facts["daycare"]
        rows = []
        if d["full_day_display"]:
            rows.append({"label": "Full-day daycare", "price": d["full_day_display"], "unit": "/ day"})
        if d["half_day_display"]:
            rows.append({"label": f"Half-day daycare ({d['half_day_max_hours']:g} hours or less)",
                         "price": d["half_day_display"], "unit": ""})
        disc = d["additional_dog_discount"]
        if disc:
            rows.append({"label": "Additional dog from the same household",
                         "price": f"{disc['display']} off",
                         "unit": ""})
        return {"service": "daycare", "headline_price": d["full_day_display"], "headline_unit": "/ full day",
                "rows": rows, "available": bool(d["full_day_display"])}
    b = facts["boarding"]
    rows = []
    if b["nightly_display"]:
        rows.append({"label": "Overnight boarding (first dog)", "price": b["nightly_display"], "unit": "/ night"})
    disc = b["additional_dog_discount"]
    if disc:
        rows.append({"label": "Additional dog from the same household", "price": f"{disc['display']} off", "unit": ""})
    return {"service": "boarding", "headline_price": b["nightly_display"], "headline_unit": "/ night",
            "rows": rows, "available": bool(b["nightly_display"])}


def page_url(key: str, config: dict) -> str:
    base = (config.get("canonical_base_url") or DEFAULT_CANONICAL).rstrip("/")
    path = content_mod.PAGES[key]["path"]
    return base + ("/" if path == "/" else path)


def photo_url(photo_id: str, size: str, config: dict) -> str:
    base = (config.get("canonical_base_url") or DEFAULT_CANONICAL).rstrip("/")
    return f"{base}/media/website/{quote(photo_id)}/{quote(size)}"   # the website container proxies this path


def resolve_page(*, key: str, content: Dict[str, Any], facts: dict, config: dict,
                 photos: Dict[str, dict], live: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """The finished page. `live` carries lists the renderer cannot compute
    (training programs, photography session types)."""
    live = live or {}
    missing: set = set()
    c = copy.deepcopy(content)
    hero = c.get("hero") or {}
    out_hero = {
        "eyebrow": _text(hero.get("eyebrow"), facts, missing),
        "heading": _text(hero.get("heading"), facts, missing),
        "lede": _text(hero.get("lede"), facts, missing),
        "note": _text(hero.get("note"), facts, missing),
        "image": _photo(hero.get("image_id"), photos),
        "buttons": _buttons(hero.get("buttons"), facts, config, missing),
    }
    sections = []
    for s in c.get("sections") or []:
        if s.get("hidden"):
            continue
        sec = {
            "id": s["id"], "type": s["type"],
            "eyebrow": _text(s.get("eyebrow"), facts, missing),
            "heading": _text(s.get("heading"), facts, missing),
            "body": _text(s.get("body"), facts, missing),
            "items": [{"title": _text(i.get("title"), facts, missing), "body": _text(i.get("body"), facts, missing)}
                      for i in s.get("items") or []],
            "image": _photo(s.get("image_id"), photos),
            "images": [p for p in (_photo(i, photos) for i in s.get("image_ids") or []) if p],
            "buttons": _buttons(s.get("buttons"), facts, config, missing),
        }
        t = s["type"]
        if t == "pricing":
            sec["pricing"] = _pricing_block(s.get("service") or "daycare", facts)
            if not sec["pricing"]["available"]:
                missing.add(f"{s.get('service')}_price")
        elif t == "hours":
            sec["hours"] = {"lines": facts["hours"], "note": facts["hours_note"]}
        elif t == "contact_details":
            sec["contact"] = {k: facts[k] for k in ("phone", "phone_href", "email", "address", "map_url")}
        elif t == "training_programs":
            sec["programs"] = live.get("training_programs") or []
        elif t == "photography_services":
            sec["services"] = live.get("photography_services") or []
        elif t == "meet_greet_form":
            sec["enabled"] = bool(facts.get("meet_greet_enabled"))
            if not sec["enabled"]:
                continue   # the Meet & Greet door is closed in Settings — no dead form
        sections.append(sec)

    seo = c.get("seo") or {}
    title = _text(seo.get("title"), facts, missing) or f"{content_mod.PAGES[key]['label']} | {facts['business_name']}"
    description = _shop_seo._clip(_text(seo.get("description"), facts, missing) or out_hero["lede"], 165)
    og_id = seo.get("og_image_id") or hero.get("image_id") or config.get("default_og_image_id")
    noindex = bool(seo.get("noindex")) or bool(config.get("site_noindex"))
    url = page_url(key, config)
    payload = {
        "key": key,
        "path": content_mod.PAGES[key]["path"],
        "label": content_mod.PAGES[key]["label"],
        "url": url,
        "title": title,
        "description": description,
        "noindex": noindex,
        "og_image": photo_url(og_id, "zoom", config) if og_id and og_id in photos else None,
        "hero": out_hero,
        "sections": sections,
        "missing_facts": sorted(missing),
    }
    payload["jsonld"] = structured_data(key=key, page=payload, facts=facts, config=config)
    return payload


# --------------------------------------------------------------------------- schema.org

def local_business(facts: dict, config: dict) -> Dict[str, Any]:
    base = (config.get("canonical_base_url") or DEFAULT_CANONICAL).rstrip("/")
    site = {"business_name": facts["business_name"], "phone": facts["phone"],
            **facts["address_parts"], "service_area": facts["service_area"],
            **facts.get("social", {})}
    data = seo_pages.local_business(site=site, business_hours=facts.get("business_hours") or {}, base=base)
    data["@id"] = f"{base}/#business"
    if facts.get("email"):
        data["email"] = facts["email"]
    if facts.get("map_url"):
        data["hasMap"] = facts["map_url"]
    if config.get("default_og_image_id"):
        data["image"] = photo_url(config["default_og_image_id"], "zoom", config)
    else:
        data.pop("image", None)   # no invented /logo.png on a site that may not serve one
    return data


def _offer(name: str, price: Optional[float], unit: str, url: str) -> Dict[str, Any]:
    return {"@type": "Offer", "name": name, "price": f"{price:.2f}", "priceCurrency": "USD",
            "url": url, "priceSpecification": {"@type": "UnitPriceSpecification", "price": f"{price:.2f}",
                                               "priceCurrency": "USD", "unitText": unit}}


def structured_data(*, key: str, page: dict, facts: dict, config: dict) -> List[Dict[str, Any]]:
    base = (config.get("canonical_base_url") or DEFAULT_CANONICAL).rstrip("/")
    out: List[Dict[str, Any]] = []
    if key in ("home", "contact", "about"):
        out.append(local_business(facts, config))
    provider = {"@id": f"{base}/#business"}
    if key == "daycare" and facts["daycare"]["full_day"]:
        offers = [_offer("Full-day dog daycare", facts["daycare"]["full_day"], "day", page["url"])]
        if facts["daycare"]["half_day"]:
            offers.append(_offer("Half-day dog daycare", facts["daycare"]["half_day"], "half day", page["url"]))
        out.append({"@context": "https://schema.org", "@type": "Service", "serviceType": "Dog daycare",
                    "name": page["hero"]["heading"], "url": page["url"], "provider": provider,
                    "areaServed": facts["service_area"] or None, "offers": offers})
    if key == "boarding" and facts["boarding"]["nightly"]:
        out.append({"@context": "https://schema.org", "@type": "Service", "serviceType": "Dog boarding",
                    "name": page["hero"]["heading"], "url": page["url"], "provider": provider,
                    "areaServed": facts["service_area"] or None,
                    "offers": [_offer("Overnight dog boarding", facts["boarding"]["nightly"], "night", page["url"])]})
    if key in ("training", "photography"):
        out.append({"@context": "https://schema.org", "@type": "Service",
                    "serviceType": "Dog training" if key == "training" else "Pet photography",
                    "name": page["hero"]["heading"], "url": page["url"], "provider": provider,
                    "areaServed": facts["service_area"] or None})
    faqs = [i for s in page["sections"] if s["type"] == "faq" for i in s["items"] if i["title"] and i["body"]]
    if faqs:
        out.append({"@context": "https://schema.org", "@type": "FAQPage",
                    "mainEntity": [{"@type": "Question", "name": i["title"],
                                    "acceptedAnswer": {"@type": "Answer", "text": i["body"]}} for i in faqs]})
    if key != "home":
        out.append({"@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": f"{base}/"},
            {"@type": "ListItem", "position": 2, "name": page["label"], "item": page["url"]},
        ]})
    for item in out:
        for k in [k for k, v in item.items() if v in (None, "", [])]:
            item.pop(k)
    return out
