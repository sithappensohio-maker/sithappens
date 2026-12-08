"""The studio's standard session types, added in one go when the owner asks.

Nothing here runs by itself. A session type is a real, bookable, priced
thing, so it is created when the owner presses "Add" on the Session Types
screen, never as a side effect of the app starting.

Adding is "only what is missing":

  * a session type the studio already has is left exactly as it is. "Already
    has" means a photography service with the same slug OR the same name
    (ignoring capitals and spaces), offered or not. So a type the owner has
    renamed away and one typed in by hand are both respected;
  * The Sit Pretty Session is not in this list at all: the owner made it by
    hand and it is never created, changed or copied from here;
  * a type the owner later deletes comes back only if they press Add again.

Every value below is only a starting point. Once added, a session type is an
ordinary one: its price, length, extra-pet fee, description, cover picture,
group, place in the group and whether it is offered are all edited on the
Session Types screen like any other.
"""
from __future__ import annotations

import re
import uuid
from typing import Dict, List, Optional

from domains.photography import service_fields

COLOR, ICON = "#f59e0b", "fa-camera-retro"


def _type(name: str, price: float, minutes: int, description: str, *, kind: str, category: str, order: int,
          extra_pet_fee: float = 0.0, max_pets: int = 4, location: str = "", eligibility: str = service_fields.ANYONE) -> dict:
    return {"name": name, "description": description, "base_price": price, "duration_minutes": minutes,
            "photo": {"session_kind": kind, "category": category, "display_order": order, "included_pets": 1,
                      "max_pets": max_pets, "extra_pet_fee": extra_pet_fee, "location": location, "eligibility": eligibility}}


STANDARD: List[dict] = [
    _type("The Top Dog Experience", 90, 60,
          "An extended studio photography experience featuring multiple backdrops, creative lighting, different poses, "
          "and extra time to capture your dog's unique personality.",
          kind="studio", category="studio", order=10, extra_pet_fee=20, location="In-studio"),
    _type("The Unbreakable Bond", 100, 60,
          "Celebrate the connection between you and your four-legged best friend with personalized portraits capturing "
          "the companionship, loyalty, and love you share. Includes up to four people.",
          kind="people", category="studio", order=20, extra_pet_fee=20),
    _type("Paws in the Wild", 100, 60,
          "Explore natural surroundings, beautiful scenery, and adventurous portraits that capture your dog's wild side.",
          kind="outdoor", category="outdoor_action", order=10, extra_pet_fee=20,
          location="Outdoors. Location arranged with the photographer."),
    _type("The Zoomies Session", 85, 45,
          "Sitting still isn't for everyone! Capture your dog running, jumping, playing, catching toys, and showing off "
          "their goofy side.",
          kind="action", category="outdoor_action", order=20, extra_pet_fee=25, location="Indoor or outdoor"),
    _type("Forever Pawprints", 65, 60,
          "A gentle, unhurried photography experience for senior pets and those approaching the end of their journey. "
          "Designed around your pet's comfort, capturing memories you will cherish forever.",
          kind="senior", category="special_memories", order=10, extra_pet_fee=15),
    _type("The Barkday Bash", 75, 30,
          "Celebrate your dog's birthday or Gotcha Day with festive decorations, personalized birthday portraits, and "
          "plenty of personality.",
          kind="birthday", category="special_memories", order=20, extra_pet_fee=15, location="In-studio"),
    _type("The Graduate", 25, 15,
          "Celebrate your dog's training accomplishments with a graduation-themed portrait session.",
          kind="graduation", category="special_memories", order=30, max_pets=1, location="In-studio",
          eligibility=service_fields.GRADUATES),
]


def slug_of(name: str) -> str:
    """The slug POST /services gives a service made by hand with this name."""
    return name.lower().replace(" ", "_")[:40]


def _plain(name: Optional[str]) -> str:
    return re.sub(r"\s+", " ", str(name or "")).strip().lower()


async def _existing(g: dict) -> List[dict]:
    db = g["db"]
    return await db.services.find({"service_type": "photography"}, {"_id": 0, "id": 1, "slug": 1, "name": 1, "active": 1}).to_list(None)


def _match(spec: dict, existing: List[dict]) -> Optional[dict]:
    slug, plain = slug_of(spec["name"]), _plain(spec["name"])
    return next((s for s in existing if s.get("slug") == slug or _plain(s.get("name")) == plain), None)


def _row(spec: dict, found: Optional[dict]) -> dict:
    photo = spec["photo"]
    return {"name": spec["name"], "base_price": float(spec["base_price"]), "duration_minutes": spec["duration_minutes"],
            "extra_pet_fee": float(photo["extra_pet_fee"]), "category": photo["category"],
            "category_label": service_fields.category_label(photo["category"]),
            "have": bool(found), "service_id": (found or {}).get("id")}


async def status(g: dict) -> dict:
    """Which standard session types the studio already has, and which Add would create."""
    existing = await _existing(g)
    rows = [_row(spec, _match(spec, existing)) for spec in STANDARD]
    return {"types": rows, "missing": sum(1 for r in rows if not r["have"])}


async def add_missing(g: dict, user: Optional[dict]) -> dict:
    """Create each standard session type the studio does not have. Never touches one it has."""
    db = g["db"]
    existing = await _existing(g)
    added: List[str] = []
    for spec in STANDARD:
        if _match(spec, existing):
            continue
        # Built through the same models a hand-made session type goes through, so it is checked the same way.
        doc: Dict = g["ServiceIn"](service_type="photography", color=COLOR, icon=ICON, capacity_per_slot=1, **spec).model_dump()
        doc["photo"] = service_fields.clean(doc.pop("photo", None), "photography")
        slug = slug_of(spec["name"])
        doc.update({"id": str(uuid.uuid4()), "slug": slug, "created_at": g["now_iso"](), "is_default": False,
                    "created_from": "photo_standard_types",
                    "created_by": (user or {}).get("name") or (user or {}).get("email") or ""})
        # Keyed on the slug, so two presses at the same moment still make it once.
        made = await db.services.update_one({"service_type": "photography", "slug": slug}, {"$setOnInsert": doc}, upsert=True)
        if made.upserted_id is not None:
            added.append(spec["name"])
            existing.append({"id": doc["id"], "slug": slug, "name": spec["name"], "active": True})
    return {**(await status(g)), "added": added}
