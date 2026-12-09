"""Photography Studio: telling a customer their gallery is ready.

  * "Publish and notify" publishes and emails once; a second press, or a
    second publish, sends nothing more;
  * the email never carries the gallery's link or its PIN: its button opens
    the customer's portal, where they sign in;
  * the gallery says truthfully whether the email went (sent, waiting, not
    sent, no email address), read from the email log and the email queue;
  * an email still waiting (Quiet Hours, a failed try) is dropped if the
    gallery is taken back first;
  * Resend is staff asking for another on purpose: one more, never two;
  * one "closing soon" reminder before a gallery's expiry date, once per date,
    and none when the owner turns reminders off;
  * only someone with the galleries permission may send any of it.
"""
import contextlib
import datetime as dt
import uuid

import httpx
import jwt
import pytest
import resend
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.photography import galleries, sessions, studio_settings
from domains.photography.routes import PhotoGalleryNotifyIn
from email_templates_registry import EMAIL_TEMPLATES as TEMPLATES

TAG = "TEST_PHOTO_GALLERY_MAIL"
G = vars(server)
OWNER = {"id": "photo-owner", "name": "Pat Owner", "email": "owner@example.invalid", "role": "admin"}
TODAY = server.business_today()
LINK = "https://sithappens.pixieset.com/bella-private-proofs/"
PIN = "7731"


@contextlib.contextmanager
def _mail(*, working=True, quiet=False, boom=False):
    sent = []
    saved = (email_service.RESEND_API_KEY, resend.Emails.send, email_service._is_in_quiet_hours)

    def _fake_send(params, options=None):
        if boom:
            raise RuntimeError("provider down")
        sent.append({"to": list(params.get("to") or []), "subject": params.get("subject"),
                     "html": params.get("html"), "key": (options or {}).get("idempotency_key")})
        return {"id": "fake-" + uuid.uuid4().hex[:6]}

    async def _quiet():
        return quiet

    email_service.RESEND_API_KEY = "test-key" if working else ""
    resend.Emails.send = _fake_send
    email_service._is_in_quiet_hours = _quiet
    try:
        yield sent
    finally:
        email_service.RESEND_API_KEY, resend.Emails.send, email_service._is_in_quiet_hours = saved


@pytest.fixture(autouse=True)
def _tidy():
    yield
    ids = [x["id"] for x in run(server.db.photo_galleries.find({"tag": TAG}, {"_id": 0, "id": 1}).to_list(None))]
    run(server.db.notification_log.delete_many({"gallery_id": {"$in": ids}}))
    run(server.db.email_outbox.delete_many({"on_success.meta.gallery_id": {"$in": ids}}))
    run(server.db.photo_galleries.delete_many({"tag": TAG}))
    for coll in ("services", "bookings", "clients"):
        run(server.db[coll].delete_many({"tag": TAG}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))


def _day(offset=0):
    return (TODAY + dt.timedelta(days=offset)).isoformat()


def _customer(name="Sarah Jones", email=True, login=True):
    """A customer on file. `login`: they have a portal login (the email then sends them to the portal,
    never the gallery's own link); without one the email carries the gallery link itself."""
    doc = {"id": str(uuid.uuid4()), "name": name, "tag": TAG,
           "email": f"{uuid.uuid4().hex[:10]}@example.invalid" if email else ""}
    run(server.db.clients.insert_one(dict(doc)))
    if login:
        run(server.db.users.insert_one({"id": str(uuid.uuid4()), "role": "client", "client_id": doc["id"], "name": f"{TAG} {name}",
                                        "email": doc["email"] or f"{uuid.uuid4().hex[:10]}@example.invalid", "password_hash": "x", "active": True}))
    return doc


def _session(customer, dog="Bella", **over):
    svc = {"id": str(uuid.uuid4()), "slug": f"studio-{uuid.uuid4().hex[:6]}", "name": "Standard Studio Portrait",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "active": True, "tag": TAG}
    run(server.db.services.insert_one(dict(svc)))
    doc = {"id": str(uuid.uuid4()), "client_id": customer["id"], "client_name": customer["name"],
           "dog_id": str(uuid.uuid4()), "dog_name": dog, "service_type": "photography", "service_id": svc["id"],
           "date": _day(0), "time": "10:00", "duration_minutes": 30, "status": "completed", "tag": TAG, **over}
    run(server.db.bookings.insert_one(dict(doc)))
    return doc


def _gallery(booking, **over):
    gal = run(galleries.attach(G, booking["id"], {"gallery_link": LINK, "gallery_pin": PIN, **over}, OWNER))
    run(server.db.photo_galleries.update_one({"id": gal["id"]}, {"$set": {"tag": TAG}}))
    return gal


def _refused(code, coro):
    with pytest.raises(HTTPException) as err:
        run(coro)
    assert err.value.status_code == code, err.value.detail
    return str(err.value.detail)


def _waiting(gallery_id):
    return run(server.db.email_outbox.find(
        {"on_success.meta.gallery_id": gallery_id, "status": "pending"}, {"_id": 0}).to_list(None))


def _events(booking):
    row = run(server.db.photo_sessions.find_one({"session_key": sessions.key_of(booking)}, {"_id": 0})) or {}
    return [e["kind"] for e in row.get("timeline") or []]


# ------------------------------------------------------------ publish and notify

def test_publish_and_notify_emails_the_customer_once_and_never_the_private_link():
    customer = _customer()
    b = _session(customer)
    gal = _gallery(b, expires_on=_day(30))
    assert gal["status"] == "draft" and gal["notification"]["state"] == "not_sent"
    assert "Publish" in _refused(409, galleries.notify(G, gal["id"], OWNER)), "a draft is nobody's to open yet"

    with _mail() as sent:
        out = run(server.admin_photo_gallery_deliver(gal["id"], OWNER))
        assert out["status"] == "published"
        assert out["notification"]["state"] == "sent" and out["notification"]["times_sent"] == 1
        assert len(sent) == 1 and sent[0]["to"] == [customer["email"]]
        mail = sent[0]
        assert "Bella" in mail["subject"] and "Standard Studio Portrait" in mail["html"]
        assert LINK not in mail["html"] and "pixieset" not in mail["html"].lower(), "the private link stays out of email"
        assert PIN not in mail["html"]
        if email_service.APP_PUBLIC_URL:
            assert "/portal?view=photography" in mail["html"]

        # A second press, a plain notify, and a publish after an unpublish: nothing more goes.
        run(server.admin_photo_gallery_deliver(gal["id"], OWNER))
        run(galleries.notify(G, gal["id"], OWNER))
        run(galleries.unpublish(G, gal["id"], OWNER))
        again = run(server.admin_photo_gallery_deliver(gal["id"], OWNER))
        assert len(sent) == 1 and again["notification"]["times_sent"] == 1

    log = run(server.db.notification_log.find({"gallery_id": gal["id"]}, {"_id": 0}).to_list(None))
    assert len(log) == 1 and log[0]["kind"] == "photo_gallery_ready" and log[0]["client_id"] == customer["id"]
    assert _events(b).count("gallery_notified") == 1
    assert run(sessions.detail(G, b["id"]))["status"] == "gallery_delivered"
    # The session page shows the same truth.
    assert run(galleries.for_session(G, b["id"], with_link=False))[0]["notification"]["state"] == "sent"


def test_resend_sends_exactly_one_more():
    customer = _customer()
    gal = _gallery(_session(customer))
    with _mail() as sent:
        run(galleries.deliver(G, gal["id"], OWNER))
        out = run(server.admin_photo_gallery_notify(gal["id"], PhotoGalleryNotifyIn(resend=True), OWNER))
        assert len(sent) == 2 and sent[0]["key"] != sent[1]["key"], "a new send, not the provider's deduped first one"
        assert out["notification"]["times_sent"] == 2 and out["notification"]["state"] == "sent"


def test_a_customer_with_no_email_still_gets_the_gallery_and_staff_are_told():
    customer = _customer(email=False)
    gal = _gallery(_session(customer))
    with _mail() as sent:
        out = run(galleries.deliver(G, gal["id"], OWNER))
        assert out["status"] == "published" and out["notification"]["state"] == "no_email" and sent == []
        assert "no email" in _refused(409, galleries.notify(G, gal["id"], OWNER, resend=True))
    assert len(run(galleries.client_list(G, customer["id"]))) == 1


# ------------------------------------------------------------ waiting emails

def test_an_email_held_overnight_says_waiting_and_goes_once_in_the_morning():
    customer = _customer()
    gal = _gallery(_session(customer))
    with _mail(quiet=True) as sent:
        out = run(galleries.deliver(G, gal["id"], OWNER))
        assert sent == [] and out["notification"] == {
            "state": "queued", "sent_at": None, "times_sent": 0, "held_for_quiet_hours": True}
        run(galleries.notify(G, gal["id"], OWNER))                # pressing again while it waits
        assert len(_waiting(gal["id"])) == 1
        row = _waiting(gal["id"])[0]
        assert LINK not in str(row) and PIN not in str(row), "the queue never holds the private link either"
    with _mail() as sent:
        # Only this customer's mail is counted: the queue may hold other tests' emails.
        run(email_service.process_email_outbox(server.db))
        assert len([m for m in sent if m["to"] == [customer["email"]]]) == 1
        run(email_service.process_email_outbox(server.db))
        assert len([m for m in sent if m["to"] == [customer["email"]]]) == 1
    assert run(galleries.for_session(G, gal["booking_id"], with_link=False))[0]["notification"]["state"] == "sent"


def test_a_waiting_email_is_dropped_when_the_gallery_is_taken_back():
    customer = _customer()
    for take_back in ("unpublish", "expire", "remove"):
        gal = _gallery(_session(customer, dog=take_back.title()))
        with _mail(working=False):                                 # email is down: it waits to be retried
            out = run(galleries.deliver(G, gal["id"], OWNER))
            assert out["notification"]["state"] == "queued" and out["notification"]["held_for_quiet_hours"] is False
        if take_back == "unpublish":
            run(galleries.unpublish(G, gal["id"], OWNER))
        elif take_back == "expire":
            run(server.db.photo_galleries.update_one({"id": gal["id"]}, {"$set": {"expires_on": _day(-1)}}))
        else:
            run(galleries.remove(G, gal["id"], OWNER))
        with _mail() as sent:
            run(email_service.process_email_outbox(server.db))
            assert sent == [], take_back
        assert _waiting(gal["id"]) == [], take_back


def test_resend_replaces_a_waiting_email_instead_of_adding_a_second():
    customer = _customer()
    gal = _gallery(_session(customer))
    with _mail(working=False):
        run(galleries.deliver(G, gal["id"], OWNER))
    with _mail() as sent:
        out = run(galleries.notify(G, gal["id"], OWNER, resend=True))
        assert len(sent) == 1 and out["notification"]["state"] == "sent" and _waiting(gal["id"]) == []
        run(email_service.process_email_outbox(server.db))
        assert len(sent) == 1


def test_a_send_that_can_neither_go_nor_wait_is_reported_not_hidden():
    customer = _customer()
    gal = _gallery(_session(customer))
    saved = email_service._queue_email

    async def _no_queue(**_kw):
        return False

    email_service._queue_email = _no_queue
    try:
        with _mail(boom=True):
            run(galleries.publish(G, gal["id"], OWNER))
            assert "could not be sent" in _refused(424, galleries.notify(G, gal["id"], OWNER))
    finally:
        email_service._queue_email = saved
    after = run(galleries.for_session(G, gal["booking_id"], with_link=False))[0]
    assert after["status"] == "published" and after["notification"]["state"] == "not_sent"


# ------------------------------------------------------------ expiry reminder

def _backdate(gallery_id, days=3):
    when = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)).isoformat()
    run(server.db.photo_galleries.update_one({"id": gallery_id}, {"$set": {"published_at": when}}))


def _reminders(gallery_id):
    return run(server.db.notification_log.find(
        {"gallery_id": gallery_id, "kind": "photo_gallery_expiring"}, {"_id": 0}).to_list(None))


def test_one_closing_soon_reminder_per_expiry_date():
    assert studio_settings.config({})["expiry_reminder_days"] == 7
    customer = _customer()
    soon = _gallery(_session(customer, dog="Soon"), expires_on=_day(5))
    later = _gallery(_session(customer, dog="Later"), expires_on=_day(40))
    fresh = _gallery(_session(customer, dog="Fresh"), expires_on=_day(3))      # published today
    draft = _gallery(_session(customer, dog="Draft"), expires_on=_day(5))
    with _mail() as sent:
        for gal in (soon, later, fresh):
            run(galleries.publish(G, gal["id"], OWNER))
        _backdate(soon["id"]), _backdate(later["id"])
        run(galleries.run_expiry_reminders(G))
        mine = [m for m in sent if m["to"] == [customer["email"]]]
        assert len(mine) == 1 and "Soon" in mine[0]["subject"] and _day(5) in mine[0]["html"]
        assert LINK not in mine[0]["html"] and PIN not in mine[0]["html"]
        run(galleries.run_expiry_reminders(G))                                    # tomorrow's run
        assert len([m for m in sent if m["to"] == [customer["email"]]]) == 1
        assert len(_reminders(soon["id"])) == 1 and not _reminders(later["id"]) + _reminders(fresh["id"]) + _reminders(draft["id"])
        # The date is moved out and comes round again: that is a new date to remind about.
        run(galleries.update(G, soon["id"], {"expires_on": _day(6)}, OWNER))
        run(galleries.run_expiry_reminders(G))
        assert len(_reminders(soon["id"])) == 2
    # The "ready" state is its own thing: a reminder is not counted as the ready email.
    assert run(galleries.for_session(G, soon["booking_id"], with_link=False))[0]["notification"]["state"] == "not_sent"


def test_the_owner_can_turn_reminders_off_and_the_setting_survives_an_older_save():
    before = run(studio_settings.live_config(G))
    customer = _customer()
    gal = _gallery(_session(customer), expires_on=_day(2))
    try:
        saved = run(studio_settings.save(G, {**before, "expiry_reminder_days": 0}))
        assert saved["expiry_reminder_days"] == 0
        # A save that doesn't mention it (an older screen) leaves it alone.
        older = {k: v for k, v in before.items() if k != "expiry_reminder_days"}
        assert run(studio_settings.save(G, older))["expiry_reminder_days"] == 0
        with _mail() as sent:
            run(galleries.publish(G, gal["id"], OWNER))
            _backdate(gal["id"])
            assert run(galleries.run_expiry_reminders(G)) == {"sent": 0}
            assert [m for m in sent if m["to"] == [customer["email"]]] == []
    finally:
        run(studio_settings.save(G, before))
    assert run(studio_settings.live_config(G))["expiry_reminder_days"] == before["expiry_reminder_days"]


# ------------------------------------------------------------ wiring

def test_the_emails_are_editable_templates_and_the_reminder_runs_daily():
    slugs = {t["slug"]: t for t in TEMPLATES}
    for slug in ("photo_gallery_ready", "photo_gallery_expiring"):
        assert slugs[slug]["audience"] == "client" and "{{pet_names}}" in slugs[slug]["default_subject"]
    assert "photo_gallery_expiry" in [name for name, _fn in server._scheduler_jobs()]


def _login(role, staff_role=None):
    uid = str(uuid.uuid4())
    doc = {"id": uid, "role": role, "name": f"{TAG} {staff_role or role}", "email": f"{uuid.uuid4().hex[:10]}@example.invalid",
           "password_hash": "x", "active": True, "token_version": 0}
    if staff_role:
        doc["staff_role"] = staff_role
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


def test_only_gallery_staff_can_publish_and_email():
    customer = _customer()
    gal = _gallery(_session(customer))
    desk = _login("employee", "front_desk")
    run(server.db.users.update_one({"id": desk["id"]}, {"$set": {"permission_overrides": {"photo_sessions": True}}}))
    with _mail() as sent:
        for who, code in ((desk, 403), (None, 401)):
            assert _call("POST", f"/admin/photography/galleries/{gal['id']}/deliver", who).status_code == code
            assert _call("POST", f"/admin/photography/galleries/{gal['id']}/notify", who, {"resend": True}).status_code == code
        assert sent == []
        res = _call("POST", f"/admin/photography/galleries/{gal['id']}/deliver", _login("admin"))
        assert res.status_code == 200 and res.json()["notification"]["state"] == "sent" and len(sent) == 1


# ------------------------------------------------------------ a customer with no portal login

def test_a_customer_with_no_portal_login_gets_the_gallery_link_itself_and_its_pin():
    """Owner's choice (2026-12): most people photographed at the studio have no account, and a
    sign-in they don't have would stop them at the door. Their email's button is the gallery itself."""
    walk_in = _customer("Walk In", login=False)
    gal = _gallery(_session(walk_in), expires_on=_day(30))
    with _mail() as sent:
        out = run(server.admin_photo_gallery_deliver(gal["id"], OWNER))
        assert out["notification"]["state"] == "sent" and len(sent) == 1
        mail = sent[0]["html"]
        assert f'href="{LINK}"' in mail, "the button opens the gallery itself"
        assert PIN in mail and "Gallery PIN" in mail, "the gallery asks for its PIN, so the email says it"
        assert "/portal?view=photography" not in mail and "Sign in to view" not in mail
        assert "Tap the button to open it" in mail

    # Their closing-soon reminder links the gallery too.
    run(server.db.photo_galleries.update_one({"id": gal["id"]}, {"$set": {"expires_on": _day(5)}}))
    _backdate(gal["id"])
    with _mail() as sent:
        run(galleries.run_expiry_reminders(G))
        mine = [m for m in sent if m["to"] == [walk_in["email"]]]
        assert len(mine) == 1 and f'href="{LINK}"' in mine[0]["html"] and PIN in mine[0]["html"]

    # Once they make a portal login, the next email goes back to the portal and keeps the link out.
    run(server.db.users.insert_one({"id": str(uuid.uuid4()), "role": "client", "client_id": walk_in["id"], "name": f"{TAG} Walk In",
                                    "email": walk_in["email"], "password_hash": "x", "active": True}))
    with _mail() as sent:
        run(galleries.notify(G, gal["id"], OWNER, resend=True))
        assert LINK not in sent[0]["html"] and PIN not in sent[0]["html"]


def test_a_waiting_email_with_the_gallery_link_is_dropped_if_the_link_changes_before_it_goes():
    walk_in = _customer("Night Owl", login=False)
    gal = _gallery(_session(walk_in))
    with _mail(quiet=True):
        out = run(server.admin_photo_gallery_deliver(gal["id"], OWNER))
    assert out["notification"]["state"] == "queued"
    row = _waiting(gal["id"])[0]
    assert row["on_success"]["meta"]["url"] == LINK
    assert run(email_service._outbox_row_still_wanted(row["on_success"])) is True
    assert run(email_service._hold_guard_ok(row["guard"])) is True
    # Staff correct the link overnight: the email carrying the old one must not go in the morning.
    run(galleries.update(G, gal["id"], {"gallery_link": "https://sithappens.pixieset.com/bella-corrected/"}, OWNER))
    assert run(email_service._outbox_row_still_wanted(row["on_success"])) is False
    assert run(email_service._hold_guard_ok(row["guard"])) is False, "held for Quiet Hours: dropped by the same rule"
