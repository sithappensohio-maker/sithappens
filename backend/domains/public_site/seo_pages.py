"""What Google, and a link pasted into a chat, learns about the public website.

The shop already had this (domains/shop/seo.py): real HTML for crawlers, a
sitemap, structured data. The rest of the public website did not. The home
page, Training, Daycare, Boarding, Grooming, Photography, About, Contact and
Events were invisible to the sitemap, carried no description, and told no
search engine where the business is or when it is open. Those are the pages
a stranger searching "dog daycare near me" needs to find.

Everything here is built from facts the app already holds: the business
name, address, phone and hours from Settings, the services and their prices
from the services list, the owner's own service descriptions. Where nobody
has written a description, the text says what the page is, never a claim
invented on the owner's behalf.

The browser half of this (the tab title and the tags Googlebot reads after
JavaScript runs) uses the very same words: `/public/site` hands the page
table below to the website, so the two can never drift apart.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from domains.shop import seo

DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
SCHEMA_DAY = {d: d.capitalize() for d in DAYS}

# Defaults for when the owner has not written their own service description.
# These are the same sentences the homepage already shows in that case.
DEFAULT_COPY = {
    "daycare": "Perfect for socialization, exercise, and burning off extra energy.",
    "boarding": "A safe, comfortable home away from home. All boarding includes supervised daycare play.",
    "grooming": "Straightforward grooming you can book alongside a daycare or boarding stay, or on its own.",
}


def location(site: dict) -> str:
    """'Warren, OH' when the address says so; the service area otherwise."""
    city = seo._text(site.get("city"))
    state = seo._text(site.get("state"))
    if city and state:
        return f"{city}, {state}"
    return city or seo._text(site.get("service_area"))


def _money(value: Any) -> str:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return ""
    return f"${int(v)}" if v.is_integer() else f"${v:.2f}"


def _of_type(services: List[dict], kind: str) -> List[dict]:
    return [s for s in services or [] if s.get("service_type") == kind]


def _lowest(services: List[dict]) -> Optional[float]:
    prices = []
    for s in services:
        try:
            p = float(s.get("base_price") or 0)
        except (TypeError, ValueError):
            continue
        if p > 0:
            prices.append(p)
    return min(prices) if prices else None


def _price_lines(services: List[dict], unit: str = "") -> List[str]:
    out = []
    for s in services:
        name = seo._text(s.get("name"))
        price = _money(s.get("base_price"))
        if name and price and float(s.get("base_price") or 0) > 0:
            out.append(f"{name}: {price}{unit}")
    return out


def _sentence(*parts: str) -> str:
    return " ".join(p.strip() for p in parts if p and p.strip())


def site_pages(*, site: dict, services: List[dict], feature_visibility: dict,
               service_descriptions: dict, photography_page: dict,
               meet_greet_enabled: bool) -> List[Dict[str, Any]]:
    """Every public page worth a search result, in nav order.

    A page whose service is not offered (grooming with no grooming services,
    photography switched off) is left out entirely: it must not be in the
    sitemap, and the website does not link to it.
    """
    name = seo.site_name(site)
    loc = location(site)
    at = f" in {loc}" if loc else ""
    area = seo._text(site.get("service_area")) or loc
    fv = feature_visibility or {}
    descs = service_descriptions or {}
    meet_greet = "Start with a free Meet & Greet." if meet_greet_enabled else ""

    daycare = _of_type(services, "daycare")
    boarding = _of_type(services, "boarding")
    grooming = _of_type(services, "grooming")

    pages: List[Dict[str, Any]] = []

    tagline = seo._text(site.get("tagline"))
    pages.append({
        "path": "/", "key": "home",
        "title": f"{name} | {tagline}" if tagline else f"{name} | Dog Training, Daycare & Boarding{at}",
        "description": seo._clip(seo._text(site.get("hero_subheadline"))
                                 or f"Dog training, daycare and boarding{at}."),
        "heading": seo._text(site.get("hero_headline")) or name,
        "lines": [], "changefreq": "weekly",
    })

    pages.append({
        "path": "/training", "key": "training",
        "title": f"Dog Training{at} | {name}",
        "description": seo._clip(_sentence(
            f"Private lessons, Board & Train and training programs for dogs{' in ' + area if area else ''}.",
            meet_greet)),
        "heading": f"Dog training{at}",
        "lines": [], "changefreq": "weekly",
    })

    low = _lowest(daycare)
    pages.append({
        "path": "/daycare", "key": "daycare",
        "title": f"Dog Daycare{at} | {name}",
        "description": seo._clip(_sentence(
            seo._text(descs.get("daycare")) or DEFAULT_COPY["daycare"],
            f"Daycare from {_money(low)} a day." if low else "",
            meet_greet)),
        "heading": f"Dog daycare{at}",
        "lines": _price_lines(daycare), "changefreq": "weekly",
    })

    low = _lowest(boarding)
    pages.append({
        "path": "/boarding", "key": "boarding",
        "title": f"Dog Boarding{at} | {name}",
        "description": seo._clip(_sentence(
            seo._text(descs.get("boarding")) or DEFAULT_COPY["boarding"],
            f"Boarding from {_money(low)} a night." if low else "",
            meet_greet)),
        "heading": f"Overnight dog boarding{at}",
        "lines": _price_lines(boarding, " a night"), "changefreq": "weekly",
    })

    if fv.get("grooming") is not False and grooming:
        pages.append({
            "path": "/grooming", "key": "grooming",
            "title": f"Dog Grooming{at} | {name}",
            "description": seo._clip(seo._text(descs.get("grooming")) or DEFAULT_COPY["grooming"]),
            "heading": f"Dog grooming{at}",
            "lines": _price_lines(grooming), "changefreq": "weekly",
        })

    if fv.get("photography") is not False:
        headline = seo._text((photography_page or {}).get("headline"))
        pages.append({
            "path": "/photography", "key": "photography",
            "title": f"Pet Photography{at} | {name}",
            "description": seo._clip(_sentence(headline, f"Dog and pet photo sessions with {name}{at}.")),
            "heading": f"Pet photography{at}",
            "lines": [], "changefreq": "weekly",
        })

    pages.append({
        "path": "/about", "key": "about",
        "title": f"About Us | {name}",
        "description": seo._clip(f"Who we are: {name}, dog training, daycare and boarding{' in ' + area if area else ''}."),
        "heading": f"About {name}",
        "lines": [], "changefreq": "monthly",
    })

    phone = seo._text(site.get("phone"))
    address = ", ".join(x for x in (seo._text(site.get("address_line")), loc) if x)
    pages.append({
        "path": "/contact", "key": "contact",
        "title": f"Contact Us | {name}",
        "description": seo._clip(_sentence(
            f"Call {phone}." if phone else "",
            f"Visit us at {address}." if address else "",
            "Or tell us about your dog and we'll get back to you.")),
        "heading": f"Contact {name}",
        "lines": [], "changefreq": "monthly",
    })

    pages.append({
        "path": "/events", "key": "events",
        "title": f"Dog Events{at} | {name}",
        "description": seo._clip(f"Upcoming dog events at {name}{at}."),
        "heading": f"Events at {name}",
        "lines": [], "changefreq": "daily",
    })
    return pages


def opening_hours(business_hours: dict) -> List[Dict[str, Any]]:
    """schema.org OpeningHoursSpecification, one per open day, from real hours only."""
    out = []
    for day in DAYS:
        row = (business_hours or {}).get(day)
        if not isinstance(row, dict) or row.get("closed") or not row.get("open") or not row.get("close"):
            continue
        out.append({"@type": "OpeningHoursSpecification", "dayOfWeek": SCHEMA_DAY[day],
                    "opens": str(row["open"]), "closes": str(row["close"])})
    return out


def local_business(*, site: dict, business_hours: dict, base: str) -> Dict[str, Any]:
    """The facts Google's map results use: who, where, how to reach, when open.

    Only what Settings actually holds. No rating (Google has the real ones),
    no price range, nothing guessed.
    """
    data: Dict[str, Any] = {
        "@context": "https://schema.org",
        "@type": "LocalBusiness",
        "name": seo.site_name(site),
        "url": base or None,
    }
    phone = seo._text(site.get("phone"))
    if phone:
        data["telephone"] = phone
    street = seo._text(site.get("address_line"))
    city = seo._text(site.get("city"))
    if street or city:
        addr = {"@type": "PostalAddress", "addressCountry": "US"}
        for key, field in (("streetAddress", "address_line"), ("addressLocality", "city"),
                           ("addressRegion", "state"), ("postalCode", "zip")):
            value = seo._text(site.get(field))
            if value:
                addr[key] = value
        data["address"] = addr
    area = seo._text(site.get("service_area"))
    if area:
        data["areaServed"] = area
    hours = opening_hours(business_hours)
    if hours:
        data["openingHoursSpecification"] = hours
    same_as = [u for u in (seo._text(site.get("facebook_url")), seo._text(site.get("instagram_url")))
               if u.startswith("http")]
    if same_as:
        data["sameAs"] = same_as
    if base:
        data["image"] = f"{base}/logo.png"
    return {k: v for k, v in data.items() if v not in (None, "", [])}


def event_page(ev: dict, *, site: dict, base: str) -> Dict[str, Any]:
    """One public event, as a page and as a schema.org Event."""
    name = seo.site_name(site)
    title = seo._text(ev.get("name")) or "Event"
    when = str(ev.get("start_at") or "")
    description = seo._clip(seo._text(ev.get("description")) or f"{title} at {name}.")
    url = f"{base}/events/{ev.get('slug')}"
    jsonld: Dict[str, Any] = {
        "@context": "https://schema.org", "@type": "Event",
        "name": title, "description": description, "url": url,
        "eventAttendanceMode": "https://schema.org/OfflineEventAttendanceMode",
        "organizer": {"@type": "Organization", "name": name, "url": base},
    }
    if when:
        jsonld["startDate"] = when
    if ev.get("end_at"):
        jsonld["endDate"] = str(ev["end_at"])
    place = seo._text(ev.get("location_name")) or name
    addr = seo._text(ev.get("location_address")) or ", ".join(
        x for x in (seo._text(site.get("address_line")), location(site)) if x)
    jsonld["location"] = {"@type": "Place", "name": place, **({"address": addr} if addr else {})}
    return {"path": f"/events/{ev.get('slug')}", "title": f"{title} | {name}",
            "description": description, "heading": title, "lines": [], "jsonld": jsonld}


def render_page(page: dict, *, site: dict, business_hours: dict, base: str) -> str:
    """A complete HTML document for a crawler: same words the person sees."""
    jsonld = page.get("jsonld") or local_business(site=site, business_hours=business_hours, base=base)
    lines = [page["description"], *page.get("lines", [])]
    return seo.render_document(
        title=page["title"], description=page["description"],
        canonical=f"{base}{page['path'] if page['path'] != '/' else '/'}",
        image=f"{base}/logo.png" if base else None,
        site=seo.site_name(site), og_type="website", jsonld=jsonld,
        body_heading=page.get("heading") or page["title"], body_lines=lines,
    )


def meta_for_browser(pages: List[dict]) -> Dict[str, Dict[str, str]]:
    """The small table the website needs for its tab titles: path → words."""
    return {p["path"]: {"title": p["title"], "description": p["description"]} for p in pages}
