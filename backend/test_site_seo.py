"""The public website's search pages (domains/public_site/seo_pages.py).

Pure functions — no server, no database. What matters:
  * every page names the town, so "dog daycare Warren OH" can match;
  * prices and descriptions are the real ones, never invented;
  * a service that is not offered has no page (and so no sitemap entry);
  * the LocalBusiness data carries only facts Settings actually holds;
  * everything interpolated into HTML is escaped.
"""
import json
import re

from domains.public_site import seo_pages

SITE = {
    "business_name": "Sit Happens Dog Training",
    "tagline": "Dog Training · Daycare & Boarding · Warren, Ohio",
    "phone": "(330) 978-5575",
    "address_line": "137 North St NW", "city": "Warren", "state": "OH", "zip": "44483",
    "service_area": "Warren, Ohio and the surrounding Mahoning Valley",
    "hero_headline": "Dog training for real-life chaos in Warren, Ohio.",
    "hero_subheadline": "We help dogs build better habits.",
    "facebook_url": "https://facebook.com/sithappens", "instagram_url": "",
}
SERVICES = [
    {"id": "d1", "name": "Full Day", "service_type": "daycare", "base_price": 32},
    {"id": "d2", "name": "Half Day", "service_type": "daycare", "base_price": 22.5},
    {"id": "b1", "name": "Standard Night", "service_type": "boarding", "base_price": 45},
]


def _pages(**over):
    kw = dict(site=SITE, services=SERVICES, feature_visibility={}, service_descriptions={},
              photography_page={"headline": "Capture the moments worth keeping."}, meet_greet_enabled=True)
    kw.update(over)
    return {p["path"]: p for p in seo_pages.site_pages(**kw)}


def test_every_service_page_names_the_town():
    pages = _pages()
    assert pages["/daycare"]["title"] == "Dog Daycare in Warren, OH | Sit Happens Dog Training"
    assert pages["/boarding"]["title"] == "Dog Boarding in Warren, OH | Sit Happens Dog Training"
    assert pages["/training"]["title"].startswith("Dog Training in Warren, OH")
    assert pages["/photography"]["title"].startswith("Pet Photography in Warren, OH")


def test_prices_are_the_real_lowest_price():
    pages = _pages()
    assert "Daycare from $22.50 a day." in pages["/daycare"]["description"]
    assert "Boarding from $45 a night." in pages["/boarding"]["description"]
    assert pages["/daycare"]["lines"] == ["Full Day: $32", "Half Day: $22.50"]


def test_no_price_means_no_price_claim():
    pages = _pages(services=[])
    assert "from $" not in pages["/daycare"]["description"]
    assert pages["/daycare"]["lines"] == []


def test_owner_description_wins_over_default():
    pages = _pages(service_descriptions={"daycare": "Big <b>indoor</b> play yard."})
    assert pages["/daycare"]["description"].startswith("Big indoor play yard.")


def test_grooming_page_only_when_grooming_is_offered():
    assert "/grooming" not in _pages()
    groom = SERVICES + [{"id": "g1", "name": "Nail Trim", "service_type": "grooming", "base_price": 15}]
    assert "/grooming" in _pages(services=groom)
    assert "/grooming" not in _pages(services=groom, feature_visibility={"grooming": False})


def test_photography_page_follows_its_switch():
    assert "/photography" not in _pages(feature_visibility={"photography": False})


def test_meet_and_greet_sentence_follows_the_setting():
    assert "free Meet & Greet" in _pages()["/daycare"]["description"]
    assert "Meet & Greet" not in _pages(meet_greet_enabled=False)["/daycare"]["description"]


def test_local_business_holds_only_real_facts():
    hours = {"monday": {"open": "07:00", "close": "18:00"}, "sunday": {"closed": True},
             "tuesday": {"open": "", "close": ""}}
    data = seo_pages.local_business(site=SITE, business_hours=hours, base="https://example.test")
    assert data["@type"] == "LocalBusiness"
    assert data["telephone"] == "(330) 978-5575"
    assert data["address"]["addressLocality"] == "Warren"
    assert data["address"]["postalCode"] == "44483"
    assert data["openingHoursSpecification"] == [
        {"@type": "OpeningHoursSpecification", "dayOfWeek": "Monday", "opens": "07:00", "closes": "18:00"}]
    assert data["sameAs"] == ["https://facebook.com/sithappens"]   # empty instagram left out
    assert "aggregateRating" not in data and "priceRange" not in data


def test_rendered_page_is_escaped_and_carries_jsonld():
    site = {**SITE, "business_name": 'Sit "Happens" <script>'}
    page = {p["path"]: p for p in seo_pages.site_pages(
        site=site, services=SERVICES, feature_visibility={}, service_descriptions={},
        photography_page={}, meet_greet_enabled=True)}["/daycare"]
    doc = seo_pages.render_page(page, site=site, business_hours={}, base="https://example.test")
    assert "<script>" not in doc.split('<script type="application/ld+json">')[0]
    assert '<link rel="canonical" href="https://example.test/daycare">' in doc
    blob = re.search(r'<script type="application/ld\+json">(.*?)</script>', doc).group(1)
    assert json.loads(blob)["@type"] == "LocalBusiness"


def test_event_page_is_a_schema_event():
    ev = {"slug": "puppy-social", "name": "Puppy Social", "description": "<p>Bring your pup.</p>",
          "start_at": "2026-12-20T15:00:00-05:00", "location_name": ""}
    page = seo_pages.event_page(ev, site=SITE, base="https://example.test")
    assert page["path"] == "/events/puppy-social"
    assert page["title"] == "Puppy Social | Sit Happens Dog Training"
    assert page["description"] == "Bring your pup."
    assert page["jsonld"]["@type"] == "Event"
    assert page["jsonld"]["location"]["address"].startswith("137 North St NW")


def test_browser_table_matches_crawler_words():
    pages = seo_pages.site_pages(site=SITE, services=SERVICES, feature_visibility={},
                                 service_descriptions={}, photography_page={}, meet_greet_enabled=True)
    table = seo_pages.meta_for_browser(pages)
    for p in pages:
        assert table[p["path"]] == {"title": p["title"], "description": p["description"]}
