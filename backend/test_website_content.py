"""The public website's rules that need no database (domains/website).

Pins: business facts come only from settings + the services list (nothing
invented when a price is missing); placeholders fill from those facts and an
unknown one is refused; links are limited to safe schemes; the seeded pages
are valid and never type a price or phone number literally; structured data
carries the real prices and FAQ answers.
"""
import json

import pytest
from pydantic import ValidationError

from domains.website import content, facts, render

SETTINGS = {
    "business_hours": {
        **{d: {"open": "06:00", "close": "18:00", "closed": False}
           for d in ("monday", "tuesday", "wednesday", "thursday", "friday")},
        "saturday": {"closed": True}, "sunday": {"closed": True},
    },
    "booking_rules": {"half_day_pct": 50, "daycare_half_day_max_hours": 5},
    "multi_dog_discount_by_service": {
        "daycare": {"enabled": True, "mode": "percent", "value": 50.0},
        "boarding": {"enabled": True, "mode": "percent", "value": 50.0},
    },
    "meet_greet": {"enabled": True},
}
SITE = {"business_name": "Sit Happens Dog Training", "phone": "(330) 978-5575", "email": "owner@example.com",
        "address_line": "137 North St NW", "city": "Warren", "state": "OH", "zip": "44483",
        "service_area": "Warren, Ohio"}
SERVICES = [
    {"id": "dc", "slug": "daycare_day", "name": "Daycare (per day)", "base_price": 30.0, "service_type": "daycare"},
    {"id": "dc-pack", "slug": "daycare_other", "name": "Daycare (other)", "base_price": 25.0, "service_type": "daycare"},
    {"id": "bd", "slug": "boarding_night", "name": "Boarding (per night)", "base_price": 50.0, "service_type": "boarding"},
]
CONFIG = {"canonical_base_url": "https://www.example-dogs.test", "booking_base_url": "https://app.example-dogs.test",
          "closed_day_label": "By appointment"}


def _facts(**over):
    return facts.build_facts(settings={**SETTINGS, **over.get("settings", {})}, site=SITE,
                             services=over.get("services", SERVICES), config={**CONFIG, **over.get("config", {})})


def test_prices_come_from_the_services_list_and_booking_rules():
    f = _facts()
    assert f["daycare"]["full_day_display"] == "$30"            # the seeded slug wins over a cheaper row
    assert f["daycare"]["half_day_display"] == "$15"            # half_day_pct of the full day
    assert f["boarding"]["nightly_display"] == "$50"
    assert f["additional_dog_discount"] == "50%"
    pinned = _facts(config={"price_services": {"daycare": "dc-pack"}})
    assert pinned["daycare"]["full_day_display"] == "$25"       # the website setting can pin a row


def test_a_missing_price_is_empty_never_invented():
    f = _facts(services=[s for s in SERVICES if s["service_type"] != "boarding"])
    assert f["boarding"]["nightly"] is None and f["boarding"]["nightly_display"] == ""
    missing = set()
    assert facts.fill_tokens("Boarding is {{boarding_price}} a night.", f, missing) == "Boarding is  a night."
    assert missing == {"boarding_price"}


def test_discount_off_or_zero_is_not_shown():
    f = _facts(settings={"multi_dog_discount_by_service": {"daycare": {"enabled": False, "value": 50}}})
    assert f["daycare"]["additional_dog_discount"] is None and f["additional_dog_discount"] is None


def test_hours_group_consecutive_days():
    f = _facts()
    assert f["hours"] == [{"days": "Monday–Friday", "hours": "6 AM–6 PM"},
                          {"days": "Weekends", "hours": "By appointment"}]
    assert f["hours_summary"] == "Monday–Friday: 6 AM–6 PM; Weekends: By appointment"
    assert facts._clock("18:30") == "6:30 PM" and facts._clock("00:00") == "12 AM"


def test_unknown_placeholder_is_refused_on_save():
    page = content.default_page("home")
    page["hero"]["lede"] = "Only {{daycare_prise}} a day!"
    with pytest.raises(ValidationError) as e:
        content.PageContent.model_validate(page)
    assert "daycare_prise" in str(e.value)


@pytest.mark.parametrize("href", ["javascript:alert(1)", "http://insecure.example", "//evil.example",
                                  "data:text/html,hi", "ftp://x", "tel:abc", " "])
def test_unsafe_links_are_refused(href):
    assert content.href_problem(href)


@pytest.mark.parametrize("href", ["https://sithappens.app/daycare", "/dog-boarding", "#faq", "tel:330-978-5575",
                                  "sms:3309785575", "mailto:a@b.co", "book:daycare", "action:meet_greet"])
def test_safe_links_are_allowed(href):
    assert content.href_problem(href) is None


def test_every_seeded_page_is_valid_and_quotes_no_literal_price_or_phone():
    assert set(content.DEFAULT_PAGES) == set(content.PAGES)
    for key in content.PAGES:
        page = content.default_page(key)                  # validates
        text = json.dumps(page)
        assert "$" not in text, f"{key} types a price instead of using a placeholder"
        assert "978-5575" not in text and "3309785575" not in text, f"{key} types the phone number"


def test_text_is_cleaned_but_kept_plain():
    page = content.default_page("about")
    page["sections"][0]["body"] = "  Line one\x07  \r\n\r\n\r\n  <b>Line two</b>  "
    clean = content.PageContent.model_validate(page).model_dump()
    assert clean["sections"][0]["body"] == "Line one\n\n<b>Line two</b>"   # escaped by the website, not stripped


def test_section_ids_must_be_unique_and_pricing_names_a_service():
    page = content.default_page("home")
    page["sections"].append(dict(page["sections"][0]))
    with pytest.raises(ValidationError):
        content.PageContent.model_validate(page)
    page = content.default_page("home")
    page["sections"].append({"id": "p2", "type": "pricing"})
    with pytest.raises(ValidationError):
        content.PageContent.model_validate(page)


def test_resolved_page_fills_facts_buttons_and_structured_data():
    f = _facts()
    out = render.resolve_page(key="daycare", content=content.default_page("daycare"), facts=f, config=CONFIG,
                              photos={})
    assert out["url"] == "https://www.example-dogs.test/dog-daycare"
    assert "$30" in out["description"] and "$15" in out["description"]
    assert out["missing_facts"] == []
    hero_buttons = {b["label"]: b for b in out["hero"]["buttons"]}
    assert hero_buttons["Request a free meet & greet"]["action"] == "meet_greet"
    assert hero_buttons["Book daycare"]["href"] == "https://app.example-dogs.test/portal?book=daycare"
    rates = next(s for s in out["sections"] if s["type"] == "pricing")
    assert [r["price"] for r in rates["pricing"]["rows"]] == ["$30", "$15", "50% off"]
    types = {d["@type"] for d in out["jsonld"]}
    assert {"Service", "FAQPage", "BreadcrumbList"} <= types
    service = next(d for d in out["jsonld"] if d["@type"] == "Service")
    assert [o["price"] for o in service["offers"]] == ["30.00", "15.00"]
    faq = next(d for d in out["jsonld"] if d["@type"] == "FAQPage")
    assert all("{{" not in q["acceptedAnswer"]["text"] for q in faq["mainEntity"])


def test_call_button_uses_the_settings_phone():
    out = render.resolve_page(key="contact", content=content.default_page("contact"), facts=_facts(),
                              config=CONFIG, photos={})
    call = out["hero"]["buttons"][0]
    assert call["label"] == "Call (330) 978-5575" and call["href"] == "tel:3309785575"
    business = next(d for d in out["jsonld"] if d["@type"] == "LocalBusiness")
    assert business["address"]["postalCode"] == "44483"
    assert business["openingHoursSpecification"][0]["opens"] == "06:00"
    assert "image" not in business                       # no invented logo URL


def test_meet_greet_form_disappears_when_the_door_is_closed():
    f = _facts(settings={"meet_greet": {"enabled": False}})
    out = render.resolve_page(key="daycare", content=content.default_page("daycare"), facts=f, config=CONFIG,
                              photos={})
    assert not any(s["type"] == "meet_greet_form" for s in out["sections"])


def test_site_noindex_applies_to_every_page():
    out = render.resolve_page(key="home", content=content.default_page("home"), facts=_facts(),
                              config={**CONFIG, "site_noindex": True}, photos={})
    assert out["noindex"] is True
