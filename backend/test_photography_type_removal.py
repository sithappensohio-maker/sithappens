"""Photography Studio: deleting a session type (domains/photography/type_removal.py).

A session that is not finished still reads its session type, so these pin:

  * a type can't be deleted while a session of it is still booked, and the
    refusal says how many, when, and how to stop new bookings instead;
  * nor while a session that was held still owes its fee (with the type gone
    that fee would be re-priced to $0 and written off);
  * "delete anyway" (`force`) never gets past either: it only answers the
    client-specific-price warning;
  * once its sessions are finished and settled, or cancelled, it deletes, its
    cover goes with it, and a finished session still shows the name it was
    booked under.
"""
import datetime as dt
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import service_fields, sessions, type_removal

TAG = "TEST_PHOTO_TYPE_REMOVAL"
G = vars(server)
OWNER = {"id": "photo-owner", "name": "Pat Owner", "email": "owner@example.invalid", "role": "admin"}
AHEAD = (server.business_today() + dt.timedelta(days=12)).isoformat()
BEFORE = (server.business_today() - dt.timedelta(days=12)).isoformat()


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    ids = [s["id"] for s in run(server.db.services.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.photo_service_covers.delete_many({"service_id": {"$in": ids}}))
    for coll in ("services", "bookings", "photo_sessions"):
        run(server.db[coll].delete_many({"tag": TAG}))


def _type(name="Golden Hour Glow"):
    doc = {"id": str(uuid.uuid4()), "slug": f"rm-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {name}", "service_type": "photography",
           "base_price": 300.0, "duration_minutes": 60, "active": True, "is_default": False, "tag": TAG,
           "photo": service_fields.clean(service_fields.PhotoServiceIn(pay_when="at_session").model_dump(), "photography")}
    run(server.db.services.insert_one(dict(doc)))
    return doc


def _booking(svc, day, status, **over):
    doc = {"id": str(uuid.uuid4()), "client_id": f"{TAG}-c", "client_name": "Robin Vale", "dog_id": f"{TAG}-d", "dog_name": "Biscuit",
           "date": day, "time": "10:00", "service_type": "photography", "service_id": svc["id"], "service_name": svc["name"],
           "status": status, "photo_fee_session": True, "tag": TAG, **over}
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _fee(booking, svc, **fee):
    run(server.db.photo_sessions.insert_one({"id": str(uuid.uuid4()), "session_key": sessions.key_of(booking), "tag": TAG,
                                             "fee": {"price": 300.0, "pets": 1, "service_id": svc["id"], "pay_when": "at_session", **fee}}))


def _delete(svc, force=False):
    return run(server.delete_service(svc["id"], force=force, _=OWNER))


def _refused(svc, force=False):
    with pytest.raises(HTTPException) as err:
        _delete(svc, force=force)
    assert err.value.status_code == 409 and err.value.detail["code"] == type_removal.CODE
    assert run(server.db.services.count_documents({"id": svc["id"]})) == 1, "it is still there"
    return err.value.detail["message"]


def test_a_session_type_with_sessions_still_booked_is_not_deleted():
    svc = _type()
    group = str(uuid.uuid4())
    _booking(svc, AHEAD, "approved", group_id=group)                      # one session, two dogs
    _booking(svc, AHEAD, "approved", group_id=group, dog_name="Maple")
    waiting = _booking(svc, (server.business_today() + dt.timedelta(days=3)).isoformat(), "pending")

    said = _refused(svc)
    assert said.startswith(f'2 sessions of "{svc["name"]}" are still booked')
    assert type_removal.pretty_date(waiting["date"]) in said, "the earliest one is named"
    assert 'untick "Offered now"' in said
    assert _refused(svc, force=True) == said, "delete anyway does not get past it"

    # One left: said in the singular.
    run(server.db.bookings.update_many({"group_id": group}, {"$set": {"status": "cancelled"}}))
    assert _refused(svc).startswith(f'1 session of "{svc["name"]}" is still booked')


def test_a_finished_session_that_still_owes_its_fee_keeps_the_type():
    svc = _type("Pack & Family")
    held = _booking(svc, BEFORE, "completed")
    _fee(held, svc)

    said = _refused(svc)
    assert said.startswith(f'1 finished session of "{svc["name"]}" still owes its session fee')
    assert _refused(svc, force=True) == said

    # Paid: nothing reads the type any more, so it goes.
    run(server.db.photo_sessions.update_one({"session_key": held["id"]}, {"$set": {"fee.paid": True}}))
    assert _delete(svc) == {"ok": True}
    assert run(server.db.services.count_documents({"id": svc["id"]})) == 0


def test_finished_and_cancelled_sessions_do_not_hold_a_type_and_keep_their_name():
    svc = _type("Signature Studio")
    run(server.db.photo_service_covers.insert_one({"id": str(uuid.uuid4()), "service_id": svc["id"], "mime": "image/jpeg", "data": "x"}))
    done = _booking(svc, BEFORE, "completed")
    _fee(done, svc, paid=True)
    called_off = _booking(svc, AHEAD, "cancelled")
    _fee(called_off, svc)                                    # never paid, and never will be
    free = _booking(svc, BEFORE, "completed")
    _fee(free, svc, price=0.0, waived=True)

    assert _delete(svc) == {"ok": True}
    assert run(server.db.services.count_documents({"id": svc["id"]})) == 0
    assert run(server.db.photo_service_covers.count_documents({"service_id": svc["id"]})) == 0, "its cover goes with it"

    # The session is still there for staff, under the name it was booked as, with its fee as it was.
    seen = run(sessions.detail(G, done["id"]))
    assert seen["service_name"] == svc["name"] and seen["fee_state"] == "paid" and seen["fee_price"] == 300.0


def test_another_kind_of_service_is_deleted_as_before():
    doc = {"id": str(uuid.uuid4()), "slug": f"rm-{uuid.uuid4().hex[:6]}", "name": f"{TAG} Nail Trim", "service_type": "grooming",
           "base_price": 15.0, "active": True, "is_default": False, "tag": TAG}
    run(server.db.services.insert_one(dict(doc)))
    _booking(doc, AHEAD, "approved", service_type="grooming")
    assert _delete(doc) == {"ok": True}
