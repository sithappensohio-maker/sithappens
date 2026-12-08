"""The ShootProof connection (domains/photography/shootproof.py).

ShootProof itself is faked: these never leave the machine. What they pin:

  * nothing is offered until the server has the App ID, and the sign-in the
    owner is sent to is exactly what ShootProof's pages ask for, with no
    secret in it (ShootProof issues none);
  * coming back connected saves BOTH keys sealed (never readable in the
    database, never sent to a screen), names the account and picks the
    studio's default brand;
  * only the owner's login can connect, and a stale, forged or refused
    return connects nothing;
  * a key about to run out is renewed before it is used, and the NEW refresh
    key ShootProof hands back replaces the old one;
  * ShootProof refusing a key renews it once and asks again; refusing the
    renewal marks the connection as needing to be connected again, and says
    so; a renewal that lost a race to another request is not a broken one;
  * disconnecting throws the keys away, and they are never in a backup.
"""
import asyncio
import datetime as dt
import uuid
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import shootproof

TAG = "TEST_PHOTO_SHOOTPROOF"
G = vars(server)
APP_ID = "test-app-id-0001"
RETURN = "https://app.example.test/api/photography/shootproof/callback"


class _Reply:
    def __init__(self, status, body=None, text=""):
        self.status_code, self._body = status, body
        self.text = text or (str(body) if body is not None else "")
        self.content = b"x" if (body is not None or text) else b""

    def json(self):
        if self._body is None:
            raise ValueError("no json")
        return self._body


class _FakeShootProof:
    """ShootProof's token address and Studio API, as far as the connection uses them."""

    def __init__(self):
        self.codes = {"good-code"}
        self.n = 0
        self.refresh_tokens = set()      # the refresh tokens that still work (each works once)
        self.access_tokens = set()
        self.token_calls, self.api_calls = [], []
        self.me = {"type": "user", "id": 7, "email": "studio@example.test", "firstName": "Pat", "lastName": "Owner"}
        self.brands = [{"id": 501, "name": "Second Studio", "isDefault": False}, {"id": 500, "name": "Sit Happens Photography", "isDefault": True}]
        self.fail_api = {}               # path -> _Reply
        self.refuse_refresh = False
        self.offline = False

    def _issue(self):
        self.n += 1
        access, refresh = f"access-{self.n}", f"refresh-{self.n}"
        self.access_tokens.add(access)
        self.refresh_tokens.add(refresh)
        return _Reply(200, {"access_token": access, "refresh_token": refresh, "expires_in": 1209600, "scope": "studio", "token_type": "bearer"})

    async def post_form(self, url, data):
        assert url == shootproof.TOKEN_URL
        self.token_calls.append(dict(data))
        if self.offline:
            raise httpx.ConnectError("offline")
        if data["grant_type"] == "authorization_code":
            if data.get("code") not in self.codes:
                return _Reply(400, {"error": "invalid_grant"})
            self.codes.discard(data["code"])   # a code works once
            return self._issue()
        if self.refuse_refresh or data.get("refresh_token") not in self.refresh_tokens:
            return _Reply(400, {"error": "invalid_grant", "error_description": "The refresh token is invalid."})
        self.refresh_tokens.discard(data["refresh_token"])   # ...and so does a refresh token
        return self._issue()

    async def send(self, method, url, token, *, params=None, body=None):
        path = url.replace(shootproof.API_URL, "")
        self.api_calls.append((method, path, token))
        if self.offline:
            raise httpx.ConnectError("offline")
        if token not in self.access_tokens:
            return _Reply(401, {"status": 401, "title": "Unauthorized", "detail": "No authorization credentials provided."})
        if path in self.fail_api:
            return self.fail_api[path]
        if path == "/me":
            return _Reply(200, self.me)
        if path == "/brand":
            return _Reply(200, {"items": self.brands, "meta": {"totalItems": len(self.brands)}})
        return _Reply(404, {"status": 404, "title": "Not Found", "detail": "Nothing here."})


@pytest.fixture
def sp(monkeypatch):
    fake = _FakeShootProof()
    monkeypatch.setattr(shootproof, "_post_form", fake.post_form)
    monkeypatch.setattr(shootproof, "_send", fake.send)
    monkeypatch.setenv("SHOOTPROOF_CLIENT_ID", APP_ID)
    monkeypatch.delenv("SHOOTPROOF_REDIRECT_URI", raising=False)
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    run(server.db[shootproof.COLLECTION].delete_many({}))
    yield fake
    run(server.db[shootproof.COLLECTION].delete_many({}))
    run(server.db.users.delete_many({"name": {"$regex": f"^{TAG} "}}))


def _user(role="admin", **more):
    doc = {"id": str(uuid.uuid4()), "role": role, "name": f"{TAG} {role}", "email": f"{uuid.uuid4().hex[:10]}@example.test",
           "password_hash": "x", "active": True, "token_version": 0, **more}
    run(server.db.users.insert_one(dict(doc)))
    return doc


def _row():
    return run(server.db[shootproof.COLLECTION].find_one({"id": shootproof.ROW_ID}, {"_id": 0}))


def _came_back(sp, owner, code="good-code", **over):
    """The owner presses Connect and ShootProof sends their browser back."""
    url = run(server.admin_photo_shootproof_connect(owner))["url"]
    state = parse_qs(urlsplit(url).query)["state"][0]
    back = run(server.photo_shootproof_callback(**{"code": code, "state": state, "error": "", **over}))
    return url, back.headers["location"]


def _age_access_token(left):
    """Make the saved access token have this long left."""
    run(server.db[shootproof.COLLECTION].update_one(
        {"id": shootproof.ROW_ID}, {"$set": {"access_expires_at": (dt.datetime.now(dt.timezone.utc) + left).isoformat()}}))


# ───────────────────────────── setting up and connecting

def test_nothing_is_offered_until_the_server_has_the_app_id(sp, monkeypatch):
    monkeypatch.delenv("SHOOTPROOF_CLIENT_ID")
    owner = _user()
    shown = run(server.admin_photo_shootproof(owner))
    assert (shown["configured"], shown["connected"], shown["needs_reconnect"]) == (False, False, False)
    with pytest.raises(HTTPException) as err:
        run(server.admin_photo_shootproof_connect(owner))
    assert err.value.status_code == 409 and "isn't set up on the server" in err.value.detail
    assert run(shootproof.connected(G)) is False


def test_the_owner_connects_and_both_keys_are_sealed_and_never_shown(sp):
    owner = _user()
    url, landed = _came_back(sp, owner)

    # The sign-in page is exactly what ShootProof's pages ask for.
    parts = urlsplit(url)
    asked = {k: v[0] for k, v in parse_qs(parts.query).items()}
    assert f"{parts.scheme}://{parts.netloc}{parts.path}" == "https://auth.shootproof.com/oauth2/authorization/new"
    assert (asked["response_type"], asked["client_id"], asked["redirect_uri"], asked["scope"]) == ("code", APP_ID, RETURN, "studio")
    assert set(asked) == {"response_type", "client_id", "redirect_uri", "scope", "state"}

    # The code is swapped with the App ID and the return address, and no secret (ShootProof issues none).
    swap = sp.token_calls[0]
    assert swap == {"grant_type": "authorization_code", "client_id": APP_ID, "code": "good-code", "redirect_uri": RETURN, "scope": "studio"}
    assert landed == "https://app.example.test/admin/photography?shootproof=connected"

    # Both keys are kept, sealed: nothing readable in the database.
    row = _row()
    assert row["access_token"] != "access-1" and row["refresh_token"] != "refresh-1"
    assert "access-1" not in str(row) and "refresh-1" not in str(row)
    assert (shootproof._unseal(G, row["access_token"]), shootproof._unseal(G, row["refresh_token"])) == ("access-1", "refresh-1")
    assert row["connected_by"] == owner["id"] and row["access_expires_at"] > server.now_iso()

    # The screen is told who and which studio, and never a key.
    shown = run(server.admin_photo_shootproof(owner))
    assert (shown["configured"], shown["connected"], shown["needs_reconnect"], shown["last_error"]) == (True, True, False, "")
    assert (shown["account"], shown["account_name"]) == ("studio@example.test", "Pat Owner")
    assert shown["brand"] == {"id": "500", "name": "Sit Happens Photography", "is_default": True}, "the studio's default brand"
    assert [b["id"] for b in shown["brands"]] == ["501", "500"] and shown["redirect_uri"] == RETURN
    assert "token" not in " ".join(shown) and "access-1" not in str(shown) and "refresh-1" not in str(shown)
    assert run(shootproof.connected(G)) is True and run(shootproof.brand_id(G)) == "500"
    # The studio's API is asked with the bearer token.
    assert sp.api_calls == [("GET", "/me", "access-1"), ("GET", "/brand", "access-1")]

    # The same code can't be used a second time (pressing Back and returning).
    _url, again = _came_back(sp, owner, code="good-code")
    assert "shootproof=failed" in again and "didn%27t+accept+that+sign-in" in again
    assert shootproof._unseal(G, _row()["refresh_token"]) == "refresh-1", "the working connection is left alone"


def test_only_the_owners_login_connects_and_a_stale_or_forged_or_refused_return_connects_nothing(sp):
    owner, staff = _user(), _user("employee", staff_role="manager")
    for call in (server.admin_photo_shootproof_connect, server.admin_photo_shootproof_check, server.admin_photo_shootproof_disconnect):
        with pytest.raises(HTTPException) as err:
            run(call(staff))
        assert err.value.status_code == 403 and "Only the owner's login" in err.value.detail
    with pytest.raises(HTTPException) as err:
        run(server.admin_photo_shootproof_brand(server.PhotoShootProofBrandIn(brand_id="500"), staff))
    assert err.value.status_code == 403

    def back(**kw):
        return run(server.photo_shootproof_callback(**{"code": "good-code", "state": "", "error": "", **kw})).headers["location"]

    # A return nobody here started, one that took too long, one started for something else, and one for a staff login.
    assert "shootproof=failed" in back(state="not-a-state")
    old = server.jwt.encode({"kind": shootproof.STATE_KIND, "sub": owner["id"], "exp": dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=1)},
                            server.JWT_SECRET, algorithm=server.JWT_ALG)
    assert "took+too+long" in back(state=old)
    other = server.jwt.encode({"kind": "video_meet_connect", "sub": owner["id"], "exp": dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=5)},
                              server.JWT_SECRET, algorithm=server.JWT_ALG)
    assert "didn%27t+start+here" in back(state=other)
    theirs = server.jwt.encode({"kind": shootproof.STATE_KIND, "sub": staff["id"], "exp": dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=5)},
                               server.JWT_SECRET, algorithm=server.JWT_ALG)
    assert "Only+the+owner" in back(state=theirs)
    # The owner said no on ShootProof's screen.
    assert "You+didn%27t+allow+it" in back(code="", error="access_denied")
    assert _row() is None and sp.token_calls == [], "nothing was connected, and ShootProof was never asked for keys"

    # ShootProof unreachable while swapping the code: nothing is saved, and it says so.
    sp.offline = True
    _url, landed = _came_back(sp, owner)
    assert "shootproof=failed" in landed and "couldn%27t+be+reached" in landed and _row() is None


# ───────────────────────────── keeping it working

def test_a_key_about_to_run_out_is_renewed_first_and_the_new_refresh_key_replaces_the_old(sp):
    owner = _user()
    _came_back(sp, owner)
    sp.api_calls.clear()

    # Plenty of time left: the saved key is used as it is.
    assert run(shootproof.call(G, "GET", "/me"))["email"] == "studio@example.test"
    assert len(sp.token_calls) == 1 and sp.api_calls == [("GET", "/me", "access-1")]

    # Less than a day left: renewed before it is used.
    _age_access_token(dt.timedelta(hours=3))
    run(shootproof.call(G, "GET", "/me"))
    assert sp.token_calls[-1] == {"grant_type": "refresh_token", "refresh_token": "refresh-1", "scope": "studio"}
    assert sp.api_calls[-1] == ("GET", "/me", "access-2")
    row = _row()
    assert (shootproof._unseal(G, row["access_token"]), shootproof._unseal(G, row["refresh_token"])) == ("access-2", "refresh-2")
    # The next renewal uses the NEW refresh key: the old one would be refused.
    _age_access_token(dt.timedelta(hours=3))
    run(shootproof.call(G, "GET", "/me"))
    assert sp.token_calls[-1]["refresh_token"] == "refresh-2" and shootproof._unseal(G, _row()["refresh_token"]) == "refresh-3"
    assert run(server.admin_photo_shootproof(owner))["connected"] is True

    # Many requests at once when the key has run out renew it once between them.
    _age_access_token(dt.timedelta(minutes=-5))
    before = len(sp.token_calls)

    async def burst():
        return await asyncio.gather(*[shootproof.call(G, "GET", "/me") for _ in range(5)])
    assert all(r["email"] == "studio@example.test" for r in run(burst()))
    assert len(sp.token_calls) == before + 1


def test_a_refused_key_is_renewed_once_and_a_refused_renewal_says_connect_again(sp):
    owner = _user()
    _came_back(sp, owner)

    # ShootProof stops accepting the access key early (revoked on their side): renew once, ask again.
    sp.access_tokens.discard("access-1")
    sp.api_calls.clear()
    assert run(shootproof.call(G, "GET", "/me"))["email"] == "studio@example.test"
    assert [c[2] for c in sp.api_calls] == ["access-1", "access-2"]
    assert run(server.admin_photo_shootproof(owner))["connected"] is True

    # ShootProof unreachable: an error, but the connection is not called broken.
    sp.offline = True
    with pytest.raises(shootproof.ShootProofError) as err:
        run(shootproof.call(G, "GET", "/me"))
    assert err.value.reconnect is False and run(server.admin_photo_shootproof(owner))["connected"] is True
    sp.offline = False

    # An ordinary refusal (not about the keys) is passed on in ShootProof's words, and breaks nothing.
    sp.fail_api["/me"] = _Reply(403, {"status": 403, "title": "Forbidden", "detail": "You do not have permission to access the requested resource."})
    with pytest.raises(shootproof.ShootProofError) as err:
        run(shootproof.call(G, "GET", "/me"))
    assert "error 403" in str(err.value) and "do not have permission" in str(err.value) and err.value.reconnect is False
    shown = run(server.admin_photo_shootproof_check(owner))   # the Check button says what went wrong, and never raises
    assert shown["connected"] is True and "error 403" in shown["last_error"]
    sp.fail_api.clear()
    assert run(server.admin_photo_shootproof_check(owner))["last_error"] == ""

    # The renewal itself is refused: the access is gone. Say so, and stop trying.
    _age_access_token(dt.timedelta(minutes=-5))
    sp.refuse_refresh = True
    with pytest.raises(shootproof.ShootProofError) as err:
        run(shootproof.call(G, "GET", "/me"))
    assert err.value.reconnect is True
    shown = run(server.admin_photo_shootproof(owner))
    assert (shown["connected"], shown["needs_reconnect"]) == (False, True) and "Connect ShootProof again" in shown["last_error"]
    asked = len(sp.token_calls)
    with pytest.raises(shootproof.ShootProofError):
        run(shootproof.call(G, "GET", "/me"))
    assert len(sp.token_calls) == asked, "a broken connection is not retried on every request"
    with pytest.raises(shootproof.ShootProofError):
        run(shootproof.brand_id(G))

    # Connecting again puts it right.
    sp.refuse_refresh = False
    sp.codes.add("second-code")
    _came_back(sp, owner, code="second-code")
    assert run(server.admin_photo_shootproof(owner))["connected"] is True and run(shootproof.brand_id(G)) == "500"


def test_a_renewal_that_lost_a_race_uses_what_the_winner_saved_and_is_not_called_broken(sp):
    owner = _user()
    _came_back(sp, owner)
    stale = _row()   # what a second server process read a moment ago
    _age_access_token(dt.timedelta(minutes=-5))
    run(shootproof.call(G, "GET", "/me"))                    # the winner renews: refresh-1 is used up, refresh-2 is saved
    assert shootproof._unseal(G, _row()["refresh_token"]) == "refresh-2"
    # The loser renews with the copy it read: ShootProof refuses refresh-1, and the saved keys are used instead.
    assert run(shootproof._renew(G, stale)) == "access-2"
    assert run(server.admin_photo_shootproof(owner))["connected"] is True


# ───────────────────────────── which studio, and leaving

def test_the_studio_is_the_default_brand_or_the_owners_choice_and_connecting_survives_a_studio_it_cant_read_yet(sp):
    owner = _user()
    # Connected, but the studio's details can't be read at that moment: the connection stands and says what to do.
    sp.fail_api["/brand"] = _Reply(500, {"status": 500, "title": "Internal Server Error", "detail": "An error occurred on the server."})
    _url, landed = _came_back(sp, owner)
    shown = run(server.admin_photo_shootproof(owner))
    assert "shootproof=connected" in landed and shown["connected"] is True and shown["brand"] is None
    assert "couldn't be read yet" in shown["last_error"] and "Check the connection" in shown["last_error"]
    with pytest.raises(shootproof.ShootProofError) as err:
        run(shootproof.brand_id(G))
    assert "Choose which ShootProof studio" in str(err.value)

    # Several brands and none marked default: nothing is guessed.
    sp.fail_api.clear()
    sp.brands = [{"id": 501, "name": "Second Studio", "isDefault": False}, {"id": 502, "name": "Third Studio", "isDefault": False}]
    shown = run(server.admin_photo_shootproof_check(owner))
    assert shown["brand"] is None and len(shown["brands"]) == 2 and shown["last_error"] == ""
    with pytest.raises(HTTPException) as err:
        run(server.admin_photo_shootproof_brand(server.PhotoShootProofBrandIn(brand_id="999"), owner))
    assert err.value.status_code == 400
    chosen = run(server.admin_photo_shootproof_brand(server.PhotoShootProofBrandIn(brand_id="502"), owner))
    assert chosen["brand"] == {"id": "502", "name": "Third Studio", "is_default": False} and run(shootproof.brand_id(G)) == "502"
    # The choice is kept when the list is read again, and dropped only if that brand is gone.
    assert run(server.admin_photo_shootproof_check(owner))["brand"]["id"] == "502"
    sp.brands = [{"id": 501, "name": "Only Studio", "isDefault": False}]
    assert run(server.admin_photo_shootproof_check(owner))["brand"] == {"id": "501", "name": "Only Studio", "is_default": False}, "the only one there is"


def test_disconnecting_throws_the_keys_away_and_they_are_never_in_a_backup(sp):
    owner = _user()
    _came_back(sp, owner)
    assert _row() is not None
    shown = run(server.admin_photo_shootproof_disconnect(owner))
    assert (shown["configured"], shown["connected"], shown["needs_reconnect"], shown["account"], shown["brand"]) == (True, False, False, "", None)
    assert _row() is None and run(shootproof.connected(G)) is False
    with pytest.raises(shootproof.ShootProofError):
        run(shootproof.call(G, "GET", "/me"))
    assert shootproof.COLLECTION in server.BACKUP_EXCLUDED and shootproof.COLLECTION not in server.BACKUP_COLLECTIONS
    # A key sealed with a different server secret can't be read: it asks to be connected again rather than failing oddly.
    _came_back_again = sp.codes.add("third-code") or _came_back(sp, owner, code="third-code")
    run(server.db[shootproof.COLLECTION].update_one({"id": shootproof.ROW_ID}, {"$set": {"refresh_token": "not-a-sealed-value", "access_token": "nor-this"}}))
    with pytest.raises(shootproof.ShootProofError) as err:
        run(shootproof.call(G, "GET", "/me"))
    assert err.value.reconnect is True and run(server.admin_photo_shootproof(owner))["needs_reconnect"] is True
