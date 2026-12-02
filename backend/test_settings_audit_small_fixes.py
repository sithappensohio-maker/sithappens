"""Two small fixes from the Settings audit (2026-12-02).

- The public website is told daycare's own hours, so the homepage daycare card
  doesn't print Business Hours when the two differ (item 12).
- A marketing QR code's tag goes on the link as ?src=, not ?ref=, which is the
  referral-code parameter (item 10).
"""
import contextlib

import httpx

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run

_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
ADMIN = {"id": "TEST_SETTINGS_AUDIT-admin", "role": "admin", "name": "QA", "email": "qa@example.com"}


@contextlib.contextmanager
def _settings(**patch):
    run(server.get_settings())
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0}))
    run(server.db.settings.update_one({"id": "global"}, {"$set": patch}))
    try:
        yield
    finally:
        run(server.db.settings.replace_one({"id": "global"}, before))


def _day(open_t, close_t, closed=False):
    return {"open": open_t, "close": close_t, "closed": closed}


def test_the_public_site_gets_daycares_own_hours_not_business_hours():
    business = {d: _day("07:00", "19:00") for d in ("monday", "tuesday", "saturday")}
    daycare = {"monday": _day("08:00", "17:00"), "saturday": _day("08:00", "12:00", closed=True)}   # no Tuesday row
    with _settings(business_hours=business, service_hours={"daycare": daycare}):
        body = run(_http.get("/api/public/site")).json()
    assert body["business_hours"]["monday"]["open"] == "07:00"          # unchanged, still sent
    assert body["daycare_hours"]["monday"] == _day("08:00", "17:00")
    assert body["daycare_hours"]["saturday"]["closed"] is True
    assert body["daycare_hours"]["tuesday"] == _day("07:00", "19:00")   # no row of its own: the business day


def test_a_qr_tag_is_sent_as_src_never_as_the_referral_parameter(monkeypatch):
    monkeypatch.setenv("APP_PUBLIC_URL", "https://example.test/")
    res = run(server.admin_marketing_qr(size=256, ref="flyer 1", _=ADMIN))
    assert res.headers["X-QR-Target-Url"] == "https://example.test?src=flyer%201"
    assert "ref=" not in res.headers["X-QR-Target-Url"]
    plain = run(server.admin_marketing_qr(size=256, ref=None, _=ADMIN))
    assert plain.headers["X-QR-Target-Url"] == "https://example.test"
