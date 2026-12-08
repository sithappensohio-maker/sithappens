"""The studio's ShootProof account, connected to this app.

Until now a ShootProof gallery was only a link staff pasted in. Connecting
lets the app talk to ShootProof itself, on the owner's behalf. This file is
the connection and nothing else: signing in, keeping the access safe, and
saying whether it still works. What the connection is USED for (making a
session's gallery, reading orders) is built on top of `call()`.

How it fits together:

  * the owner presses "Connect ShootProof" once (Photography Studio →
    Settings). Their browser goes to ShootProof's own sign-in page, they
    allow this app, and ShootProof sends them back with a one-time code;
  * that code is swapped for two keys: an access token (good for two weeks)
    and a refresh token (used to get the next access token). ShootProof's
    own words: they "MUST be treated just like a user's password" and
    encrypted at rest. Both are kept sealed with this server's own secret,
    in their own collection, never in a backup, never sent to a screen;
  * ShootProof gives a NEW refresh token each time one is used, so the two
    are always saved together, and a refresh that loses a race reads what
    the winner saved instead of calling the connection broken;
  * a sign-in is not tied to one studio "brand", so after connecting the app
    lists the brands the account can use and works with the default one
    (the owner can pick another when there are several).

Nothing here is needed for the app to run. Not set up, not connected, or
ShootProof unreachable: galleries are pasted in as links, as before.

Server setup: one environment variable, SHOOTPROOF_CLIENT_ID, the App ID
ShootProof issued for this app. ShootProof issues no client secret: its
sign-in identifies the app by that ID and by the return address, which must
be one of the addresses registered with them (`redirect_uri()` below).

ShootProof's own pages this follows: developer.shootproof.com, "Authorization"
(the sign-in), "Authentication" (the bearer token), "Service Description"
(GET /studio is the one address that never changes), the Studio API
reference for /studio/me and /studio/brand, and "Errors".
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode

import httpx
import jwt
from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException

_log = logging.getLogger(__name__)

AUTH_URL = "https://auth.shootproof.com/oauth2/authorization/new"
TOKEN_URL = "https://auth.shootproof.com/oauth2/authorization/token"
API_URL = "https://api.shootproof.com/studio"
MEDIA_TYPE = "application/vnd.shootproof+json"
SCOPE = "studio"
REQUEST_TIMEOUT_SECONDS = 20.0
STATE_MINUTES = 15            # how long the owner has to finish ShootProof's screens
STATE_KIND = "photo_shootproof_connect"
COLLECTION = "photo_shootproof_connection"
ROW_ID = "shootproof"
# An access token lasts two weeks. It is renewed once it has less than this left,
# so a request never starts with a token about to run out.
RENEW_WITH_LESS_THAN = timedelta(days=1)
MAX_BRANDS = 50


class ShootProofError(RuntimeError):
    """ShootProof could not do what was asked. `reconnect` says the saved
    access no longer works and the owner must press Connect again."""

    def __init__(self, message: str, *, reconnect: bool = False):
        self.reconnect = reconnect
        super().__init__(message)


def _client_id() -> str:
    return os.environ.get("SHOOTPROOF_CLIENT_ID", "").strip()


def configured() -> bool:
    """Whether the server has been given this app's ShootProof App ID."""
    return bool(_client_id())


def app_url() -> str:
    return (os.environ.get("APP_PUBLIC_URL") or "http://localhost:3000").rstrip("/")


def redirect_uri() -> str:
    """Where ShootProof sends the owner back to. It must be one of the return
    addresses registered with ShootProof for this app, exactly."""
    return os.environ.get("SHOOTPROOF_REDIRECT_URI", "").strip() or f"{app_url()}/api/photography/shootproof/callback"


def _fernet(g: dict) -> Fernet:
    material = (g["JWT_SECRET"] + "|photo-shootproof-token-v1").encode()
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(material).digest()))


def _seal(g: dict, secret: str) -> str:
    return _fernet(g).encrypt(secret.encode()).decode()


def _unseal(g: dict, sealed: Any) -> Optional[str]:
    try:
        return _fernet(g).decrypt(str(sealed or "").encode()).decode()
    except (InvalidToken, ValueError, TypeError):
        return None


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _when(raw: Any) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(str(raw))
    except (TypeError, ValueError):
        return None


async def _row(g: dict) -> Optional[dict]:
    return await g["db"][COLLECTION].find_one({"id": ROW_ID}, {"_id": 0})


async def connected(g: dict) -> bool:
    row = await _row(g)
    return bool(configured() and row and row.get("refresh_token") and not row.get("broken"))


def _brand_view(raw: Any) -> Optional[dict]:
    if not isinstance(raw, dict) or raw.get("id") in (None, ""):
        return None
    return {"id": str(raw["id"]), "name": str(raw.get("name") or "")[:200], "is_default": bool(raw.get("is_default"))}


async def status(g: dict) -> dict:
    """What the Settings screen shows. Never a key."""
    row = await _row(g) or {}
    has_key = bool(row.get("refresh_token"))
    brands = [b for b in (_brand_view(x) for x in row.get("brands") or []) if b]
    chosen = next((b for b in brands if b["id"] == str(row.get("brand_id") or "")), None)
    return {
        "configured": configured(),
        "connected": bool(configured() and has_key and not row.get("broken")),
        "needs_reconnect": bool(has_key and row.get("broken")),
        "account": row.get("account") or "",
        "account_name": row.get("account_name") or "",
        "brand": chosen,                      # the studio brand the app works with (None until it is known)
        "brands": brands,
        "connected_at": row.get("connected_at") or "",
        "last_checked_at": row.get("last_checked_at") or "",
        "last_error": row.get("last_error") or "",
        "last_error_at": row.get("last_error_at") or "",
        "redirect_uri": redirect_uri(),
    }


# ───────────────────────────────────────────── talking to ShootProof

async def _post_form(url: str, data: Dict[str, Any]) -> httpx.Response:
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as http:
        return await http.post(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"})


async def _send(method: str, url: str, token: str, *, params: Optional[dict] = None, body: Optional[dict] = None) -> httpx.Response:
    headers = {"Authorization": f"Bearer {token}", "Accept": MEDIA_TYPE}
    if body is not None:
        headers["Content-Type"] = MEDIA_TYPE   # required on every write, or ShootProof answers 415
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as http:
        return await http.request(method, url, headers=headers, params=params, json=body)


def _problem(resp: httpx.Response) -> str:
    """ShootProof's own sentence for an error (application/problem+json), kept short."""
    try:
        body = resp.json()
    except ValueError:
        return ""
    if not isinstance(body, dict):
        return ""
    said = str(body.get("detail") or body.get("error_description") or body.get("title") or body.get("error") or "")[:240]
    # `info` is where ShootProof says WHICH part of a request it didn't accept. It is the only clue to a
    # refusal nobody here can look up (their support answers no API questions), so it is shown, kept short.
    info = body.get("info")
    if isinstance(info, (dict, list)) and info:
        try:
            said = f"{said} Details: {json.dumps(info, default=str)[:200]}".strip()
        except (TypeError, ValueError):
            pass
    return said


# ───────────────────────────────────────────── connecting

def connect_url(g: dict, user: dict) -> str:
    """ShootProof's sign-in page for the owner. `state` is a short-lived signed
    note saying who started this, so the page ShootProof sends them back to
    can't be used by anyone else."""
    if not configured():
        raise HTTPException(status_code=409, detail="ShootProof isn't set up on the server yet. Add this app's ShootProof App ID "
                                                    "to the server first (see the steps in Settings).")
    state = jwt.encode({"kind": STATE_KIND, "sub": user.get("id"), "exp": _now() + timedelta(minutes=STATE_MINUTES)},
                       g["JWT_SECRET"], algorithm=g["JWT_ALG"])
    return f"{AUTH_URL}?" + urlencode({"response_type": "code", "client_id": _client_id(), "redirect_uri": redirect_uri(),
                                       "scope": SCOPE, "state": state})


def _state_user(g: dict, state: str) -> str:
    try:
        claims = jwt.decode(str(state or ""), g["JWT_SECRET"], algorithms=[g["JWT_ALG"]])
    except jwt.PyJWTError:
        raise ShootProofError("That ShootProof sign-in took too long or didn't start here. Please press Connect again.")
    if claims.get("kind") != STATE_KIND or not claims.get("sub"):
        raise ShootProofError("That ShootProof sign-in didn't start here. Please press Connect again.")
    return claims["sub"]


def _keys_from(g: dict, body: dict) -> dict:
    """The fields that hold one answer from ShootProof's token address: both
    keys sealed, and when the access token runs out."""
    try:
        lasts = max(int(body.get("expires_in") or 0), 0)
    except (TypeError, ValueError):
        lasts = 0
    return {"access_token": _seal(g, str(body["access_token"])), "refresh_token": _seal(g, str(body["refresh_token"])),
            "access_expires_at": (_now() + timedelta(seconds=lasts)).isoformat()}


async def finish_connect(g: dict, *, code: str, state: str) -> dict:
    """ShootProof sent the owner back with a one-time code: swap it for the
    keys and keep them (sealed). Raises ShootProofError with words for the
    owner when it didn't work."""
    user_id = _state_user(g, state)
    user = await g["db"].users.find_one({"id": user_id}, {"_id": 0, "id": 1, "role": 1})
    if not user or user.get("role") != "admin":
        raise ShootProofError("Only the owner's login can connect ShootProof.")
    if not configured():
        raise ShootProofError("ShootProof isn't set up on the server yet.")
    try:
        resp = await _post_form(TOKEN_URL, {"grant_type": "authorization_code", "client_id": _client_id(), "code": code,
                                            "redirect_uri": redirect_uri(), "scope": SCOPE})
    except httpx.HTTPError as exc:
        raise ShootProofError(f"ShootProof couldn't be reached ({type(exc).__name__}). Please try again.")
    if resp.status_code >= 300:
        _log.warning("shootproof connect: code exchange refused %s %s", resp.status_code, resp.text[:300])
        raise ShootProofError("ShootProof didn't accept that sign-in. Please press Connect again.")
    try:
        body = resp.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict) or not body.get("access_token") or not body.get("refresh_token"):
        raise ShootProofError("ShootProof's reply didn't include lasting access. Please press Connect again.")
    if SCOPE not in str(body.get("scope") or SCOPE).split():
        raise ShootProofError("ShootProof connected, but without access to your studio. Please press Connect again.")
    now = g["now_iso"]()
    await g["db"][COLLECTION].update_one(
        {"id": ROW_ID},
        {"$set": {"id": ROW_ID, **_keys_from(g, body), "connected_at": now, "connected_by": user["id"], "broken": False,
                  "last_error": "", "last_error_at": "", "account": "", "account_name": "", "brands": [], "brand_id": None,
                  "last_checked_at": ""}},
        upsert=True)
    # The access is saved. Reading who it belongs to is a second step: if it fails, the
    # connection still stands and the screen says to press "Check the connection".
    try:
        await check(g)
    except ShootProofError as exc:
        _log.warning("shootproof connect: connected, but the studio could not be read: %s", exc)
        await _note_error(g, f"Connected, but your studio's details couldn't be read yet ({exc}). Press Check the connection.",
                          broken=False)
    return await status(g)


async def disconnect(g: dict) -> dict:
    """Forget the access. ShootProof publishes no way for an app to hand its
    access back, so this only throws the keys away here: nothing in
    ShootProof is changed or removed."""
    await g["db"][COLLECTION].delete_one({"id": ROW_ID})
    return await status(g)


# ───────────────────────────────────────────── keeping the access alive

_refreshing = asyncio.Lock()   # one renewal at a time in this process


async def _note_error(g: dict, message: str, *, broken: bool) -> None:
    await g["db"][COLLECTION].update_one(
        {"id": ROW_ID},
        {"$set": {"last_error": message[:300], "last_error_at": g["now_iso"](), **({"broken": True} if broken else {})}})


async def _renew(g: dict, row: dict) -> str:
    """Swap the refresh token for a new pair of keys and save both. Returns
    the new access token."""
    refresh = _unseal(g, row.get("refresh_token"))
    if not refresh:
        # Sealed with a server secret that has since changed: unreadable for good.
        await _note_error(g, "The saved ShootProof connection can't be read any more. Connect ShootProof again.", broken=True)
        raise ShootProofError("ShootProof needs connecting again.", reconnect=True)
    try:
        resp = await _post_form(TOKEN_URL, {"grant_type": "refresh_token", "refresh_token": refresh, "scope": SCOPE})
    except httpx.HTTPError as exc:
        raise ShootProofError(f"ShootProof couldn't be reached ({type(exc).__name__}).")
    if resp.status_code >= 300 or not resp.content:
        # A refresh token works once. If another request used this one a moment ago, its
        # new keys are already saved: use those, and do not call the connection broken.
        fresh = await _row(g) or {}
        if fresh.get("refresh_token") and fresh.get("refresh_token") != row.get("refresh_token"):
            token = _unseal(g, fresh.get("access_token"))
            if token:
                return token
        refused = 400 <= resp.status_code < 500
        _log.warning("shootproof: renewing the access was refused %s %s", resp.status_code, resp.text[:300])
        if refused:
            await _note_error(g, "ShootProof stopped accepting this app's access. Connect ShootProof again.", broken=True)
        raise ShootProofError("ShootProof refused this app's access." if refused else
                              f"ShootProof couldn't renew this app's access (error {resp.status_code}).", reconnect=refused)
    try:
        body = resp.json()
    except ValueError:
        body = {}
    if not isinstance(body, dict) or not body.get("access_token"):
        raise ShootProofError("ShootProof's reply had no access in it.")
    if not body.get("refresh_token"):
        body["refresh_token"] = refresh   # (none sent back: the one we have is still the one to use)
    await g["db"][COLLECTION].update_one({"id": ROW_ID, "refresh_token": row.get("refresh_token")},
                                         {"$set": {**_keys_from(g, body), "broken": False}})
    return str(body["access_token"])


async def _access_token(g: dict, *, renew: bool = False) -> str:
    """A working access token: the saved one, renewed first when it is about
    to run out (or when `renew` says ShootProof just refused it)."""
    if not configured():
        raise ShootProofError("ShootProof isn't set up on the server yet.")
    async with _refreshing:
        row = await _row(g)
        if not row or not row.get("refresh_token"):
            raise ShootProofError("ShootProof isn't connected.")
        if row.get("broken"):
            raise ShootProofError("ShootProof needs connecting again.", reconnect=True)
        token = _unseal(g, row.get("access_token"))
        expires = _when(row.get("access_expires_at"))
        if token and not renew and expires and expires - _now() > RENEW_WITH_LESS_THAN:
            return token
        return await _renew(g, row)


async def call(g: dict, method: str, path: str, *, params: Optional[dict] = None, body: Optional[dict] = None) -> dict:
    """One request to the ShootProof Studio API, as the connected studio.
    `path` is what follows /studio ("/me", "/brand"), or a whole link taken
    from one of ShootProof's own answers. Returns the JSON it sent back.
    Raises ShootProofError."""
    url = path if str(path).startswith("https://api.shootproof.com/") else f"{API_URL}{path}"
    resp: Optional[httpx.Response] = None
    for attempt in (1, 2):
        token = await _access_token(g, renew=attempt == 2)
        try:
            resp = await _send(method, url, token, params=params, body=body)
        except httpx.HTTPError as exc:
            raise ShootProofError(f"ShootProof couldn't be reached ({type(exc).__name__}).")
        if resp.status_code != 401:
            break
        # 401: the access token is no longer good. Renew it once and ask again.
    assert resp is not None
    if resp.status_code == 401:
        await _note_error(g, "ShootProof stopped accepting this app's access. Connect ShootProof again.", broken=True)
        raise ShootProofError("ShootProof refused this app's access.", reconnect=True)
    if resp.status_code >= 300:
        why = _problem(resp)
        _log.warning("shootproof: %s %s refused %s %s", method, path, resp.status_code, resp.text[:1000])
        raise ShootProofError(f"ShootProof wouldn't do that (error {resp.status_code}{': ' + why if why else ''}).")
    if not resp.content:
        return {}
    try:
        data = resp.json()
    except ValueError:
        raise ShootProofError("ShootProof's reply couldn't be read.")
    return data if isinstance(data, dict) else {"items": data}


# ───────────────────────────────────────────── whose account, and which studio

def _brands_from(listing: dict) -> List[dict]:
    out = []
    for item in (listing.get("items") or [])[:MAX_BRANDS]:
        if isinstance(item, dict) and item.get("id") not in (None, ""):
            out.append({"id": str(item["id"]), "name": str(item.get("name") or "")[:200], "is_default": bool(item.get("isDefault"))})
    return out


def _pick_brand(brands: List[dict], wanted: Any) -> Optional[str]:
    """The brand to work with: the one already chosen while it still exists,
    else ShootProof's default, else the only one. Several and no default: none
    until the owner chooses."""
    ids = [b["id"] for b in brands]
    if wanted not in (None, "") and str(wanted) in ids:
        return str(wanted)
    default = next((b["id"] for b in brands if b["is_default"]), None)
    return default or (ids[0] if len(ids) == 1 else None)


async def check(g: dict) -> dict:
    """Ask ShootProof who this connection belongs to and which studio brands
    it can use, and save that for the Settings screen. This is also the test
    that the connection works. Raises ShootProofError."""
    me = await call(g, "GET", "/me")
    brands = _brands_from(await call(g, "GET", "/brand", params={"rows": MAX_BRANDS}))
    row = await _row(g) or {}
    name = str(me.get("name") or " ".join(x for x in (me.get("firstName"), me.get("lastName")) if x) or "")[:200]
    await g["db"][COLLECTION].update_one({"id": ROW_ID}, {"$set": {
        "account": str(me.get("email") or "")[:200], "account_name": name, "brands": brands,
        "brand_id": _pick_brand(brands, row.get("brand_id")), "last_checked_at": g["now_iso"](),
        "last_error": "", "last_error_at": ""}})
    return await status(g)


async def choose_brand(g: dict, brand_id: Any) -> dict:
    """Work with this one of the account's studio brands."""
    row = await _row(g) or {}
    wanted = str(brand_id or "").strip()
    if wanted not in [str(b.get("id")) for b in row.get("brands") or []]:
        raise HTTPException(status_code=400, detail="That studio isn't one this ShootProof account can use. Press Check the connection and choose again.")
    await g["db"][COLLECTION].update_one({"id": ROW_ID}, {"$set": {"brand_id": wanted}})
    return await status(g)


async def brand_id(g: dict) -> str:
    """The studio brand every gallery and order request is made for. Raises
    ShootProofError when ShootProof isn't connected or no brand is chosen."""
    row = await _row(g) or {}
    if not await connected(g):
        raise ShootProofError("ShootProof isn't connected.", reconnect=bool(row.get("broken")))
    if not row.get("brand_id"):
        raise ShootProofError("Choose which ShootProof studio this app works with (Photography Studio, Settings).")
    return str(row["brand_id"])
