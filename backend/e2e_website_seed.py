"""Seed a disposable database for the public website's browser checks.

Usage (from backend/):

    SIT_HAPPENS_TEST_DB_NAME=sit_happens_test_e2e_website python e2e_website_seed.py

The database name MUST contain "test": ``_test_env`` refuses anything else and
drops it clean first. Builds just what the website shows:

  * the standard daycare ($30/day) and boarding ($50/night) services;
  * business hours Mon–Fri 6 AM–6 PM, weekends closed, and meet & greet
    times every day 9–5 so the form always has open slots;
  * one website photo (a generated picture, no real dog) on the home page's
    hero, published, so the photo proxy and image markup are exercised;
  * a banner on the boarding page.

Nothing here is a real person or a real secret.
"""
import io
import base64
import os
import sys
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("SIT_HAPPENS_TEST_DB_NAME", "sit_happens_test_e2e_website")

import _test_env  # noqa: E402,F401 — must run before `import server`
import server  # noqa: E402
from _test_loop import run  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

from domains.shop import media as shop_media  # noqa: E402
from domains.website import content as website_content  # noqa: E402


def _picture() -> bytes:
    """A warm-toned placeholder picture (1600×1200), generated, not a photo."""
    im = Image.new("RGB", (1600, 1200), (58, 42, 30))
    d = ImageDraw.Draw(im)
    for i in range(0, 1200, 40):
        d.rectangle([0, i, 1600, i + 20], fill=(70 + i // 40, 52, 36))
    d.ellipse([560, 320, 1040, 800], fill=(213, 163, 92))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=85)
    return buf.getvalue()


async def seed():
    db = server.db
    now = server.now_iso()
    for slug, name, price, kind in (("daycare_day", "Daycare (per day)", 30.0, "daycare"),
                                    ("boarding_night", "Boarding (per night)", 50.0, "boarding")):
        await db.services.update_one({"slug": slug}, {"$set": {
            "id": str(uuid.uuid4()), "slug": slug, "name": name, "base_price": price, "service_type": kind,
            "active": True, "is_default": True, "created_at": now}}, upsert=True)

    await server.get_settings()
    business = {d: ({"open": "06:00", "close": "18:00", "closed": False} if d in ("monday", "tuesday", "wednesday", "thursday", "friday")
                    else {"closed": True}) for d in server.DEFAULT_DAYS}
    mg_hours = {d: {"closed": False, "open": "09:00", "close": "17:00"} for d in server.DEFAULT_DAYS}
    await db.settings.update_one({"id": "global"}, {"$set": {
        "business_hours": business,
        "meet_greet": {"enabled": True, "slot_minutes": 30, "min_lead_hours": 0, "max_advance_days": 900, "hours": mg_hours},
    }}, upsert=True)
    if hasattr(server, "invalidate_settings_cache"):
        server.invalidate_settings_cache()

    blob = _picture()
    photo_id = str(uuid.uuid4())
    await db.website_photos.insert_one({
        "id": photo_id, "filename": "placeholder.jpg", "alt": "A placeholder picture in warm browns and gold",
        "caption": "", "decorative": False, "mime": "image/jpeg", "size_bytes": len(blob),
        "derivatives": shop_media.build_derivatives(blob), "uploaded_at": now, "uploaded_by": "e2e-seed"})

    home = website_content.default_page("home")
    home["hero"]["image_id"] = photo_id
    await db.website_pages.insert_one({"key": "home", "draft": home, "published": home, "revision": 1,
                                       "published_version": 1, "published_at": now})
    await db.website_banners.insert_one({
        "id": str(uuid.uuid4()), "message": "Holiday boarding fills fast: book by {{boarding_price}}/night.",
        "link_label": "Ask about dates", "link_href": "action:meet_greet", "tone": "alert",
        "starts_on": None, "ends_on": None, "pages": ["boarding"], "active": True, "created_at": now})
    await db.website_config.update_one({"id": "global"}, {"$set": {"hours_note": "Weekends by appointment"},
                                                           "$inc": {"content_version": 1}}, upsert=True)
    print(f"E2E_WEBSITE_SEED_OK photo={photo_id}")


if __name__ == "__main__":
    # Prove the derivative pipeline accepts the generated picture as a data URL, like an upload would.
    shop_media.decode_data_url("data:image/jpeg;base64," + base64.b64encode(_picture()).decode())
    run(seed())
