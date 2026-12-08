"""Photography session types: groups, order, graduates-only, and the standard set.

  * a session type is listed under a group (Studio Portraits, Outdoor &
    Action, Special Memories) and at a place inside it. One saved before
    groups existed is placed by its kind without being edited;
  * a "training graduates" session type can only be booked online for a dog
    that has completed a training program. The booking refuses it, not just
    the screen. "Ready to graduate" and a reopened program do not count.
    Staff can always book it;
  * the standard session types are added only when asked, only the ones the
    studio does not have, exactly once, and never touch an existing one;
  * each standard type's price for one pet and for extra pets is what the
    owner specified.
"""
import datetime as dt
import uuid

import httpx
import jwt
import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import catalog, eligibility, fee, public_page, service_fields

TAG = "TEST_PHOTO_CATALOG"
G = vars(server)
ADMIN = {"id": "photo-catalog-admin", "role": "admin", "name": "Pat Owner"}
VACCINES = {"rabies": "2035-01-01", "dhpp": "2035-01-01", "bordetella": "2035-01-01"}
_days = iter(range(21, 58))   # inside the 60 days ahead a client may book
STANDARD_NAMES = [spec["name"] for spec in catalog.STANDARD]


def _open_day():
    """A day of its own for each test, on which photography is open."""
    settings = run(server.get_settings())
    closed = set(settings.get("closed_dates") or [])
    while True:
        day = server.business_today() + dt.timedelta(days=next(_days))
        row = server._service_hours_for_date(settings, "photography", day)
        if not row.get("closed") and day.isoformat() not in closed and row.get("open", "09:00") <= "09:00" and row.get("close", "17:00") >= "16:00":
            return day.isoformat()


def _service(name, price=50.0, minutes=30, photo=True, **fields):
    doc = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {name}",
           "service_type": "photography", "base_price": price, "duration_minutes": minutes, "capacity_per_slot": 1,
           "active": True, "tag": TAG}
    if photo:
        doc["photo"] = service_fields.clean(service_fields.PhotoServiceIn(**fields).model_dump(), "photography")
    run(server.db.services.insert_one(dict(doc)))
    return doc


def _login(role):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": f"{TAG} {role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
           "password_hash": "x", "active": True, "token_version": 0}
    if role == "employee":
        doc["staff_role"] = "front_desk"
    run(server.db.users.insert_one(dict(doc)))
    now = dt.datetime.now(dt.timezone.utc)
    return jwt.encode({"sub": uid, "email": doc["email"], "role": role, "ver": 0, "iat": now,
                       "exp": now + dt.timedelta(hours=2), "type": "access"}, server.JWT_SECRET, algorithm=server.JWT_ALG)


def _call(method, path, token=None, json_body=None):
    async def _go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test") as http:
            return await http.request(method, f"/api{path}", headers={"Authorization": f"Bearer {token}"} if token else {}, json=json_body)
    return run(_go())


def _standard_rows():
    return run(server.db.services.find({"service_type": "photography", "name": {"$in": STANDARD_NAMES}}, {"_id": 0}).to_list(None))


@pytest.fixture(scope="module")
def family():
    cid = str(uuid.uuid4())
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Client", "email": f"{uuid.uuid4().hex[:8]}@example.invalid", "tag": TAG}))
    run(server.db.waiver_signatures.insert_one({"id": f"{TAG}-w-{uuid.uuid4().hex[:8]}", "client_id": cid, "waiver_version": 99,
                                                "signed_at": server.now_iso(), "tag": TAG}))
    dogs = {}
    for name in ("Arlo", "Bella", "Coco", "Duke"):
        dog = {"id": str(uuid.uuid4()), "name": f"{TAG} {name}", "owner_id": cid, "vaccines": VACCINES, "tag": TAG}
        run(server.db.dogs.insert_one(dict(dog)))
        dogs[name] = dog
    yield {"client_id": cid, "dogs": dogs, "user": {"id": f"u-{cid}", "role": "client", "client_id": cid, "name": "Dana"}}
    keys = [b.get("group_id") or b["id"] for b in run(server.db.bookings.find({"client_id": cid}, {"_id": 0, "id": 1, "group_id": 1}).to_list(500))]
    run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))
    run(server.db.notification_log.delete_many({"session_key": {"$in": keys}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.session_key": {"$in": keys}}))
    run(server.db.bookings.delete_many({"client_id": cid}))
    run(server.db.dog_programs.delete_many({"tag": TAG}))
    for coll in ("dogs", "clients", "waiver_signatures"):
        run(server.db[coll].delete_many({"tag": TAG}))


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    before = {s["id"] for s in _standard_rows()}   # a standard type that was there before these tests is not ours to remove
    yield
    run(server.db.services.delete_many({"tag": TAG}))
    run(server.db.services.delete_many({"created_from": "photo_standard_types", "id": {"$nin": list(before)}}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))


def _enrolled(dog, status, **more):
    row = {"id": str(uuid.uuid4()), "dog_id": dog["id"], "status": status, "tag": TAG, **more}
    run(server.db.dog_programs.insert_one(dict(row)))
    return row


def _book(dog, svc, day, time, user=ADMIN):
    body = server.BookingIn(dog_id=dog["id"], date=day, service_type="photography", service_id=svc["id"], time=time)
    return run(server.create_booking(body=body, user=user))


# ------------------------------------------------------------ groups and order

def test_a_session_type_is_listed_under_a_group_and_at_a_place_in_it():
    # Placed by its kind when it was never given a group (a type saved before groups existed).
    assert service_fields.category_of({"photo": {"session_kind": "studio"}}) == "studio"
    assert service_fields.category_of({"photo": {"session_kind": "outdoor"}}) == "outdoor_action"
    assert service_fields.category_of({"photo": {"session_kind": "birthday"}}) == "special_memories"
    assert service_fields.category_of({"photo": {"session_kind": "puppy"}}) == "studio"
    assert service_fields.category_of({}) == "studio", "an older photography service with no session fields"
    # The owner's choice wins over the kind; a value that is not a group is ignored.
    assert service_fields.category_of({"photo": {"session_kind": "outdoor", "category": "special_memories"}}) == "special_memories"
    assert service_fields.category_of({"photo": {"session_kind": "outdoor", "category": "nonsense"}}) == "outdoor_action"
    with pytest.raises(Exception):
        service_fields.PhotoServiceIn(category="nonsense")
    with pytest.raises(Exception):
        service_fields.PhotoServiceIn(display_order=-1)

    memories = _service("Memories", price=10, session_kind="birthday")                       # cheapest, but its group is last
    second = _service("Studio second", price=20, session_kind="studio", display_order=20)
    first = _service("Studio first", price=95, session_kind="studio", display_order=10)      # dearer, placed first
    tie_dear = _service("Outdoor tie B", price=80, session_kind="outdoor", display_order=5)
    tie_cheap = _service("Outdoor tie A", price=60, session_kind="outdoor", display_order=5)  # same place: cheaper first
    moved = _service("Moved to outdoor", price=5, session_kind="studio", category="outdoor_action", display_order=1)

    page = run(public_page.page(G))
    assert [c["key"] for c in page["categories"]] == ["studio", "outdoor_action", "special_memories"]
    assert [c["label"] for c in page["categories"]] == ["Studio Portraits", "Outdoor & Action", "Special Memories"]
    ours = [(t["name"].replace(f"{TAG} ", ""), t["category"]) for t in page["session_types"] if t["name"].startswith(TAG)]
    assert ours == [("Studio first", "studio"), ("Studio second", "studio"),
                    ("Moved to outdoor", "outdoor_action"), ("Outdoor tie A", "outdoor_action"), ("Outdoor tie B", "outdoor_action"),
                    ("Memories", "special_memories")]

    # The list the client portal and the admin screen read says the same.
    listed = {s["id"]: s for s in run(server.list_services(user=ADMIN))}
    assert (listed[moved["id"]]["photo_category"], listed[moved["id"]]["photo_display_order"]) == ("outdoor_action", 1)
    assert (listed[memories["id"]]["photo_category"], listed[first["id"]]["photo_display_order"]) == ("special_memories", 10)
    assert all("photo_category" not in s for s in listed.values() if s.get("service_type") != "photography")

    # Saving a session type from the admin form keeps its group, place and who may book it.
    body = server.ServiceIn(name=tie_dear["name"], service_type="photography", base_price=80, duration_minutes=30,
                            photo=service_fields.PhotoServiceIn(session_kind="outdoor", category="studio", display_order=7,
                                                               eligibility="training_graduates"))
    run(server.update_service(tie_dear["id"], body, ADMIN))
    kept = run(server.db.services.find_one({"id": tie_dear["id"]}, {"_id": 0}))["photo"]
    assert (kept["category"], kept["display_order"], kept["eligibility"]) == ("studio", 7, "training_graduates")
    assert tie_cheap["photo"]["eligibility"] == "anyone" and tie_cheap["photo"]["category"] is None


# ------------------------------------------------------------ training graduates only

def test_a_graduates_session_type_is_booked_online_only_for_a_dog_that_completed_a_program(family):
    graduate = _service("The Graduate test", price=25, minutes=15, max_pets=1, eligibility="training_graduates", session_kind="graduation")
    open_to_all = _service("Open to all")
    arlo, bella, coco, duke = (family["dogs"][n] for n in ("Arlo", "Bella", "Coco", "Duke"))
    client = family["user"]
    _enrolled(arlo, "completed", delivery_channel="in_person_school", graduated_by="trainer-1")
    _enrolled(bella, "active", graduation_ready=True, graduation_ready_reason="finished_lessons")   # ready is not graduated
    _enrolled(coco, "active", graduated_by="trainer-1", program_reopen_history=[{"at": "2031-01-01"}])   # graduated, then reopened
    _enrolled(duke, "completed", delivery_channel="online_school")                                     # finished the Online School

    assert run(eligibility.graduate_dog_ids(server.db, [arlo["id"], bella["id"], coco["id"], duke["id"], "nobody", None])) == [arlo["id"], duke["id"]]
    assert run(eligibility.client_graduate_dog_ids(server.db, family["client_id"])) == [arlo["id"], duke["id"]]
    assert run(eligibility.client_graduate_dog_ids(server.db, None)) == []
    assert run(eligibility.dog_may_book(server.db, open_to_all, bella["id"])) is True, "an ordinary session type has no such rule"

    # The client is shown it, with the sentence and which of their dogs qualify. Staff are not told about dogs.
    seen = {s["id"]: s for s in run(server.list_services(user=client))}
    assert seen[graduate["id"]]["photo_eligible_dog_ids"] == [arlo["id"], duke["id"]]
    assert seen[graduate["id"]]["session_fee"]["eligibility"] == "training_graduates"
    assert "completed a Sit Happens training program" in seen[graduate["id"]]["session_fee"]["eligibility_note"]
    assert "photo_eligible_dog_ids" not in seen[open_to_all["id"]] and seen[open_to_all["id"]]["session_fee"]["eligibility_note"] == ""
    assert "photo_eligible_dog_ids" not in {s["id"]: s for s in run(server.list_services(user=ADMIN))}[graduate["id"]]
    card = next(t for t in run(public_page.page(G))["session_types"] if t["id"] == graduate["id"])
    assert "completed a Sit Happens training program" in card["eligibility_note"]

    # Asking for it directly is refused for a dog that has not graduated: the screen is not what enforces it.
    day = _open_day()
    for dog in (bella, coco):
        with pytest.raises(HTTPException) as err:
            _book(dog, graduate, day, "10:00", user=client)
        assert err.value.status_code == 400 and getattr(err.value, "block", {}).get("code") == "graduates_only", err.value.detail
        assert "completed a Sit Happens training program" in str(err.value.detail)
    assert run(server.db.bookings.count_documents({"service_id": graduate["id"]})) == 0

    # A graduate books it. (15 minutes: offered every quarter hour.)
    made = _book(arlo, graduate, day, "10:00", user=client)
    assert made["service_id"] == graduate["id"] and made["duration_minutes"] == 15
    assert _book(duke, graduate, day, "10:15", user=client)["service_id"] == graduate["id"]
    # Staff can book it for any dog: that is how an exception is made.
    assert _book(bella, graduate, day, "11:00")["service_id"] == graduate["id"]
    # Any other session type is untouched by the rule.
    assert _book(bella, open_to_all, _open_day(), "13:00", user=client)["service_id"] == open_to_all["id"]


# ------------------------------------------------------------ the standard session types

def test_the_standard_session_types_are_added_once_and_never_touch_what_is_there():
    owner, desk = _login("admin"), _login("employee")
    assert "The Sit Pretty Session" not in STANDARD_NAMES, "the owner's own session type is never created from here"
    assert len(STANDARD_NAMES) == 7 and len({catalog.slug_of(n) for n in STANDARD_NAMES}) == 7

    # Start from a studio that has none of them, plus the owner's own type and a hand-made namesake.
    run(server.db.services.delete_many({"created_from": "photo_standard_types"}))
    assert _standard_rows() == [], "this test database must not already hold hand-made standard types"
    sit_pretty = {"id": str(uuid.uuid4()), "slug": "the_sit_pretty_session", "name": "The Sit Pretty Session", "service_type": "photography",
                  "base_price": 50.0, "duration_minutes": 30, "active": True, "tag": TAG,
                  "photo": service_fields.clean(service_fields.PhotoServiceIn(extra_pet_fee=15, max_pets=3).model_dump(), "photography")}
    by_hand = {"id": str(uuid.uuid4()), "slug": "my-own-slug", "name": "  the  barkday bash ", "service_type": "photography",
               "base_price": 999.0, "duration_minutes": 5, "active": False, "tag": TAG}   # same name, typed differently, switched off
    run(server.db.services.insert_many([dict(sit_pretty), dict(by_hand)]))

    # Who may: reading needs the photography settings permission, adding is what making a service by hand needs.
    assert _call("GET", "/admin/photography/catalog").status_code == 401
    assert _call("GET", "/admin/photography/catalog", desk).status_code == 403
    assert _call("POST", "/admin/photography/catalog", desk).status_code == 403
    assert _standard_rows() == [], "a refused Add made nothing"

    before = _call("GET", "/admin/photography/catalog", owner).json()
    assert before["missing"] == 6 and [t["name"] for t in before["types"]] == STANDARD_NAMES
    assert {t["name"]: t["have"] for t in before["types"]}["The Barkday Bash"] is True

    added = _call("POST", "/admin/photography/catalog", owner).json()
    assert sorted(added["added"]) == sorted(n for n in STANDARD_NAMES if n != "The Barkday Bash") and added["missing"] == 0
    # Pressing it again adds nothing, and nothing is made twice.
    again = _call("POST", "/admin/photography/catalog", owner).json()
    assert again["added"] == [] and again["missing"] == 0
    rows = {r["name"]: r for r in run(server.db.services.find({"service_type": "photography", "created_from": "photo_standard_types"}, {"_id": 0}).to_list(None))}
    assert len(rows) == 6 and all(run(server.db.services.count_documents({"slug": r["slug"]})) == 1 for r in rows.values())

    # What was there is exactly as it was.
    assert run(server.db.services.find_one({"id": sit_pretty["id"]}, {"_id": 0})) == sit_pretty
    assert run(server.db.services.find_one({"id": by_hand["id"]}, {"_id": 0})) == by_hand
    assert run(server.db.services.count_documents({"name": "The Sit Pretty Session"})) == 1

    # Each one is what was asked for: (price, minutes, each extra pet, most pets, location, group).
    want = {
        "The Top Dog Experience": (90.0, 60, 20.0, 4, "In-studio", "studio"),
        "The Unbreakable Bond": (100.0, 60, 20.0, 4, "", "studio"),
        "Paws in the Wild": (100.0, 60, 20.0, 4, "Outdoors. Location arranged with the photographer.", "outdoor_action"),
        "The Zoomies Session": (85.0, 45, 25.0, 4, "Indoor or outdoor", "outdoor_action"),
        "Forever Pawprints": (65.0, 60, 15.0, 4, "", "special_memories"),
        "The Graduate": (25.0, 15, 0.0, 1, "In-studio", "special_memories"),
    }
    for name, (price, minutes, extra, most, location, group) in want.items():
        r = rows[name]
        assert (r["base_price"], r["duration_minutes"], r["photo"]["extra_pet_fee"], r["photo"]["max_pets"], r["photo"]["location"],
                service_fields.category_of(r)) == (price, minutes, extra, most, location, group), name
        assert r["active"] is True and r["is_default"] is False and r["service_type"] == "photography" and r["slug"] == catalog.slug_of(name)
        assert fee.applies(r) and fee.describe(r)["pay_when"] == "online", name
        # The price for one pet, two and three: the base covers one, each more adds the extra-pet fee.
        assert [service_fields.fee_for(r, pets) for pets in (1, 2, 3)] == [price, price + extra, price + 2 * extra], name
    assert "Includes up to four people." in rows["The Unbreakable Bond"]["description"]
    assert service_fields.graduates_only(rows["The Graduate"]) and not service_fields.graduates_only(rows["Paws in the Wild"])
    barkday = next(spec for spec in catalog.STANDARD if spec["name"] == "The Barkday Bash")
    assert (barkday["base_price"], barkday["duration_minutes"], barkday["photo"]["extra_pet_fee"], barkday["photo"]["location"]) == (75, 30, 15, "In-studio")

    # They sit in their groups on the public page, in the order asked for, with the owner's own type first in its group.
    page = [t for t in run(public_page.page(G))["session_types"] if t["name"] in STANDARD_NAMES + ["The Sit Pretty Session"]]
    assert [(t["name"], t["category"]) for t in page] == [
        ("The Sit Pretty Session", "studio"), ("The Top Dog Experience", "studio"), ("The Unbreakable Bond", "studio"),
        ("Paws in the Wild", "outdoor_action"), ("The Zoomies Session", "outdoor_action"),
        ("Forever Pawprints", "special_memories"), ("The Graduate", "special_memories")]

    # One the owner deletes stays deleted until Add is pressed again, and editing one is never undone.
    run(server.db.services.update_one({"id": rows["Forever Pawprints"]["id"]}, {"$set": {"base_price": 70.0}}))
    run(server.db.services.delete_one({"id": rows["The Zoomies Session"]["id"]}))
    assert _call("GET", "/admin/photography/catalog", owner).json()["missing"] == 1
    assert _call("POST", "/admin/photography/catalog", owner).json()["added"] == ["The Zoomies Session"]
    assert run(server.db.services.find_one({"id": rows["Forever Pawprints"]["id"]}, {"_id": 0}))["base_price"] == 70.0
