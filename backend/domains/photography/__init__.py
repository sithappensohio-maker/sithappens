"""The Photography Studio.

A photography session is an ordinary booking (`service_type: "photography"`),
so the schedule, the shared time pool, reminders, cancelling and the Register
already handle it. This package adds only what a studio needs on top:

  sessions.py        what happens to a session after it is booked: the
                     production stage (shooting, editing, gallery), the
                     checklist, the photographer's notes, the delivery date.
                     Kept in `photo_sessions`, one row per session, beside the
                     booking rather than on it.
  galleries.py       the link to a customer's private gallery on Pixieset
                     (`photo_galleries`). A link only: photos, proofing and
                     product sales stay on Pixieset.
  providers.py       where a gallery lives. Today that is "a link we were
                     given"; a real Pixieset API would be a second provider.
  external_sales.py  Pixieset orders the owner records by hand
                     (`photo_external_sales`), so they count as income once.
  service_fields.py  the extra fields a photography service carries.
  studio_settings.py Settings -> photography_studio.
  audit.py           the Audit Log's names for the actions above.

One session can be several booking rows: a multi-dog booking is one row per
dog sharing a `group_id`. `sessions.key_of` is the one rule for which rows are
one session.
"""
from pymongo import ASCENDING

COLLECTIONS = ("photo_sessions", "photo_galleries", "photo_external_sales", "photo_service_covers",
               "photo_shared_galleries")   # the one shared gallery of a Photo Special or an event (domains/photo_orders)
EXTERNAL_ORDER_INDEX = "photo_external_order_unique"
EXTERNAL_INCOME_INDEX = "photo_external_income_unique"
SESSION_KEY_INDEX = "photo_session_key_unique"


async def ensure_indexes(db) -> None:
    """Indexes for the three collections above. All three are new, so the
    unique ones can never fail to build against older rows."""
    await db.photo_sessions.create_index("session_key", unique=True, name=SESSION_KEY_INDEX)
    await db.photo_sessions.create_index("stage")
    await db.photo_galleries.create_index("id", unique=True)
    await db.photo_galleries.create_index("session_key")
    await db.photo_galleries.create_index([("client_id", ASCENDING), ("status", ASCENDING)])
    # "Was this customer told their gallery is ready?" reads the email log by gallery.
    await db.notification_log.create_index("gallery_id", sparse=True)
    await db.photo_service_covers.create_index("id", unique=True)
    await db.photo_service_covers.create_index("service_id")
    # One shared gallery per Photo Special or event. A new collection, so the unique index can't fail to build.
    await db.photo_shared_galleries.create_index(
        [("owner_kind", ASCENDING), ("owner_id", ASCENDING)], unique=True, name="photo_shared_gallery_owner_unique")
    await db.photo_external_sales.create_index("id", unique=True)
    # One row per order number: the same Pixieset order can't be counted twice.
    await db.photo_external_sales.create_index(
        [("provider", ASCENDING), ("order_ref_key", ASCENDING)], unique=True, name=EXTERNAL_ORDER_INDEX)
    await db.photo_external_sales.create_index("order_date")
    # One income row per recorded order (external_sales._sync_income). A new field,
    # so no older income row has it and the index can't fail to build.
    await db.retail_sales.create_index(
        "photo_external_sale_id", unique=True, name=EXTERNAL_INCOME_INDEX,
        partialFilterExpression={"photo_external_sale_id": {"$type": "string"}})
