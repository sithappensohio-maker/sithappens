"""Photography Studio: a client's own sessions in their portal ("My Sessions").

  * a session being paid for is "not booked yet" with a way to pay; once the
    fee lands it is "booked"; a hold that ran out is not shown at all;
  * what to bring, where, and the cancellation policy come from the session
    type, and only while the session is still ahead;
  * after the shoot the photos' progress is three customer steps, with an
    expected date that is never shown once it has been missed;
  * the fee and the photos stay apart: a paid session can be unedited;
  * a client sees only their own sessions and, in a shared session, only
    their own pets; nothing of the staff's side ever comes back;
  * Pay is only offered where the card page would really take it;
  * a Photo Special booking is not a studio session and is left out.
"""
import datetime as dt
import uuid

import httpx
import jwt

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import client_sessions, galleries, sessions
from test_photography_session_fee import _book, _family, _lapse, _line, _open_day, _service, _tidy  # noqa: F401
from test_video_session_payment import OWNER, _checkout, _land, sent, stripe_and_settings  # noqa: F401

TAG = "TEST_PHOTO_MINE"
G = vars(server)
TODAY = server.business_today()
LINK = "https://sithappens.pixieset.com/mine-proofs/"


def _day(offset=0):
    return (TODAY + dt.timedelta(days=offset)).isoformat()


def _customer(name):
    doc = {"id": f"{TAG}-{uuid.uuid4().hex[:10]}", "name": name, "email": f"{uuid.uuid4().hex[:10]}@example.invalid", "tag": TAG}
    run(server.db.clients.insert_one(dict(doc)))
    return doc


def _session(customer, dog="Bella", *, day=None, status="approved", service=None, **over):
    doc = {"id": str(uuid.uuid4()), "client_id": customer["id"], "client_name": customer["name"], "dog_id": str(uuid.uuid4()),
           "dog_name": dog, "service_type": "photography", "service_id": (service or {}).get("id"),
           "date": day or _day(3), "time": "10:00", "duration_minutes": 30, "status": status, "tag": TAG, **over}
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _mine(customer_id):
    return run(client_sessions.mine(G, customer_id))


def _only(customer_id, where="upcoming"):
    rows = _mine(customer_id)[where]
    assert len(rows) == 1, rows
    return rows[0]


def teardown_module(_module):
    keys = [sessions.key_of(b) for b in run(server.db.bookings.find({"tag": TAG}, {"_id": 0, "id": 1, "group_id": 1}).to_list(None))]
    run(server.db.photo_galleries.delete_many({"session_key": {"$in": keys}}))
    run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))
    for coll in ("bookings", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))


# ------------------------------------------------------------ booking and paying

def test_a_held_session_is_not_booked_yet_and_paying_books_it(sent):
    svc = _service(location="Studio B, back door", prep_instructions="Bring their favourite toy.",
                   cancellation_policy="Tell us 24 hours ahead.")
    with _family() as user:
        booked = _book(user, svc, _open_day())
        held = _only(user["client_id"])
        assert (held["state"], held["state_label"], held["when"]) == ("holding", "Not booked yet", "upcoming")
        assert held["booking_id"] == booked["id"] and held["pets"] == ["Biscuit"]
        assert (held["fee"]["state"], held["fee"]["price"], held["fee"]["can_pay_online"]) == ("unpaid", 50.0, True)
        assert held["fee"]["hold_until"] and held["fee"]["pay"]["ref_id"] == f"ps:{booked['id']}"
        assert (held["location"], held["prep_instructions"], held["cancellation_policy"]) == (
            "Studio B, back door", "Bring their favourite toy.", "Tell us 24 hours ahead.")
        assert "not included" in held["fee_notice"] and held["progress"] is None
        assert held["questionnaire"] == {"answered": False, "can_edit": True}

        _land(_checkout(user, [_line(booked)]))
        paid = _only(user["client_id"])
        assert (paid["state"], paid["state_label"]) == ("confirmed", "Booked")
        assert (paid["fee"]["state"], paid["fee"]["can_pay_online"], paid["fee"]["pay"], paid["fee"]["hold_until"]) == ("paid", False, None, None)
        assert "receipt_id" not in paid["fee"] and "paid_by_name" not in paid["fee"]


def test_a_hold_that_ran_out_is_not_shown():
    svc = _service()
    with _family() as user:
        booked = _book(user, svc, _open_day())
        assert len(_mine(user["client_id"])["upcoming"]) == 1
        _lapse(booked)
        out = _mine(user["client_id"])
        assert out["upcoming"] == [] and out["past"] == []


def test_pay_is_only_offered_where_the_card_page_would_take_it():
    svc = _service(pay_when="at_session")
    with _family() as user:
        day = _open_day()
        booked = _book(user, svc, day)                 # pay at the session: staff confirm it
        waiting = _only(user["client_id"])
        if waiting["state"] == "pending":
            assert waiting["fee"]["can_pay_online"] is False, "an unconfirmed session can't be paid for yet"
            run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"status": "approved"}}))
        ok = _only(user["client_id"])
        assert (ok["state"], ok["fee"]["state"], ok["fee"]["pay_when"], ok["fee"]["can_pay_online"]) == ("confirmed", "unpaid", "at_session", True)
        assert ok["fee"]["hold_until"] is None
        # Its day has gone by and nobody finished it off: no Pay, and no claim about what happened.
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": _day(-2)}}))
        gone = _only(user["client_id"], "past")
        assert (gone["state"], gone["fee"]["can_pay_online"], gone["prep_instructions"]) == ("date_passed", False, "")


# ------------------------------------------------------------ after the shoot

def test_progress_is_three_steps_and_a_missed_date_is_never_promised():
    customer = _customer("Sarah Jones")
    b = _session(customer, day=_day(0), status="completed")
    shot = _only(customer["id"], "past")
    assert (shot["state"], shot["progress"]["current"]) == ("photographed", "photographed")
    assert shot["gallery_expected_by"] == _day(14) and shot["gallery_running_late"] is False

    run(sessions.set_stage(G, b["id"], "ready_for_upload", OWNER))      # a studio word the customer never sees
    editing = _only(customer["id"], "past")
    assert (editing["state"], editing["state_label"], editing["progress"]["current"]) == ("editing", "Being edited", "editing")
    assert [(s["key"], s["done"], s["current"]) for s in editing["progress"]["steps"]] == [
        ("photographed", True, False), ("editing", False, True), ("gallery", False, False)]
    assert "ready_for_upload" not in str(editing) and "Ready for gallery upload" not in str(editing)

    run(sessions.set_deadline(G, b["id"], _day(-1), OWNER))
    late = _only(customer["id"], "past")
    assert late["gallery_expected_by"] is None and late["gallery_running_late"] is True

    gal = run(galleries.attach(G, b["id"], {"gallery_link": LINK}, OWNER))
    assert _only(customer["id"], "past")["state"] == "editing", "a draft gallery is still ours, not theirs"
    run(galleries.publish(G, gal["id"], OWNER))
    ready = _only(customer["id"], "past")
    assert (ready["state"], ready["gallery_ready"], ready["progress"]["current"]) == ("gallery_ready", True, "gallery")
    assert all(s["done"] for s in ready["progress"]["steps"]) and ready["gallery_running_late"] is False
    assert LINK not in str(ready), "the link comes from the galleries list, in one place"

    run(galleries.update(G, gal["id"], {"expires_on": _day(-1)}, OWNER))
    closed = _only(customer["id"], "past")
    assert (closed["state"], closed["gallery_ready"]) == ("gallery_closed", False)


def test_the_fee_and_the_photos_are_separate_answers():
    svc = _service(pay_when="at_session")
    customer = _customer("Paid Later")
    b = _session(customer, day=_day(0), status="completed", service=svc, photo_fee_session=True)
    run(server.db.photo_sessions.update_one({"session_key": b["id"]}, {"$set": {
        "id": str(uuid.uuid4()), "stage": "editing", "fee": {"price": 50.0, "pets": 1, "pay_when": "at_session"}}}, upsert=True))
    row = _only(customer["id"], "past")
    assert (row["state"], row["fee"]["state"], row["fee"]["can_pay_online"]) == ("editing", "unpaid", False)


# ------------------------------------------------------------ whose it is

def test_a_client_sees_only_their_own_sessions_and_their_own_pets():
    ann, bob, nobody = _customer("Ann Lee"), _customer("Bob Ray"), _customer("No Sessions")
    group = str(uuid.uuid4())
    a = _session(ann, "Bella", group_id=group)
    _session(bob, "Rex", group_id=group)
    run(sessions.save_notes(G, a["id"], "Rex's owner is difficult", OWNER))
    theirs = _only(ann["id"])
    assert theirs["pets"] == ["Bella"] and theirs["booking_id"] == a["id"]
    flat = str(_mine(ann["id"]))
    for secret in ("Rex", "Bob Ray", "difficult", "checklist", "timeline", "notes", bob["id"]):
        assert secret not in flat, secret
    assert _only(bob["id"])["pets"] == ["Rex"]
    assert _mine(nobody["id"])["upcoming"] == [] and _mine("")["upcoming"] == []

    # Bob's gallery being ready says nothing about Ann's.
    run(server.db.bookings.update_many({"group_id": group}, {"$set": {"status": "completed", "date": _day(0)}}))
    gal = run(galleries.attach(G, a["id"], {"gallery_link": LINK, "client_id": bob["id"]}, OWNER))
    run(galleries.publish(G, gal["id"], OWNER))
    assert _only(bob["id"], "past")["gallery_ready"] is True
    assert _only(ann["id"], "past")["gallery_ready"] is False

    # Ann's own dog cancelled out of a shared session: cancelled for her, not for Bob.
    carl, dee = _customer("Carl Poe"), _customer("Dee Fox")
    other = str(uuid.uuid4())
    _session(carl, "Milo", group_id=other, status="cancelled")
    _session(dee, "Otis", group_id=other)
    assert _only(carl["id"], "past")["state"] == "canceled" and _only(dee["id"])["state"] == "confirmed"


def test_a_photo_special_booking_is_not_a_studio_session():
    customer = _customer("Event Goer")
    _session(customer, photo_special_id=str(uuid.uuid4()))
    assert _mine(customer["id"]) == {"upcoming": [], "past": [], "studio": _mine("")["studio"]}
    studio = _mine("")["studio"]
    assert studio["gallery_days"] >= 1 and "not included" in studio["fee_notice"]


def _login(role, **more):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": f"{TAG} {role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
           "password_hash": "x", "active": True, "token_version": 0, **more}
    run(server.db.users.insert_one(dict(doc)))
    now = dt.datetime.now(dt.timezone.utc)
    return jwt.encode({"sub": uid, "email": doc["email"], "role": role, "ver": 0, "iat": now,
                       "exp": now + dt.timedelta(hours=2), "type": "access"}, server.JWT_SECRET, algorithm=server.JWT_ALG)


def _get(path, token=None):
    async def _go():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test") as http:
            return await http.get(f"/api{path}", headers={"Authorization": f"Bearer {token}"} if token else {})
    return run(_go())


def test_the_list_is_for_a_signed_in_client_and_answers_with_theirs_alone():
    ann, bob = _customer("Ann Route"), _customer("Bob Route")
    a = _session(ann, "Bella")
    _session(bob, "Rex")
    res = _get("/portal/photography/sessions", _login("client", client_id=ann["id"]))
    assert res.status_code == 200
    assert [s["booking_id"] for s in res.json()["upcoming"]] == [a["id"]] and "Rex" not in res.text
    assert _get("/portal/photography/sessions", _login("admin")).status_code == 403
    assert _get("/portal/photography/sessions").status_code == 401
