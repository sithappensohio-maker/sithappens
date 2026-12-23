"""Page content for the public website: what an editor may write, and the
first version of every page.

Words only. A section that shows prices, hours, programs or the contact form
says *which* live data to show (``pricing``/``hours``/``training_programs``
...) and the renderer fills it from the app's own records. Text fields are
plain text — the website escapes everything it prints — and may use the
tokens in ``facts.TOKENS`` (``{{daycare_price}}``) so a number is never typed
twice.
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

from domains.website import facts as facts_mod

# key → public path. /training, /pet-photography, /about-us and /contact keep
# the addresses the old site already ranks for; daycare and boarding are new.
PAGES: Dict[str, Dict[str, str]] = {
    "home": {"path": "/", "label": "Home"},
    "daycare": {"path": "/dog-daycare", "label": "Dog Daycare"},
    "boarding": {"path": "/dog-boarding", "label": "Overnight Boarding"},
    "training": {"path": "/training", "label": "Dog Training"},
    "photography": {"path": "/pet-photography", "label": "Pet Photography"},
    "about": {"path": "/about-us", "label": "About Us"},
    "contact": {"path": "/contact", "label": "Contact"},
}
PAGE_KEYS = tuple(PAGES)

SECTION_TYPES = (
    "text",               # eyebrow, heading, body
    "features",           # cards: items[title, body]
    "steps",              # numbered: items[title, body]
    "faq",                # items[title=question, body=answer]
    "image_text",         # image beside heading/body
    "gallery",            # image_ids
    "cta",                # call-out band with up to two buttons
    "pricing",            # live: service=daycare|boarding
    "hours",              # live: business hours + note
    "contact_details",    # live: phone, email, address, map
    "training_programs",  # live: publicly visible programs
    "photography_services",  # live: photography session types
    "meet_greet_form",    # the no-account Meet & Greet request
    "contact_form",       # the no-account "tell us about your dog" form
)
LIVE_SERVICES = ("daycare", "boarding")

# Where a button may point. Relative paths stay on the website; `book:` and
# `action:` are resolved by the server so the booking address lives in one
# place (website settings) and can move without editing every page.
INTERNAL_ACTIONS = {
    "action:meet_greet": "Open the free Meet & Greet request",
    "action:contact": "Open the contact form",
    "action:call": "Call the business phone number (from Settings)",
    "action:text": "Text the business phone number (from Settings)",
    "book:daycare": "Book daycare in the client portal",
    "book:boarding": "Book boarding in the client portal",
    "book:training": "Training in the client portal",
    "book:photography": "Photography in the client portal",
    "portal:login": "Client portal sign-in",
}
_HREF_OK = re.compile(r"^(https://[^\s<>\"']+|tel:\+?[\d\-\s().]{7,20}|sms:\+?[\d\-\s().]{7,20}|"
                      r"mailto:[^\s<>\"'@]+@[^\s<>\"'@]+|/(?!/)[^\s<>\"']*|#[A-Za-z][\w-]{0,60})$")


def href_problem(href: str) -> Optional[str]:
    href = (href or "").strip()
    if not href:
        return "A button needs a link."
    if href in INTERNAL_ACTIONS:
        return None
    if not _HREF_OK.match(href):
        return ("Links must start with https://, tel:, sms:, mailto:, / (a page on this site) or #, "
                "or be one of: " + ", ".join(INTERNAL_ACTIONS) + ".")
    return None


_CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _clean(value: Optional[str]) -> str:
    """Plain text: control characters out, each line trimmed, at most one blank line in a row."""
    if not value:
        return ""
    text = _CTRL.sub("", str(value)).replace("\r\n", "\n").replace("\r", "\n")
    lines = [ln.strip() for ln in text.split("\n")]
    out: List[str] = []
    for ln in lines:
        if ln or (out and out[-1]):
            out.append(ln)
    return "\n".join(out).strip()


class _Text(BaseModel):
    """Every free-text field is cleaned and checked for unknown tokens."""

    @model_validator(mode="after")
    def _tokens(self):
        bad: List[str] = []
        for name, value in self:
            if isinstance(value, str):
                bad += facts_mod.unknown_tokens(value)
        if bad:
            raise ValueError("Unknown placeholder(s): " + ", ".join("{{" + b + "}}" for b in sorted(set(bad)))
                             + ". Available: " + ", ".join("{{" + t + "}}" for t in facts_mod.TOKENS) + ".")
        return self


class Button(_Text):
    label: str = Field(min_length=1, max_length=60)
    href: str = Field(min_length=1, max_length=500)
    style: Literal["primary", "secondary"] = "primary"

    @field_validator("label", mode="before")
    @classmethod
    def _c(cls, v):
        return _clean(v)

    @field_validator("href")
    @classmethod
    def _h(cls, v):
        v = (v or "").strip()
        problem = href_problem(v)
        if problem:
            raise ValueError(problem)
        return v


class Item(_Text):
    title: str = Field(default="", max_length=160)
    body: str = Field(default="", max_length=2000)

    @field_validator("title", "body", mode="before")
    @classmethod
    def _c(cls, v):
        return _clean(v)


class Section(_Text):
    id: str = Field(min_length=1, max_length=40, pattern=r"^[a-z0-9][a-z0-9-]*$")
    type: Literal[SECTION_TYPES]
    eyebrow: str = Field(default="", max_length=80)
    heading: str = Field(default="", max_length=160)
    body: str = Field(default="", max_length=4000)
    items: List[Item] = Field(default_factory=list, max_length=16)
    image_id: Optional[str] = Field(default=None, max_length=64)
    image_ids: List[str] = Field(default_factory=list, max_length=24)
    buttons: List[Button] = Field(default_factory=list, max_length=2)
    service: Optional[Literal[LIVE_SERVICES]] = None
    hidden: bool = False

    @field_validator("eyebrow", "heading", "body", mode="before")
    @classmethod
    def _c(cls, v):
        return _clean(v)

    @model_validator(mode="after")
    def _shape(self):
        if self.type == "pricing" and not self.service:
            raise ValueError(f"Section '{self.id}': a pricing section must say which service (daycare or boarding).")
        if self.type == "image_text" and not self.image_id:
            raise ValueError(f"Section '{self.id}': choose a photo for this section.")
        return self


class Hero(_Text):
    eyebrow: str = Field(default="", max_length=80)
    heading: str = Field(min_length=1, max_length=160)
    lede: str = Field(default="", max_length=600)
    image_id: Optional[str] = Field(default=None, max_length=64)
    buttons: List[Button] = Field(default_factory=list, max_length=2)
    note: str = Field(default="", max_length=200)

    @field_validator("eyebrow", "heading", "lede", "note", mode="before")
    @classmethod
    def _c(cls, v):
        return _clean(v)


class PageSeo(_Text):
    # Room for placeholders; the rendered words are clipped for search results.
    title: str = Field(default="", max_length=90)
    description: str = Field(default="", max_length=240)
    og_image_id: Optional[str] = Field(default=None, max_length=64)
    noindex: bool = False

    @field_validator("title", "description", mode="before")
    @classmethod
    def _c(cls, v):
        return _clean(v).replace("\n", " ")


class PageContent(BaseModel):
    hero: Hero
    sections: List[Section] = Field(default_factory=list, max_length=24)
    seo: PageSeo = Field(default_factory=PageSeo)

    @model_validator(mode="after")
    def _unique_ids(self):
        ids = [s.id for s in self.sections]
        dupes = sorted({i for i in ids if ids.count(i) > 1})
        if dupes:
            raise ValueError("Each section needs its own id; repeated: " + ", ".join(dupes) + ".")
        return self

    def image_refs(self) -> List[str]:
        refs = [self.hero.image_id, self.seo.og_image_id]
        for s in self.sections:
            refs.append(s.image_id)
            refs.extend(s.image_ids)
        return [r for r in refs if r]


def all_image_refs(doc: Dict[str, Any]) -> List[str]:
    """Photo ids a stored page (draft or published dict) points at."""
    refs: List[str] = []
    if not isinstance(doc, dict):
        return refs
    hero = doc.get("hero") or {}
    seo = doc.get("seo") or {}
    refs += [hero.get("image_id"), seo.get("og_image_id")]
    for s in doc.get("sections") or []:
        refs.append(s.get("image_id"))
        refs.extend(s.get("image_ids") or [])
    return [r for r in refs if r]


# ---------------------------------------------------------------------------
# First version of every page. Seeded from the Webador redesign kit and the
# app's existing public copy. Nothing here states a fact the app does not
# hold: prices, hours and the discount are tokens, and claims nobody has made
# (ratings, certifications, staff counts) are left out. The boarding pickup
# billing rule is deliberately absent until the owner confirms it.
# ---------------------------------------------------------------------------

def _b(label, href, style="primary"):
    return {"label": label, "href": href, "style": style}


MEET_GREET = _b("Request a free meet & greet", "action:meet_greet")
CALL = _b("Call {{phone}}", "action:call", "secondary")

DEFAULT_PAGES: Dict[str, Dict[str, Any]] = {
    "home": {
        "hero": {
            "eyebrow": "Local dog care · Warren, Ohio",
            "heading": "Dog daycare & boarding in Warren, Ohio.",
            "lede": "Happy dogs. Peace of mind. A day of supervised play or a comfortable place to stay while "
                    "you're away, with professional training here when you need it.",
            "buttons": [_b("Explore daycare", "/dog-daycare"), _b("Explore boarding", "/dog-boarding", "secondary")],
            "note": "New to Sit Happens? Start with a free meet & greet.",
        },
        "sections": [
            {"id": "care-strip", "type": "features", "items": [
                {"title": "Supervised play", "body": "Activity balanced with rest."},
                {"title": "Trainer-led care", "body": "We get to know your dog."},
                {"title": "Photos & report cards", "body": "Stay connected through your client portal."},
            ]},
            {"id": "daycare-price", "type": "pricing", "service": "daycare",
             "eyebrow": "For your workday", "heading": "Dog daycare",
             "body": "Structured play, socialization, supervised exercise and built-in rest time.",
             "buttons": [_b("Learn about daycare", "/dog-daycare")]},
            {"id": "boarding-price", "type": "pricing", "service": "boarding",
             "eyebrow": "For your time away", "heading": "Overnight boarding",
             "body": "A comfortable place to stay, with supervised daycare play included.",
             "buttons": [_b("Learn about boarding", "/dog-boarding")]},
            {"id": "how-it-works", "type": "steps", "eyebrow": "Getting started is easy",
             "heading": "From first hello to first stay.", "items": [
                {"title": "Tell us about your dog", "body": "Request a free meet & greet. No account needed."},
                {"title": "Free meet & greet", "body": "We get to know your dog and discuss their care needs."},
                {"title": "Book through your portal", "body": "Reserve visits and receive photos and report cards in one place."},
            ], "buttons": [MEET_GREET]},
            {"id": "faq", "type": "faq", "heading": "Questions before your first visit?", "items": [
                {"title": "What does a full day of daycare cost?",
                 "body": "Our standard full-day rate for new customers is {{daycare_price}}. Stays of "
                         "{{daycare_half_day_hours}} hours or less are {{daycare_half_day_price}}."},
                {"title": "What is included with overnight boarding?",
                 "body": "Overnight boarding is {{boarding_price}} per night and includes supervised daycare play, "
                         "climate-controlled accommodations, report cards and photos."},
                {"title": "Can I bring more than one dog?",
                 "body": "Yes. Additional dogs from the same household receive a {{additional_dog_discount}} "
                         "discount on standard daycare and boarding rates."},
                {"title": "Where are you located?", "body": "{{address}}. {{hours}}."},
            ]},
            {"id": "closing-cta", "type": "cta", "heading": "Make their next day a great one.",
             "body": "Ask about daycare availability or plan your dog's next overnight stay.",
             "buttons": [MEET_GREET, CALL]},
        ],
        "seo": {"title": "Dog Daycare & Boarding in Warren, OH | Sit Happens",
                "description": "Supervised dog daycare from {{daycare_price}}/day, overnight boarding from "
                               "{{boarding_price}}/night and professional dog training in Warren, Ohio. "
                               "Start with a free meet and greet."},
    },
    "daycare": {
        "hero": {
            "eyebrow": "Daycare in Warren, Ohio",
            "heading": "Dog daycare in Warren, Ohio.",
            "lede": "Give your dog a day worth wagging about: supervised play, exercise and socialization, "
                    "with rest periods and individual attention throughout the day.",
            "buttons": [MEET_GREET, _b("Book daycare", "book:daycare", "secondary")],
        },
        "sections": [
            {"id": "schedule", "type": "text", "eyebrow": "Full day or half day",
             "heading": "Care that works with your schedule.",
             "body": "From a few hours to a full workday, we help your dog enjoy a structured, engaging day. "
                     "Group play is supervised and based on suitability, with built-in rest and digital report "
                     "cards and photos."},
            {"id": "rates", "type": "pricing", "service": "daycare", "eyebrow": "Clear pricing",
             "heading": "Daycare rates", "body": "Standard rates for new customers. Existing clients may have "
                                                 "separate loyalty rates."},
            {"id": "hours", "type": "hours", "heading": "Daycare hours"},
            {"id": "new-clients", "type": "steps", "heading": "New to Sit Happens?",
             "body": "We begin with a free meet & greet so we can get to know your dog.", "items": [
                {"title": "Request a meet & greet", "body": "Tell us about your dog and preferred schedule."},
                {"title": "Meet the team", "body": "Discuss play suitability, vaccination requirements and your dog's needs."},
                {"title": "Reserve your visits", "body": "Use the client portal to book and receive visit updates."},
            ]},
            {"id": "meet-greet", "type": "meet_greet_form", "heading": "Request your free meet & greet"},
            {"id": "faq", "type": "faq", "heading": "Daycare FAQs", "items": [
                {"title": "Is daycare suitable for every dog?",
                 "body": "Not every dog is suited to group play. Your free meet & greet lets us discuss your dog's "
                         "behavior, comfort and care needs."},
                {"title": "What are your hours?", "body": "{{hours}}."},
                {"title": "Can I bring more than one dog?",
                 "body": "Yes. Additional dogs from the same household are {{daycare_additional_dog_discount}} off."},
            ]},
        ],
        "seo": {"title": "Dog Daycare in Warren, OH | Sit Happens Dog Training",
                "description": "Supervised dog daycare in Warren, Ohio. Full day {{daycare_price}}, half day "
                               "{{daycare_half_day_price}}. Free meet & greet for new clients."},
    },
    "boarding": {
        "hero": {
            "eyebrow": "Overnight boarding in Warren, Ohio",
            "heading": "Overnight dog boarding in Warren, Ohio.",
            "lede": "Travel with peace of mind. Climate-controlled accommodations, supervised daycare play and "
                    "photo updates while you're away.",
            "buttons": [MEET_GREET, _b("Book boarding", "book:boarding", "secondary")],
        },
        "sections": [
            {"id": "included", "type": "features", "eyebrow": "What's included",
             "heading": "More than just an overnight stay.", "items": [
                {"title": "Comfortable accommodations", "body": "Climate-controlled boarding spaces for overnight stays."},
                {"title": "Supervised daycare play", "body": "Included in the boarding rate, with suitability discussed at the meet & greet."},
                {"title": "Updates in your portal", "body": "Photos and report cards so you can stay connected."},
            ]},
            {"id": "rates", "type": "pricing", "service": "boarding", "eyebrow": "Simple boarding pricing",
             "heading": "Plan your dog's stay.",
             "body": "Contact us to confirm dates, vaccination requirements and any additional care needs before booking."},
            {"id": "meet-greet", "type": "meet_greet_form", "heading": "Meet us before you travel",
             "body": "First-time guests start with a free meet & greet."},
            {"id": "faq", "type": "faq", "heading": "Boarding FAQs", "items": [
                {"title": "How much does boarding cost?",
                 "body": "The standard rate is {{boarding_price}} per night for the first dog. Additional dogs from "
                         "the same household are {{boarding_additional_dog_discount}} off."},
                {"title": "Is daycare included?",
                 "body": "Yes. Supervised daycare play is included with overnight boarding, with participation based on suitability."},
                {"title": "Do I need to book in advance?",
                 "body": "We recommend checking availability as early as possible, particularly for holidays."},
            ]},
        ],
        "seo": {"title": "Dog Boarding in Warren, OH | Sit Happens Dog Training",
                "description": "Overnight dog boarding in Warren, Ohio, {{boarding_price}}/night with supervised "
                               "daycare play included. Climate-controlled accommodations and photo updates."},
    },
    "training": {
        "hero": {
            "eyebrow": "Professional dog training",
            "heading": "Dog training in Warren, Ohio.",
            "lede": "Puppy foundations, everyday obedience, behavior modification and service dog training, "
                    "built around clear communication and real-world results.",
            "buttons": [MEET_GREET, CALL],
        },
        "sections": [
            {"id": "approach", "type": "features", "heading": "How we train", "items": [
                {"title": "Balanced training", "body": "Clear communication: we reward the behaviors we want and use "
                                                       "fair, appropriate corrections, so dogs understand expectations."},
                {"title": "Real-world results", "body": "Skills are practiced where life happens: at home, on walks, in parks and stores."},
                {"title": "Everything in your pocket", "body": "Book, see report cards and track homework from one portal on your phone."},
            ]},
            {"id": "programs", "type": "training_programs", "heading": "Training programs"},
            {"id": "meet-greet", "type": "meet_greet_form", "heading": "Start with a free meet & greet",
             "body": "We assess your dog's behavior, discuss your goals and recommend a plan. No pressure."},
        ],
        "seo": {"title": "Dog Training in Warren, OH | Obedience, Puppy & Service Dog Training",
                "description": "Puppy training, obedience, behavior modification and service dog training in "
                               "Warren, Ohio. Start with a free meet and greet."},
    },
    "photography": {
        "hero": {
            "eyebrow": "Custom canine portraits",
            "heading": "Pet photography in Warren, Ohio.",
            "lede": "Sessions built for real dogs — goofy, serious, wild and working — with a style that matches "
                    "your dog's personality.",
            "buttons": [_b("Book a photo session", "book:photography"),
                        _b("Ask a question", "action:contact", "secondary")],
        },
        "sections": [
            {"id": "sessions", "type": "photography_services", "heading": "Photo sessions"},
            {"id": "gallery", "type": "gallery", "heading": "Recent work"},
        ],
        "seo": {"title": "Pet Photography in Warren, OH | Sit Happens Dog Training",
                "description": "Dog and pet photography in Warren, Ohio: outdoor sessions, polished portraits, "
                               "action shots and personality photos."},
    },
    "about": {
        "hero": {
            "eyebrow": "About Sit Happens",
            "heading": "Balanced training. Real-world results.",
            "lede": "Based in Warren, Ohio, we help dogs and their owners build better behavior, clearer "
                    "communication and stronger relationships.",
        },
        "sections": [
            {"id": "story", "type": "text", "heading": "A place where your dog is known.",
             "body": "Our daycare and boarding services are built around the same approach as our training: "
                     "clear routines, thoughtful supervision and individualized care."},
            {"id": "dogs", "type": "gallery", "heading": "The dogs of Sit Happens"},
            {"id": "closing-cta", "type": "cta", "heading": "Come meet us.",
             "buttons": [MEET_GREET, _b("Contact us", "/contact", "secondary")]},
        ],
        "seo": {"title": "About Us | Sit Happens Dog Training, Warren, OH",
                "description": "Sit Happens Dog Training in Warren, Ohio: dog training, daycare and boarding "
                               "built on clear routines and individualized care."},
    },
    "contact": {
        "hero": {
            "eyebrow": "Contact",
            "heading": "Contact Sit Happens.",
            "lede": "Call, text or tell us about your dog and we'll get back to you.",
            "buttons": [CALL],
        },
        "sections": [
            {"id": "details", "type": "contact_details", "heading": "Visit or contact us"},
            {"id": "hours", "type": "hours", "heading": "Hours"},
            {"id": "form", "type": "contact_form", "heading": "Tell us about your dog"},
        ],
        "seo": {"title": "Contact | Sit Happens Dog Training, Warren, OH",
                "description": "Contact Sit Happens Dog Training at {{phone}}. {{address}}. Free meet & greet "
                               "for new clients."},
    },
}

# Old Webador addresses → their new home, so links and search rankings carry over.
DEFAULT_REDIRECTS: List[Dict[str, Any]] = [
    {"from": "/the-dogs-of-sit-happens", "to": "/about-us", "permanent": True},
    {"from": "/test", "to": "/", "permanent": True},
    {"from": "/product/*", "to": "https://sithappens.app/shop", "permanent": True},
    {"from": "/account", "to": "https://sithappens.app/login", "permanent": True},
    {"from": "/cart", "to": "https://sithappens.app/shop", "permanent": True},
    {"from": "/daycare", "to": "/dog-daycare", "permanent": True},
    {"from": "/boarding", "to": "/dog-boarding", "permanent": True},
    {"from": "/photography", "to": "/pet-photography", "permanent": True},
    {"from": "/about", "to": "/about-us", "permanent": True},
]


def default_page(key: str) -> Dict[str, Any]:
    """The seeded page, validated through the same model an editor's save is."""
    return PageContent.model_validate(DEFAULT_PAGES[key]).model_dump()
