"""Photography Studio, phase 2: what happens to a photography booking after it is booked.

What these pin:
  * a session's status comes from its booking until staff set a stage, a
    cancelled or missed booking always wins, and a multi-dog group is one session;
  * nothing is written for a session nobody has touched;
  * a gallery link is only accepted on the owner's gallery sites, only its own
    customer ever gets it, and only once it is published and not expired;
  * publishing delivers the session, taking the gallery away steps it back;
  * a Pixieset order is recorded once, and one dated before the app was in
    use is kept but not counted as income;
  * the four permissions are enforced by the server, the gallery link never
    reaches the Audit Log, and the new collections are in the backup;
  * saving a service from a screen that doesn't know the photography fields
    leaves them alone.
"""
import asyncio
import datetime as dt
import uuid

import httpx
import jwt
import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.backup import rules as backup_rules
from domains.photography import audit as photo_audit, external_sales, galleries, providers, sessions, studio_settings

TAG = "TEST_PHOTO_STUDIO"
G = vars(server)
OWNER = {"id": "photo-owner", "name": "Pat Owner", "email": "owner@example.invalid", "role": "admin"}
TODAY = server.business_today()
LINK = "https://sithappens.pixieset.com/bella-studio/"


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    """Leave no services, bookings or clients behind for the files that run after this one."""
    yield
    for coll in ("services", "bookings", "bookings_archive", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))


def _day(offset=0):
    return (TODAY + dt.timedelta(days=offset)).isoformat()


def _client(name="Sarah Jones"):
    doc = {"id": str(uuid.uuid4()), "name": name, "email": f"{uuid.uuid4().hex[:10]}@example.invalid", "tag": TAG}
    run(server.db.clients.insert_one(dict(doc)))
    return doc


def _service(**photo):
    doc = {"id": str(uuid.uuid4()), "slug": f"studio-{uuid.uuid4().hex[:6]}", "name": "Standard Studio Portrait",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "capacity_per_slot": 1,
           "active": True, "tag": TAG}
    if photo:
        doc["photo"] = photo
    run(server.db.services.insert_one(dict(doc)))
    return doc


def _booking(client, dog="Bella", *, day=None, status="approved", service=None, archived=False, **over):
    doc = {"id": str(uuid.uuid4()), "client_id": client["id"], "client_name": client["name"],
           "dog_id": str(uuid.uuid4()), "dog_name": dog, "service_type": "photography",
           "service_id": (service or {}).get("id"), "date": day or _day(3), "time": "10:00",
           "duration_minutes": 30, "status": status, "tag": TAG, **over}
    coll = server.db.bookings_archive if archived else server.db.bookings
    run(coll.insert_one(dict(doc)))
    return doc


def _row(booking):
    return run(server.db.photo_sessions.find_one({"session_key": sessions.key_of(booking)}, {"_id": 0}))


def _refused(code, coro):
    with pytest.raises(HTTPException) as err:
        run(coro)
    assert err.value.status_code == code, err.value.detail
    return str(err.value.detail)


def _gallery(booking, **over):
    return run(galleries.attach(G, booking["id"], {"gallery_link": LINK, **over}, OWNER))


# ------------------------------------------------------------ gallery links

def test_a_gallery_link_must_be_https_and_on_one_of_the_owners_gallery_sites():
    p, allowed = providers.get(), ["pixieset.com", "gallery.sithappens.example"]
    assert p.clean_link(" https://SitHappens.Pixieset.com/bella/?x=1#top ", allowed) == "https://sithappens.pixieset.com/bella/?x=1"
    assert p.clean_link("https://gallery.sithappens.example/bella", allowed) == "https://gallery.sithappens.example/bella"
    for bad in ("http://sithappens.pixieset.com/bella",            # not https
                "https://pixieset.com.evil.example/bella",         # only looks like the site
                "https://evilpixieset.com/bella",
                "https://user:pw@sithappens.pixieset.com/bella",   # sign-in details in the link
                "https://evil.example\\@sithappens.pixieset.com/",
                "https://sithappens.pixieset.com:8443/bella",
                "javascript:alert(1)", "https://203.0.113.9/bella", "", "not a link"):
        with pytest.raises(HTTPException) as err:
            p.clean_link(bad, allowed)
        assert err.value.status_code == 400, bad
    # Nothing can be listed or synced: there is no Pixieset API to do it with.
    assert (p.can_list_galleries, p.can_read_orders) == (False, False)


# ----------------------------------------------------------------- settings

def test_studio_settings_have_defaults_and_keep_the_day_tracking_started():
    first = run(studio_settings.live_config(G))
    assert first["gallery_domains"] == ["shootproof.com", "pixieset.com"] and first["default_delivery_days"] == 14
    assert first["dashboard_url"] == "https://studio.shootproof.com/" and "Gallery made and checked in ShootProof" in first["checklist"]
    assert first["tracking_since"] and first["checklist"]
    saved = run(server.admin_photo_settings_save(server.PhotoStudioSettingsIn(
        dashboard_url="https://galleries.pixieset.com/collections",
        gallery_domains=["https://Gallery.SitHappens.example/abc", "pixieset.com", "pixieset.com"],
        default_delivery_days=10, checklist=["Lights on", "  Lights  on ", "Back up the card"]), OWNER))
    try:
        assert saved["gallery_domains"] == ["gallery.sithappens.example", "pixieset.com", "shootproof.com"], "ShootProof is always accepted"
        assert saved["checklist"] == ["Lights on", "Back up the card"] and saved["default_delivery_days"] == 10
        assert saved["tracking_since"] == first["tracking_since"], "not something a save can move"
        assert run(studio_settings.live_config(G)) == saved
        _refused(400, studio_settings.save(G, {"gallery_domains": ["not a site"]}))
        _refused(400, studio_settings.save(G, {"dashboard_url": "http://galleries.pixieset.com/"}))
    finally:
        run(server.db.settings.update_one({"id": "global"}, {"$set": {studio_settings.KEY: {
            **studio_settings.default_settings(), "tracking_since": first["tracking_since"]}}}))


# ------------------------------------------------------------------- status

def test_status_follows_the_booking_until_staff_set_a_stage():
    b = {"id": "b1", "status": "pending", "date": _day(1)}
    assert sessions.status_of([b], None) == "pending_confirmation"
    assert sessions.status_of([{**b, "status": "approved"}], None) == "confirmed"
    assert sessions.status_of([{**b, "status": "approved", "checked_in_at": "x"}], None) == "checked_in"
    assert sessions.status_of([{**b, "status": "completed"}], None) == "shoot_completed"
    assert sessions.status_of([{**b, "status": "approved"}], {"stage": "editing"}) == "editing"
    # A cancelled or missed booking wins over any stage.
    assert sessions.status_of([{**b, "status": "cancelled"}], {"stage": "editing"}) == "canceled"
    assert sessions.status_of([{**b, "status": "cancelled", "no_show": True}], {"stage": "editing"}) == "no_show"
    # One dog of a group cancelled: the session goes on with the other.
    assert sessions.status_of([{**b, "status": "cancelled"}, {**b, "id": "b2", "status": "approved"}], None) == "confirmed"
    # A shoot finished before production was tracked is done, not "awaiting editing".
    assert sessions.status_of([{**b, "status": "completed", "date": "2026-10-31"}], None, "2026-12-06") == "completed"
    assert [sessions.next_stage(s) for s in ("pending_confirmation", "confirmed", "checked_in", "editing", "completed", "canceled")] == \
        [None, "in_progress", "in_progress", "ready_for_upload", None, None]


def test_a_session_nobody_has_touched_is_shown_without_writing_anything():
    client, svc = _client(), _service(gallery_delivery_days=7)
    b = _booking(client, service=svc, day=_day(5))
    view = run(server.admin_photo_session(b["id"], OWNER))
    assert (view["status"], view["status_label"], view["next_stage"]) == ("confirmed", "Confirmed", "in_progress")
    assert view["service_name"] == "Standard Studio Portrait" and view["pets"][0]["dog_name"] == "Bella"
    assert view["deliver_by"] == _day(12) and view["deliver_by_set"] is False and view["overdue"] is False
    assert [c["done"] for c in view["checklist"]] == [False] * len(view["checklist"]) and view["galleries"] == []
    assert _row(b) is None
    _refused(404, sessions.detail(G, str(uuid.uuid4())))


def test_staff_move_a_session_through_production_and_every_move_is_on_the_timeline():
    client = _client()
    pending = _booking(client, status="pending")
    assert "confirmed" in _refused(409, sessions.set_stage(G, pending["id"], "editing", OWNER))
    b = _booking(client)
    _refused(400, sessions.set_stage(G, b["id"], "developing", OWNER))
    assert run(sessions.set_stage(G, b["id"], "in_progress", OWNER))["status"] == "in_progress"
    view = run(sessions.set_stage(G, b["id"], "editing", OWNER))
    assert (view["status"], view["next_stage"]) == ("editing", "ready_for_upload")
    assert [e["detail"] for e in view["timeline"]] == [{"from": "in_progress", "to": "editing"}, {"from": "confirmed", "to": "in_progress"}]
    assert view["timeline"][0]["by_name"] == "Pat Owner"
    # These two stages are facts about a gallery, so they need one.
    assert "link" in _refused(409, sessions.set_stage(G, b["id"], "gallery_uploaded", OWNER))
    assert "Publish" in _refused(409, sessions.set_stage(G, b["id"], "gallery_delivered", OWNER))
    # Setting the same stage twice is not a second event.
    assert len(run(sessions.set_stage(G, b["id"], "editing", OWNER))["timeline"]) == 2
    # Empty = follow the booking again.
    assert run(sessions.set_stage(G, b["id"], "", OWNER))["status"] == "confirmed"
    run(server.db.bookings.update_one({"id": b["id"]}, {"$set": {"status": "cancelled"}}))
    assert "cancelled" in _refused(409, sessions.set_stage(G, b["id"], "editing", OWNER))


def test_notes_checklist_and_delivery_date():
    client = _client()
    b = _booking(client, day=_day(-20))
    view = run(sessions.save_notes(G, b["id"], "  Nervous at first; loves the squeaky duck.  ", OWNER))
    assert view["notes"] == "Nervous at first; loves the squeaky duck." and view["status"] == "confirmed"
    assert view["overdue"] is False, "not photographed yet, so no gallery is late"
    view = run(sessions.set_stage(G, b["id"], "editing", OWNER))
    assert view["overdue"] is True, "14 days were up and the gallery is not delivered"
    key = view["checklist"][0]["key"]
    ticked = run(sessions.tick(G, b["id"], key, True, OWNER))["checklist"][0]
    assert ticked["done"] is True and ticked["done_by"] == "Pat Owner" and ticked["done_at"]
    assert run(sessions.tick(G, b["id"], key, False, OWNER))["checklist"][0]["done_at"] is None
    _refused(404, sessions.tick(G, b["id"], "no-such-step", True, OWNER))
    moved = run(sessions.set_deadline(G, b["id"], _day(4), OWNER))
    assert (moved["deliver_by"], moved["deliver_by_set"], moved["overdue"]) == (_day(4), True, False)
    assert run(sessions.set_deadline(G, b["id"], "", OWNER))["deliver_by"] == _day(-6)
    _refused(400, sessions.set_deadline(G, b["id"], "next week", OWNER))


def test_a_multi_dog_group_is_one_session_and_an_archived_booking_is_still_found():
    client, group = _client(), str(uuid.uuid4())
    one = _booking(client, "Bella", group_id=group)
    two = _booking(client, "Arlo", group_id=group)
    view = run(sessions.set_stage(G, two["id"], "in_progress", OWNER))
    assert [p["dog_name"] for p in view["pets"]] == ["Arlo", "Bella"] and view["session_key"] == group
    assert run(sessions.detail(G, one["id"]))["status"] == "in_progress", "either dog's booking opens the same session"
    assert run(server.db.photo_sessions.count_documents({"session_key": group})) == 1
    old = _booking(client, "Juno", day=_day(-200), status="completed", archived=True)
    assert run(sessions.detail(G, old["id"]))["pets"][0]["dog_name"] == "Juno"
    listed = run(sessions.listing(G, _day(3), _day(3)))
    assert [s for s in listed if s["session_key"] == group][0]["gallery_count"] == 0
    assert len([s for s in listed if s["session_key"] == group]) == 1


def test_the_production_queues_hold_shoots_whose_gallery_is_not_delivered():
    client = _client()
    since = run(studio_settings.live_config(G))["tracking_since"]
    _booking(client, "Fresh", day=since, status="completed")            # checked out, nobody staged it
    editing = _booking(client, "Editing", day=_day(2))
    waiting = _booking(client, "Waiting", day=_day(2), time="11:00")
    before = _booking(client, "Before", day=(dt.date.fromisoformat(since) - dt.timedelta(days=30)).isoformat(), status="completed")
    _booking(client, "Upcoming", day=_day(9))
    run(sessions.set_stage(G, editing["id"], "editing", OWNER))
    run(sessions.set_stage(G, waiting["id"], "ready_for_upload", OWNER))
    q = run(server.admin_photo_production(OWNER))
    names = lambda rows: {s["pets"][0]["dog_name"] for s in rows}   # noqa: E731
    assert {"Fresh", "Editing"} <= names(q["awaiting_editing"]) and "Waiting" in names(q["awaiting_gallery"])
    everyone = names(q["awaiting_editing"]) | names(q["awaiting_gallery"])
    assert "Before" not in everyone, "finished before production was tracked: delivered the old way"
    assert "Upcoming" not in everyone
    assert run(sessions.detail(G, before["id"]))["status"] == "completed"


# ---------------------------------------------------------------- galleries

def test_a_gallery_is_a_draft_until_published_and_publishing_delivers_the_session():
    client = _client()
    b = _booking(client)
    _refused(400, galleries.attach(G, b["id"], {"gallery_link": "https://example.com/bella"}, OWNER))
    _refused(400, galleries.attach(G, b["id"], {"gallery_link": LINK, "client_id": _client("Someone Else")["id"]}, OWNER))
    pending = _booking(client, status="pending")
    _refused(409, galleries.attach(G, pending["id"], {"gallery_link": LINK}, OWNER))

    gal = _gallery(b, gallery_pin="1234", expires_on=_day(30))
    assert (gal["status"], gal["url"], gal["title"], gal["client_id"]) == ("draft", LINK, "Bella's photos", client["id"])
    assert run(sessions.detail(G, b["id"]))["status"] == "gallery_uploaded"
    assert run(galleries.client_list(G, client["id"])) == [], "a draft is not the customer's yet"

    out = run(server.admin_photo_gallery_publish(gal["id"], OWNER))
    assert out["status"] == "published" and out["delivered_at"] and out["published_by"] == "Pat Owner"
    view = run(sessions.detail(G, b["id"]))
    assert view["status"] == "gallery_delivered" and view["overdue"] is False
    kinds = [e["kind"] for e in view["timeline"]]
    assert kinds == ["gallery_published", "gallery_attached"]
    run(server.admin_photo_gallery_publish(gal["id"], OWNER))   # a second click
    assert len(run(sessions.detail(G, b["id"]))["timeline"]) == 2, "delivered once"

    mine = run(galleries.client_list(G, client["id"]))
    assert len(mine) == 1 and mine[0]["url"] == LINK and mine[0]["gallery_pin"] == "1234"
    assert (mine[0]["status"], mine[0]["pets"], mine[0]["session_date"]) == ("ready", ["Bella"], b["date"])


def test_taking_a_gallery_away_steps_the_session_back():
    client = _client()
    b = _booking(client)
    gal = _gallery(b)
    run(galleries.publish(G, gal["id"], OWNER))
    back = run(server.admin_photo_gallery_unpublish(gal["id"], OWNER))
    assert back["status"] == "draft" and back["delivered_at"], "when it was first delivered is history, and stays"
    assert run(galleries.client_list(G, client["id"])) == []
    assert run(sessions.detail(G, b["id"]))["status"] == "gallery_uploaded"
    assert run(server.admin_photo_gallery_remove(gal["id"], OWNER)) == {"ok": True}
    assert run(sessions.detail(G, b["id"]))["status"] == "ready_for_upload"
    assert run(server.db.deleted_records.find_one({"collection": "photo_galleries", "record_id": gal["id"]}))
    _refused(404, galleries.publish(G, gal["id"], OWNER))


def test_an_expired_gallery_keeps_its_card_but_not_its_link():
    client = _client()
    b = _booking(client)
    gal = _gallery(b, gallery_pin="9876")
    run(galleries.publish(G, gal["id"], OWNER))
    run(galleries.update(G, gal["id"], {"expires_on": _day(-1)}, OWNER))
    card = run(galleries.client_list(G, client["id"]))[0]
    assert (card["status"], card["url"], card["gallery_pin"]) == ("expired", None, "")
    # Editing only what was sent: the link and PIN are still on the record for staff.
    kept = run(galleries.for_session(G, b["id"], with_link=True))[0]
    assert (kept["url"], kept["gallery_pin"], kept["expired"]) == (LINK, "9876", True)
    hidden = run(galleries.for_session(G, b["id"], with_link=False))[0]
    assert "url" not in hidden and "gallery_pin" not in hidden
    draft = _gallery(b, expires_on=_day(-2), title="Old proofs")
    assert "expiry" in _refused(409, galleries.publish(G, draft["id"], OWNER))
    _refused(400, galleries.update(G, draft["id"], {"gallery_link": "https://example.com/x"}, OWNER))


def test_each_family_in_a_shared_session_sees_only_its_own_gallery_and_its_own_dogs():
    ann, bob, group = _client("Ann Lee"), _client("Bob Ray"), str(uuid.uuid4())
    a = _booking(ann, "Daisy", group_id=group)
    _booking(bob, "Rex", group_id=group)
    for_ann = _gallery(a, client_id=ann["id"])
    for_bob = _gallery(a, client_id=bob["id"], gallery_link="https://sithappens.pixieset.com/rex/")
    run(galleries.publish(G, for_ann["id"], OWNER))
    run(galleries.publish(G, for_bob["id"], OWNER))
    anns, bobs = run(galleries.client_list(G, ann["id"])), run(galleries.client_list(G, bob["id"]))
    assert [(x["id"], x["pets"]) for x in anns] == [(for_ann["id"], ["Daisy"])]
    assert [(x["id"], x["pets"], x["url"]) for x in bobs] == [(for_bob["id"], ["Rex"], "https://sithappens.pixieset.com/rex/")]
    assert run(galleries.client_list(G, _client("Nobody")["id"])) == [] and run(galleries.client_list(G, "")) == []
    # A published gallery can't be handed to the other family in one edit.
    _refused(409, galleries.update(G, for_ann["id"], {"client_id": bob["id"]}, OWNER))


# ----------------------------------------------------------- Pixieset sales

def _sale(**over):
    body = {"order_ref": f"PX-{uuid.uuid4().hex[:8]}", "order_date": _day(-1), "gross": 120.0, "discounts": 20.0,
            "sales_tax": 7.25, "costs": 30.0, "fees": 4.5, "refunds": 0.0, **over}
    return run(server.admin_photo_external_sale_create(server.PhotoExternalSaleIn(**body), OWNER))


def test_a_pixieset_order_keeps_gross_income_and_net_proceeds_apart():
    client = _client()
    b = _booking(client)
    sale = _sale(booking_id=b["id"], refunds=10.0)
    assert (sale["income"], sale["customer_paid"], sale["net_proceeds"]) == (90.0, 107.25, 62.75)
    assert sale["counts_as_income"] is True and sale["client_id"] == client["id"] and sale["client_name"] == "Sarah Jones"
    assert sale["session_key"] == b["id"] and sale["source"] == "manual" and "order_ref_key" not in sale
    edited = run(server.admin_photo_external_sale_edit(sale["id"], server.PhotoExternalSaleIn(
        order_ref=sale["order_ref"], order_date=sale["order_date"], gross=200, paid_out_on=_day(0)), OWNER))
    assert (edited["income"], edited["net_proceeds"], edited["paid_out_on"], edited["client_id"]) == (200.0, 200.0, _day(0), None)
    assert run(server.admin_photo_external_sale_delete(sale["id"], OWNER)) == {"ok": True}
    _refused(404, external_sales.remove(G, sale["id"]))
    for bad in ({"order_date": _day(2)}, {"discounts": 500}, {"refunds": 101}, {"client_id": "no-such-client"},
                {"booking_id": str(uuid.uuid4())}):
        with pytest.raises(HTTPException):
            _sale(**bad)


def test_the_same_order_number_is_recorded_once():
    sale = _sale(order_ref="px 10045 a")
    assert "already recorded" in _refused(409, external_sales.create(G, {
        "order_ref": " PX10045A ", "order_date": _day(-3), "gross": 50}, OWNER))
    other = _sale()
    assert "already recorded" in _refused(409, external_sales.update(G, other["id"], {
        "order_ref": "PX 10045 A", "order_date": _day(-3), "gross": 50}, OWNER))
    assert run(server.db.photo_external_sales.count_documents({"order_ref_key": "PX10045A"})) == 1
    # Behind the check: the database itself refuses a second row.
    with pytest.raises(Exception):
        run(server.db.photo_external_sales.insert_one({"id": str(uuid.uuid4()), "provider": "shootproof", "order_ref_key": "PX10045A"}))
    assert sale["order_ref"] == "px 10045 a" and sale["provider"] == "shootproof"
    # The same number on the other gallery site is a different order.
    old = run(external_sales.create(G, {"order_ref": "PX10045A", "order_date": _day(-3), "gross": 50, "provider": "pixieset"}, OWNER))
    assert (old["provider"], old["provider_label"]) == ("pixieset", "Pixieset")
    with pytest.raises(HTTPException) as err:
        run(external_sales.create(G, {"order_ref": "X1", "order_date": _day(-3), "gross": 50, "provider": "somewhere"}, OWNER))
    assert err.value.status_code == 400


def test_the_move_to_shootproof_never_relabels_what_was_already_recorded():
    from domains.photography import providers
    # Which site a gallery is on is read from its link.
    assert providers.for_link("https://sithappens.shootproof.com/gallery/bella").key == "shootproof"
    assert providers.for_link("https://sithappens.pixieset.com/bella/").key == "pixieset"
    assert providers.for_link("https://gallery.sithappens.example/bella").key == "shootproof", "the studio's own address is its current site"
    assert providers.for_link("not a link").key == "shootproof"
    # A row saved before providers were recorded was a Pixieset one, and reads as one.
    assert (providers.label("shootproof"), providers.label("pixieset"), providers.label(None), providers.label("")) == \
        ("ShootProof", "Pixieset", "Pixieset", "Pixieset")
    assert [o["key"] for o in providers.options()] == ["shootproof", "pixieset"]

    # An order recorded on Pixieset keeps saying Pixieset: when it is edited from a screen that
    # says nothing about the site, and in the income row the edit rewrites.
    old = run(external_sales.create(G, {"order_ref": f"{TAG}-old-{uuid.uuid4().hex[:6]}", "order_date": _day(-2), "gross": 80, "provider": "pixieset"}, OWNER))
    edited = run(external_sales.update(G, old["id"], {"order_ref": old["order_ref"], "order_date": _day(-2), "gross": 90}, OWNER))
    assert (edited["provider"], edited["provider_label"], edited["income"]) == ("pixieset", "Pixieset", 90.0)
    row = run(server.db.retail_sales.find_one({external_sales.INCOME_LINK: old["id"]}, {"_id": 0}))
    assert row["description"].startswith("Pixieset order ") and row["category"] == "Pixieset" and row["amount"] == 90.0
    # It can be corrected on purpose.
    moved = run(external_sales.update(G, old["id"], {"order_ref": old["order_ref"], "order_date": _day(-2), "gross": 90, "provider": "shootproof"}, OWNER))
    assert moved["provider"] == "shootproof"
    assert run(server.db.retail_sales.find_one({external_sales.INCOME_LINK: old["id"]}, {"_id": 0}))["description"].startswith("ShootProof order ")

    # Settings saved while the studio was on Pixieset: only what the app itself put there is carried
    # over (the starting shortcut and checklist step), and a ShootProof link is accepted at once.
    was = {"dashboard_url": "https://galleries.pixieset.com/", "gallery_domains": ["pixieset.com"],
           "checklist": ["Lights on", "Gallery made and checked in Pixieset", "Send the Pixieset link by text"]}
    now = studio_settings.config({studio_settings.KEY: was})
    assert now["dashboard_url"] == "https://studio.shootproof.com/"
    assert now["gallery_domains"] == ["pixieset.com", "shootproof.com"]
    assert now["checklist"] == ["Lights on", "Gallery made and checked in ShootProof", "Send the Pixieset link by text"], "the owner's own words are left alone"
    own = studio_settings.config({studio_settings.KEY: {**was, "dashboard_url": "https://sithappens.pixieset.com/dashboard"}})
    assert own["dashboard_url"] == "https://sithappens.pixieset.com/dashboard", "a shortcut the owner typed is theirs"
    link = providers.get().clean_link("https://sithappens.shootproof.com/gallery/1/", now["gallery_domains"])
    assert link == "https://sithappens.shootproof.com/gallery/1/"


def test_an_order_from_before_the_app_was_in_use_is_kept_but_not_counted_as_income():
    prev = run(server.db.settings.find_one({"id": "global"}, {"_id": 0, external_sales.BEFORE_APP_CUTOFF_KEY: 1})) or {}
    run(server.get_settings())
    run(server.db.settings.update_one({"id": "global"}, {"$set": {external_sales.BEFORE_APP_CUTOFF_KEY: _day(-10)}}))
    try:
        early, late = _sale(order_date=_day(-40), gross=80, discounts=0), _sale(order_date=_day(-2), gross=60, discounts=0)
        assert early["counts_as_income"] is False and "bank statements" in early["not_counted_reason"]
        assert late["counts_as_income"] is True and late["not_counted_reason"] == ""
        page = run(server.admin_photo_external_sales(_day(-40), _day(0), OWNER))
        mine = [s for s in page["sales"] if s["id"] in (early["id"], late["id"])]
        totals = external_sales.summarize(mine, page["counted_from"])
        assert (totals["count"], totals["gross"], totals["income"], totals["income_not_counted"], totals["not_counted_count"]) == \
            (2, 140.0, 60.0, 80.0, 1)
        assert totals["awaiting_payout"] == round(early["net_proceeds"] + late["net_proceeds"], 2) and totals["paid_out"] == 0.0
        assert [s["id"] for s in mine] == [late["id"], early["id"]], "newest first"
    finally:
        if external_sales.BEFORE_APP_CUTOFF_KEY in prev:
            run(server.db.settings.update_one({"id": "global"}, {"$set": prev}))
        else:
            run(server.db.settings.update_one({"id": "global"}, {"$unset": {external_sales.BEFORE_APP_CUTOFF_KEY: ""}}))


# -------------------------------------------- permissions, audit, backup

def _user(role, staff_role=None, client_id=None):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": f"{TAG} {staff_role or role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
           "password_hash": "x", "active": True, "token_version": 0}
    if staff_role:
        doc["staff_role"] = staff_role
    if client_id:
        doc["client_id"] = client_id
    run(server.db.users.insert_one(dict(doc)))
    now = dt.datetime.now(dt.timezone.utc)
    doc["_token"] = jwt.encode({"sub": uid, "email": doc["email"], "role": role, "ver": 0, "iat": now,
                                "exp": now + dt.timedelta(hours=2), "type": "access"}, server.JWT_SECRET, algorithm=server.JWT_ALG)
    return doc


def _call(method, path, user=None, json_body=None):
    async def _go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test") as http:
            headers = {"Authorization": f"Bearer {user['_token']}"} if user else {}
            return await http.request(method, f"/api{path}", headers=headers, json=json_body)
    return run(_go())


def test_the_server_decides_who_may_do_what():
    for key in ("photo_sessions", "photo_galleries", "photo_finance", "photo_settings"):
        assert key in server.PERMISSION_KEYS
        assert server.ROLE_PERMISSIONS["manager"][key] is True
        for role in ("trainer", "daycare_staff", "boarding_staff", "front_desk", "read_only"):
            assert server.ROLE_PERMISSIONS[role][key] is False, (role, key)

    ann, bob = _client("Ann Lee"), _client("Bob Ray")
    b = _booking(ann)
    gal = _gallery(b)
    run(galleries.publish(G, gal["id"], OWNER))
    owner, desk = _user("admin"), _user("employee", "front_desk")
    ann_login, bob_login = _user("client", client_id=ann["id"]), _user("client", client_id=bob["id"])
    week = f"?start={_day(0)}&end={_day(7)}"

    # Front desk has none of the four; a client and a stranger never reach staff routes.
    for who, code in ((desk, 403), (ann_login, 403), (None, 401)):
        assert _call("GET", f"/admin/photography/sessions{week}", who).status_code == code
        assert _call("GET", f"/admin/photography/sessions/{b['id']}", who).status_code == code
        assert _call("POST", f"/admin/photography/sessions/{b['id']}/stage", who, {"stage": "editing"}).status_code == code
        assert _call("POST", f"/admin/photography/sessions/{b['id']}/galleries", who, {"gallery_link": LINK}).status_code == code
        assert _call("POST", f"/admin/photography/galleries/{gal['id']}/publish", who).status_code == code
        assert _call("DELETE", f"/admin/photography/galleries/{gal['id']}", who).status_code == code
        assert _call("GET", f"/admin/photography/sales{week}", who).status_code == code
        assert _call("PUT", "/admin/photography/settings", who, {"gallery_domains": ["evil.example"]}).status_code == code

    # Sessions without galleries: the session opens, the link stays out of sight.
    run(server.db.users.update_one({"id": desk["id"]}, {"$set": {"permission_overrides": {"photo_sessions": True}}}))
    server._AUTH_USER_CACHE.clear()
    seen = _call("GET", f"/admin/photography/sessions/{b['id']}", desk)
    assert seen.status_code == 200 and LINK not in seen.text and seen.json()["galleries"][0]["title"] == "Bella's photos"
    assert _call("POST", f"/admin/photography/galleries/{gal['id']}/unpublish", desk).status_code == 403
    assert _call("GET", f"/admin/photography/sales{week}", desk).status_code == 403
    assert _call("PUT", "/admin/photography/settings", desk, {"gallery_domains": ["evil.example"]}).status_code == 403
    assert LINK in _call("GET", f"/admin/photography/sessions/{b['id']}", owner).text

    # A client gets their own galleries and nobody else's; staff are not clients.
    assert [x["id"] for x in _call("GET", "/portal/photography/galleries", ann_login).json()["galleries"]] == [gal["id"]]
    assert _call("GET", "/portal/photography/galleries", bob_login).json() == {"galleries": []}
    assert _call("GET", "/portal/photography/galleries", owner).status_code == 403
    assert _call("GET", "/portal/photography/galleries").status_code == 401


def test_the_audit_log_names_studio_actions_and_never_keeps_a_gallery_link():
    sid, gid = str(uuid.uuid4()), str(uuid.uuid4())
    named = {
        ("POST", f"/api/admin/photography/sessions/{sid}/stage"): "photo_session_status_changed",
        ("POST", f"/api/admin/photography/sessions/{sid}/move"): "photo_session_moved",
        ("PUT", f"/api/admin/photography/sessions/{sid}/notes"): "photo_session_notes_edited",
        ("PUT", f"/api/admin/photography/sessions/{sid}/questionnaire"): "photo_session_questionnaire_saved",
        ("POST", f"/api/admin/photography/sessions/{sid}/fee/pay"): "photo_fee_paid",
        ("POST", f"/api/admin/photography/sessions/{sid}/fee/waive"): "photo_fee_waived",
        ("POST", f"/api/admin/photography/sessions/{sid}/fee/money-given-back"): "photo_fee_given_back",
        ("POST", f"/api/admin/photography/sessions/{sid}/checklist"): "photo_session_checklist_changed",
        ("PUT", f"/api/admin/photography/sessions/{sid}/deadline"): "photo_gallery_deadline_changed",
        ("POST", f"/api/admin/photography/sessions/{sid}/galleries"): "photo_gallery_attached",
        ("PUT", f"/api/admin/photography/galleries/{gid}"): "photo_gallery_edited",
        ("POST", f"/api/admin/photography/galleries/{gid}/publish"): "photo_gallery_published",
        ("POST", f"/api/admin/photography/galleries/{gid}/unpublish"): "photo_gallery_unpublished",
        ("POST", f"/api/admin/photography/galleries/{gid}/deliver"): "photo_gallery_delivered",
        ("POST", f"/api/admin/photography/galleries/{gid}/notify"): "photo_gallery_customer_emailed",
        ("DELETE", f"/api/admin/photography/galleries/{gid}"): "photo_gallery_removed",
        ("POST", "/api/admin/photography/sales"): "photo_external_sale_recorded",
        ("PUT", f"/api/admin/photography/sales/{gid}"): "photo_external_sale_edited",
        ("DELETE", f"/api/admin/photography/sales/{gid}"): "photo_external_sale_deleted",
        ("PUT", "/api/admin/photography/settings"): "photo_settings_changed",
        ("POST", f"/api/admin/photography/services/{sid}/cover"): "photo_service_cover_changed",
        ("DELETE", f"/api/admin/photography/services/{sid}/cover"): "photo_service_cover_removed",
        ("PUT", f"/api/admin/photography/services/{sid}/cover/focus"): "photo_service_cover_changed",
        ("POST", f"/api/admin/photography/sessions/{sid}/fee/credit"): "photo_fee_credit_used",
        ("POST", "/api/admin/photography/catalog"): "photo_session_types_added",
        ("POST", "/api/admin/photography/shootproof/connect"): "photo_shootproof_connect_started",
        ("POST", "/api/admin/photography/shootproof/disconnect"): "photo_shootproof_disconnected",
        ("PUT", "/api/admin/photography/shootproof/brand"): "photo_shootproof_studio_chosen",
        ("PUT", "/api/admin/photography/shootproof/price-sheet"): "photo_shootproof_prices_chosen",
        ("POST", f"/api/admin/photography/sessions/{sid}/galleries/shootproof"): "photo_gallery_made_in_shootproof",
        ("POST", "/api/admin/photography/client-galleries"): "photo_gallery_attached",
        ("POST", "/api/admin/photography/client-galleries/shootproof"): "photo_gallery_made_in_shootproof",
        ("POST", "/api/admin/photography/sales/shootproof"): "photo_shootproof_orders_brought_in",
    }
    for (method, path), action in named.items():
        assert server._audit_action_for(method, path) == action, path
    assert set(named.values()) == set(photo_audit.ACTIONS) == set(server.AUDIT_ACTION_GROUPS["photography"])
    assert server._audit_record_id_from_path(f"/api/admin/photography/sales/{gid}") == gid
    # Nothing outside the studio is renamed.
    assert server._audit_action_for("POST", "/api/bookings") == "booking_created"
    assert server._audit_action_for("PUT", "/api/settings") == "settings_changed"

    owner, client = _user("admin"), _client()
    b = _booking(client)
    res = _call("POST", f"/admin/photography/sessions/{b['id']}/galleries", owner, {"gallery_link": LINK, "gallery_pin": "4455"})
    assert res.status_code == 200 and res.json()["url"] == LINK
    run(asyncio.sleep(0.3))   # the Audit Log row is written just after the response
    row = run(server.db.audit_log.find_one({"record_id": b["id"], "action": "photo_gallery_attached"}, {"_id": 0}))
    assert row and row["payload"] == {"gallery_link": "[REDACTED]", "gallery_pin": "[REDACTED]"}
    assert LINK not in str(row) and "4455" not in str(row)


def test_the_new_records_are_in_the_backup_and_a_merge_cannot_roll_a_session_back():
    for name in ("photo_sessions", "photo_galleries", "photo_external_sales"):
        assert name in server.BACKUP_COLLECTIONS and name not in server._CRITICAL_BACKUP_COLLECTIONS
    client = _client()
    b = _booking(client)
    gal = _gallery(b)
    then = {"session": _row(b), "gallery": run(server.db.photo_galleries.find_one({"id": gal["id"]}, {"_id": 0}))}
    run(galleries.publish(G, gal["id"], OWNER))   # ...after the backup was taken
    body = server.BackupRestoreIn(version=server.BACKUP_VERSION, mode="merge", collections={
        "photo_sessions": [{**then["session"], "notes": "from the backup"}], "photo_galleries": [then["gallery"]]})
    run(server.backup_restore(body=body, _=OWNER))
    assert run(server.db.photo_galleries.find_one({"id": gal["id"]}))["status"] == "published", "still with the customer"
    row = _row(b)
    assert row["stage"] == "gallery_delivered" and row["notes"] == "from the backup"
    assert "stage" in backup_rules.protected_fields("photo_sessions") and "status" in backup_rules.protected_fields("photo_galleries")


# ----------------------------------------------------------- service fields

def test_a_photography_services_own_fields_survive_a_save_that_does_not_send_them():
    body = server.ServiceIn(name=f"{TAG} Puppy Portraits", base_price=65, service_type="photography", duration_minutes=45,
                            photo={"session_kind": "puppy", "included_pets": 3, "max_pets": 2, "extra_pet_fee": 15,
                                   "buffer_after_minutes": 15, "location": "  Studio A ", "gallery_delivery_days": 10,
                                   "visibility": "private"})
    svc = run(server.create_service(body, OWNER))
    try:
        assert svc["photo"]["session_kind"] == "puppy" and svc["photo"]["location"] == "Studio A"
        assert svc["photo"]["included_pets"] == 2, "can't cover more pets than the session takes"
        # The older Services screen sends no photography fields.
        plain = server.ServiceIn(name=f"{TAG} Puppy Portraits", base_price=70, service_type="photography", duration_minutes=45)
        after = run(server.update_service(svc["id"], plain, OWNER))
        stored = run(server.db.services.find_one({"id": svc["id"]}, {"_id": 0}))
        assert stored["base_price"] == 70 and stored["photo"] == svc["photo"] == after["photo"]
        # Sent = replaced.
        sent = server.ServiceIn(name=f"{TAG} Puppy Portraits", base_price=70, service_type="photography",
                                photo={"session_kind": "mini", "max_pets": 4})
        assert run(server.update_service(svc["id"], sent, OWNER))["photo"]["session_kind"] == "mini"
        with pytest.raises(Exception):
            server.ServiceIn(name="x", service_type="photography", photo={"max_pets": 0})
    finally:
        run(server.db.services.delete_one({"id": svc["id"]}))
    # A service that isn't photography never carries the block.
    other = run(server.create_service(server.ServiceIn(name=f"{TAG} Bath", service_type="grooming", photo={"max_pets": 2}), OWNER))
    try:
        assert "photo" not in other
    finally:
        run(server.db.services.delete_one({"id": other["id"]}))
