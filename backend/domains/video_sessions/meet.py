"""A fresh Google Meet link for each video session.

Until now every session used the ONE call link saved in Setup. That works,
but it means every client holds the same link: one client can walk into the
next client's call, and a link that leaks is every session's link. With
Google connected, each session gets a Meet link of its own the moment it is
confirmed.

How it fits together:

  * the owner presses "Connect Google" once (Training → Video Sessions →
    Setup). Google asks them to allow this app to create Meet links, and
    hands back a long-lived key (a "refresh token"). That is the only thing
    kept: encrypted, in its own collection, never in a backup, never sent to
    a screen;
  * a link is made when a session is CONFIRMED (paid for, or scheduled free)
    and saved on the booking (`video.meet_url`). From then on that session's
    emails, the client's portal and the staff screen all use it;
  * the saved call link stays as the BACKUP. If Google can't be reached, or
    the connection has been taken away, the session is confirmed anyway and
    uses the backup link. A booking or a payment never fails because of
    Google;
  * a session confirmed before Google was connected keeps the saved link.

Server setup (environment variables, like every other outside service here —
see domains/shop/fedex.py): GOOGLE_MEET_CLIENT_ID and
GOOGLE_MEET_CLIENT_SECRET, from a Google Cloud "OAuth client" of type Web
application whose redirect address is `redirect_uri()` below. The Google
project's consent screen must be published ("In production"): while it is in
"Testing", Google expires the key after 7 days.

Google's own pages this follows: the Meet REST API `spaces.create`
(POST https://meet.googleapis.com/v2/spaces, scope
`meetings.space.created`), and "OAuth 2.0 for Web Server Applications".
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional
from urllib.parse import urlencode

import httpx
import jwt
from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException

_log = logging.getLogger(__name__)

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"
SPACES_URL = "https://meet.googleapis.com/v2/spaces"
# The Meet scope makes links; "openid email" only tells us WHICH Google
# account was connected, so the Setup screen can say so.
SCOPES = "https://www.googleapis.com/auth/meetings.space.created openid email"
REQUEST_TIMEOUT_SECONDS = 15.0
STATE_MINUTES = 15            # how long the owner has to finish Google's screens
COLLECTION = "video_meet_connection"
ROW_ID = "google"
# Anyone holding a session's link gets straight in. Each link is made for one
# session and given to one client, and a client waiting to be "admitted" while
# the trainer is setting up a camera is the failure this avoids.
ACCESS_TYPE = "OPEN"


class MeetError(RuntimeError):
    """Google could not give us a link. `reconnect` says the saved key no
    longer works and the owner must press Connect again."""

    def __init__(self, message: str, *, reconnect: bool = False):
        self.reconnect = reconnect
        super().__init__(message)


def _client_id() -> str:
    return os.environ.get("GOOGLE_MEET_CLIENT_ID", "").strip()


def _client_secret() -> str:
    return os.environ.get("GOOGLE_MEET_CLIENT_SECRET", "").strip()


def configured() -> bool:
    """Whether the server has been given the Google client id and secret."""
    return bool(_client_id() and _client_secret())


def app_url() -> str:
    return (os.environ.get("APP_PUBLIC_URL") or "http://localhost:3000").rstrip("/")


def redirect_uri() -> str:
    """Where Google sends the owner back to. Must be listed, exactly, on the
    Google OAuth client ("Authorized redirect URIs")."""
    return os.environ.get("GOOGLE_MEET_REDIRECT_URI", "").strip() or f"{app_url()}/api/video-sessions/meet/callback"


def _fernet(g: dict) -> Fernet:
    material = (g["JWT_SECRET"] + "|video-meet-token-v1").encode()
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(material).digest()))


def _seal(g: dict, secret: str) -> str:
    return _fernet(g).encrypt(secret.encode()).decode()


def _unseal(g: dict, sealed: str) -> Optional[str]:
    try:
        return _fernet(g).decrypt(str(sealed or "").encode()).decode()
    except (InvalidToken, ValueError, TypeError):
        return None


async def _row(g: dict) -> Optional[dict]:
    return await g["db"][COLLECTION].find_one({"id": ROW_ID}, {"_id": 0})


async def connected(g: dict) -> bool:
    row = await _row(g)
    return bool(configured() and row and row.get("refresh_token") and not row.get("broken"))


async def status(g: dict) -> dict:
    """What the Setup screen shows. Never the key itself."""
    row = await _row(g) or {}
    has_key = bool(row.get("refresh_token"))
    return {
        "configured": configured(),
        "connected": bool(configured() and has_key and not row.get("broken")),
        "needs_reconnect": bool(has_key and row.get("broken")),
        "account": row.get("account") or "",
        "connected_at": row.get("connected_at") or "",
        "last_error": row.get("last_error") or "",
        "last_error_at": row.get("last_error_at") or "",
        "last_link_at": row.get("last_link_at") or "",
        "redirect_uri": redirect_uri(),
    }


# ───────────────────────────────────────────── connecting

def connect_url(g: dict, user: dict) -> str:
    """Google's "allow this app" page for the owner. `state` is a short-lived
    signed note saying who started this, so the page Google sends them back
    to can't be used by anyone else."""
    if not configured():
        raise HTTPException(status_code=409, detail="Google isn't set up on the server yet. Add the Google client id and secret "
                                                    "to the server first (see the steps in Setup).")
    state = jwt.encode({"kind": "video_meet_connect", "sub": user.get("id"),
                        "exp": datetime.now(timezone.utc) + timedelta(minutes=STATE_MINUTES)},
                       g["JWT_SECRET"], algorithm=g["JWT_ALG"])
    # access_type=offline + prompt=consent: Google only hands out the
    # long-lived key on a fresh consent, so always ask for one.
    return f"{AUTH_URL}?" + urlencode({
        "client_id": _client_id(), "redirect_uri": redirect_uri(), "response_type": "code", "scope": SCOPES,
        "access_type": "offline", "prompt": "consent", "include_granted_scopes": "true", "state": state})


def _state_user(g: dict, state: str) -> str:
    try:
        claims = jwt.decode(str(state or ""), g["JWT_SECRET"], algorithms=[g["JWT_ALG"]])
    except jwt.PyJWTError:
        raise MeetError("That Google sign-in took too long or didn't start here. Please press Connect again.")
    if claims.get("kind") != "video_meet_connect" or not claims.get("sub"):
        raise MeetError("That Google sign-in didn't start here. Please press Connect again.")
    return claims["sub"]


def _email_from_id_token(id_token: str) -> str:
    """The Google account's email, read from the id token. Not verified: it
    came straight from Google's token address over HTTPS, and it is only
    shown back to the owner as "Connected as …"."""
    try:
        payload = str(id_token or "").split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return str(json.loads(base64.urlsafe_b64decode(payload)).get("email") or "")[:200]
    except (IndexError, ValueError, TypeError):
        return ""


async def _post_form(url: str, data: Dict[str, Any]) -> httpx.Response:
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as http:
        return await http.post(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded"})


async def _post_json(url: str, body: Dict[str, Any], token: str) -> httpx.Response:
    async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS) as http:
        return await http.post(url, json=body, headers={"Authorization": f"Bearer {token}"})


async def finish_connect(g: dict, *, code: str, state: str) -> dict:
    """Google sent the owner back with a one-time code: swap it for the
    long-lived key and keep that (encrypted). Raises MeetError with words
    for the owner when it didn't work."""
    user_id = _state_user(g, state)
    user = await g["db"].users.find_one({"id": user_id}, {"_id": 0, "id": 1, "role": 1, "name": 1, "email": 1})
    if not user or user.get("role") != "admin":
        raise MeetError("Only the owner's login can connect Google.")
    if not configured():
        raise MeetError("Google isn't set up on the server yet.")
    try:
        resp = await _post_form(TOKEN_URL, {
            "code": code, "client_id": _client_id(), "client_secret": _client_secret(),
            "redirect_uri": redirect_uri(), "grant_type": "authorization_code"})
    except httpx.HTTPError as exc:
        raise MeetError(f"Google couldn't be reached ({type(exc).__name__}). Please try again.")
    if resp.status_code >= 300:
        _log.warning("google meet connect: token exchange refused %s %s", resp.status_code, resp.text[:300])
        raise MeetError("Google didn't accept that sign-in. Please press Connect again.")
    body = resp.json()
    refresh = body.get("refresh_token")
    if not refresh:
        raise MeetError("Google didn't give this app lasting access. Press Connect again and tick the box that lets it "
                        "create Meet links.")
    if "meetings.space.created" not in str(body.get("scope") or ""):
        raise MeetError("Google connected, but without permission to create Meet links. Press Connect again and tick "
                        "that box.")
    now = g["now_iso"]()
    await g["db"][COLLECTION].update_one(
        {"id": ROW_ID},
        {"$set": {"id": ROW_ID, "refresh_token": _seal(g, refresh), "account": _email_from_id_token(body.get("id_token")),
                  "connected_at": now, "connected_by": user["id"], "broken": False, "last_error": "", "last_error_at": ""}},
        upsert=True)
    _cache.update({"value": body.get("access_token"),
                   "expires_at": time.monotonic() + max(int(body.get("expires_in") or 0) - 60, 0)})
    return await status(g)


async def disconnect(g: dict) -> dict:
    """Stop making links. The key is thrown away here and, as a courtesy,
    Google is told it is no longer wanted. Sessions that already have their
    own link keep it: a Meet link works without us."""
    row = await _row(g)
    refresh = _unseal(g, (row or {}).get("refresh_token") or "")
    await g["db"][COLLECTION].delete_one({"id": ROW_ID})
    _cache.update({"value": None, "expires_at": 0.0})
    if refresh:
        try:
            await _post_form(REVOKE_URL, {"token": refresh})
        except httpx.HTTPError as exc:
            _log.warning("google meet disconnect: revoke not sent: %s", exc)
    return await status(g)


# ───────────────────────────────────────────── making a link

# The short-lived access token, kept in memory (a restart just asks again).
_cache: Dict[str, Any] = {"value": None, "expires_at": 0.0}


async def _note_error(g: dict, message: str, *, broken: bool) -> None:
    await g["db"][COLLECTION].update_one(
        {"id": ROW_ID},
        {"$set": {"last_error": message[:300], "last_error_at": g["now_iso"](), **({"broken": True} if broken else {})}})


async def _access_token(g: dict) -> str:
    if _cache["value"] and time.monotonic() < _cache["expires_at"]:
        return _cache["value"]
    row = await _row(g)
    if not configured() or not row or not row.get("refresh_token"):
        raise MeetError("Google isn't connected.")
    if row.get("broken"):
        raise MeetError("Google needs connecting again.", reconnect=True)
    refresh = _unseal(g, row["refresh_token"])
    if not refresh:
        # Sealed with a server secret that has since changed: unreadable for good.
        await _note_error(g, "The saved Google connection can't be read any more. Connect Google again.", broken=True)
        raise MeetError("Google needs connecting again.", reconnect=True)
    try:
        resp = await _post_form(TOKEN_URL, {"client_id": _client_id(), "client_secret": _client_secret(),
                                            "refresh_token": refresh, "grant_type": "refresh_token"})
    except httpx.HTTPError as exc:
        raise MeetError(f"Google couldn't be reached ({type(exc).__name__}).")
    if resp.status_code >= 300:
        gone = "invalid_grant" in resp.text   # Google's word for "this key is finished": revoked, expired, unused
        if gone:
            await _note_error(g, "Google stopped accepting this app's access. Connect Google again.", broken=True)
        _log.warning("google meet: token refresh refused %s %s", resp.status_code, resp.text[:300])
        raise MeetError("Google refused this app's access.", reconnect=gone)
    body = resp.json()
    token = body.get("access_token")
    if not token:
        raise MeetError("Google's reply had no access token.")
    _cache.update({"value": token, "expires_at": time.monotonic() + max(int(body.get("expires_in") or 0) - 60, 0)})
    return token


async def create_link(g: dict) -> dict:
    """Make one new Meet link. Returns {url, space, code}. Raises MeetError."""
    token = await _access_token(g)
    try:
        resp = await _post_json(SPACES_URL, {"config": {"accessType": ACCESS_TYPE}}, token)
    except httpx.HTTPError as exc:
        raise MeetError(f"Google couldn't be reached ({type(exc).__name__}).")
    if resp.status_code == 401:
        _cache.update({"value": None, "expires_at": 0.0})   # the next try asks for a new token
    if resp.status_code >= 300:
        _log.warning("google meet: spaces.create refused %s %s", resp.status_code, resp.text[:300])
        raise MeetError(f"Google wouldn't make a Meet link (error {resp.status_code}).")
    body = resp.json()
    url = str(body.get("meetingUri") or "")
    if not url.startswith("https://meet.google.com/"):
        raise MeetError("Google's reply had no Meet link in it.")
    await g["db"][COLLECTION].update_one({"id": ROW_ID}, {"$set": {"last_link_at": g["now_iso"](), "last_error": "", "last_error_at": ""}})
    return {"url": url, "space": str(body.get("name") or ""), "code": str(body.get("meetingCode") or "")}


async def link_for_session(g: dict, booking: dict) -> Optional[dict]:
    """The session's own link, made now if Google is connected. None when it
    isn't, or when Google failed (noted for the Setup screen; the caller
    carries on with the backup link)."""
    if not await connected(g):
        return None
    try:
        return await create_link(g)
    except MeetError as exc:
        _log.warning("no Meet link for video session %s: %s", booking.get("id"), exc)
        if not exc.reconnect:   # a reconnect error already wrote its own note
            try:
                await _note_error(g, f"{exc} Sessions use the backup link until this works again.", broken=False)
            except Exception:   # the note is a courtesy; the session matters more
                pass
        return None
