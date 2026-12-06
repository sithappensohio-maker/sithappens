"""The photography questionnaire and marketing consent.

  * a client fills in the questions for their own session, and only theirs;
  * marketing consent is optional, recorded with who gave it and when, kept
    when a later save says nothing about it, and withdrawn only by saying no;
  * staff can fill it in for a client, and see it on the session;
  * a cancelled session takes no answers.
"""
import datetime as dt
import uuid

import httpx
import jwt

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import questionnaire

TAG = "TEST_PHOTO_QUESTIONS"


def _client(name):
    doc = {"id": str(uuid.uuid4()), "name": name, "email": f"{uuid.uuid4().hex[:10]}@example.invalid", "tag": TAG}
    run(server.db.clients.insert_one(dict(doc)))
    return doc


def _booking(client, dog="Bella", **over):
    doc = {"id": str(uuid.uuid4()), "client_id": client["id"], "client_name": client["name"], "dog_id": str(uuid.uuid4()),
           "dog_name": dog, "service_type": "photography", "date": (server.business_today() + dt.timedelta(days=4)).isoformat(),
           "time": "10:00", "duration_minutes": 30, "status": "approved", "tag": TAG, **over}
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _user(role, staff_role=None, client_id=None, name=None):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": name or f"{TAG} {staff_role or role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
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


def _path(booking):
    return f"/portal/photography/sessions/{booking['id']}/questionnaire"


def test_a_client_answers_for_their_own_session_and_consent_is_optional():
    ann = _client("Ann Lee")
    b = _booking(ann)
    login = _user("client", client_id=ann["id"], name="Ann Lee")
    asked = _call("GET", "/photography/questionnaire", login).json()
    assert [q["key"] for q in asked["questions"]] == [k for k, _q, _kind in questionnaire.QUESTIONS] and len(asked["questions"]) == 8
    assert "optional" in asked["consent_text"]

    blank = _call("GET", _path(b), login).json()
    assert blank["answered"] is False and blank["marketing_consent"]["given"] is False

    saved = _call("PUT", _path(b), login, {"temperament": "  Shy at first, then a clown  ", "anxiety": "Flashes",
                                           "owner_in_photos": True, "requested_shots": "One with her ball"})
    assert saved.status_code == 200, saved.text
    out = saved.json()
    assert out["answered"] is True and out["answers"]["temperament"] == "Shy at first, then a clown"
    assert out["answers"]["owner_in_photos"] is True and out["answers"]["reactivity"] == ""
    assert (out["saved_by_role"], out["saved_by_name"]) == ("client", "Ann Lee")
    assert out["marketing_consent"]["given"] is False and out["marketing_consent"]["at"] is None, "never ticked, never recorded"
    # The booking itself is untouched: answering is not a condition of it.
    assert run(server.db.bookings.find_one({"id": b["id"]}))["status"] == "approved"


def test_consent_is_recorded_kept_when_not_mentioned_and_withdrawn_only_by_saying_no():
    ann = _client("Ann Lee")
    b = _booking(ann)
    login = _user("client", client_id=ann["id"], name="Ann Lee")
    given = _call("PUT", _path(b), login, {"notes": "first", "marketing_consent": True}).json()["marketing_consent"]
    assert given["given"] is True and given["at"] and (given["by_role"], given["by_name"]) == ("client", "Ann Lee")
    row = run(server.db.photo_sessions.find_one({"session_key": b["id"]}, {"_id": 0}))
    assert row["marketing_consent"]["text"] == questionnaire.CONSENT_TEXT, "the words they agreed to are kept with the yes"

    later = _call("PUT", _path(b), login, {"notes": "second"}).json()
    assert later["answers"]["notes"] == "second" and later["marketing_consent"] == given, "saying nothing changes nothing"
    off = _call("PUT", _path(b), login, {"notes": "third", "marketing_consent": False}).json()["marketing_consent"]
    assert off["given"] is False and off["at"] and off["at"] >= given["at"]


def test_nobody_else_can_read_or_answer_it_and_staff_need_the_sessions_permission():
    ann, bob = _client("Ann Lee"), _client("Bob Ray")
    b = _booking(ann)
    bob_login, owner, desk = _user("client", client_id=bob["id"]), _user("admin", name="Pat Owner"), _user("employee", "front_desk")
    for method, body in (("GET", None), ("PUT", {"notes": "not mine"})):
        assert _call(method, _path(b), bob_login, body).status_code == 404   # as if it did not exist
        assert _call(method, _path(b), owner, body).status_code == 403       # the client route is the client's
        assert _call(method, _path(b), None, body).status_code == 401
    assert run(server.db.photo_sessions.find_one({"session_key": b["id"]})) is None, "nothing was written"

    admin_path = f"/admin/photography/sessions/{b['id']}/questionnaire"
    assert _call("PUT", admin_path, desk, {"notes": "x"}).status_code == 403
    assert _call("PUT", admin_path, bob_login, {"notes": "x"}).status_code == 403
    done = _call("PUT", admin_path, owner, {"reactivity": "Barks at men in hats", "marketing_consent": True})
    assert done.status_code == 200, done.text
    q = done.json()["questionnaire"]
    assert q["answers"]["reactivity"] == "Barks at men in hats" and (q["saved_by_role"], q["saved_by_name"]) == ("staff", "Pat Owner")
    assert (q["marketing_consent"]["given"], q["marketing_consent"]["by_role"]) == (True, "staff")
    assert done.json()["timeline"][0]["kind"] == "questionnaire"
    assert server._audit_action_for("PUT", f"/api{_path(b)}") == "photo_session_questionnaire_saved"


def test_a_cancelled_session_takes_no_answers_and_each_family_answers_its_shared_session():
    ann, bob, group = _client("Ann Lee"), _client("Bob Ray"), str(uuid.uuid4())
    a = _booking(ann, "Daisy", group_id=group)
    _booking(bob, "Rex", group_id=group)
    bob_login = _user("client", client_id=bob["id"], name="Bob Ray")
    assert _call("PUT", _path(a), bob_login, {"notes": "Rex is deaf"}).status_code == 200, "Bob is part of this session"
    gone = _booking(ann, "Juno", status="cancelled")
    ann_login = _user("client", client_id=ann["id"])
    refused = _call("PUT", _path(gone), ann_login, {"notes": "x"})
    assert refused.status_code == 409 and "cancelled" in refused.text


def teardown_module():
    for coll in ("bookings", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^({TAG} |Ann Lee$|Bob Ray$|Pat Owner$)"}}))
