"""One shared gallery for everyone who came to a Photo Special or an event.

Some events are photographed as a whole (Santa Paws, a costume parade): the
owner makes ONE gallery on Pixieset and wants everyone who came to see it.
This holds that gallery's link and emails it to them.

    PUT    <base>/{owner_id}/gallery        save the link (title, PIN, last day, a note)
    GET    <base>/{owner_id}/gallery        the link, and who has been told
    POST   <base>/{owner_id}/gallery/send   email everyone who came and has not been told
    DELETE <base>/{owner_id}/gallery        take it away

It is the same engine for both kinds of owner, like the photo orders beside
it: each passes `recipients(owner)`, the people who came.

Rules:

  * Link only. Nothing here signs in to Pixieset or reads it. The link must
    be on one of the studio's own gallery sites (Photography -> Settings),
    the same check a session's gallery gets.
  * Never public. The link lives in its own collection, not on the special
    or the event, so no public page that shows those can ever carry it. Only
    staff who run events see it here.
  * The email DOES carry the link (and the PIN). That is on purpose and is
    the one place a gallery link is emailed: most people at an event have no
    account to sign in to, and the gallery is meant for all of them. A
    private gallery for one customer's session is never emailed
    (domains/photography/galleries.py).
  * Who "came" is each owner's own rule, and it must be something staff did:
    a Photo Special reservation that was checked in, checked out or had a
    photo order taken; an event household that was checked in. A reservation
    made on a public form is never enough (anyone can make one), and the
    screen lists the names before anything is sent.
  * Each person is emailed once per version of the link. Pressing Send again
    reaches only people not yet told (someone checked in later). Changing
    the link or the PIN is a new version, so everyone is told the corrected
    one. `again` is staff asking to email everybody once more on purpose.
  * An email still waiting (Quiet Hours, a failed try) is dropped if the
    gallery is removed, changed or past its last day before it goes
    (email_service._photo_shared_gallery_still_true).
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional
from zoneinfo import ZoneInfo

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field

import email_service
from domains.backup import deletion_log
from domains.photography import providers, studio_settings

COLLECTION = "photo_shared_galleries"
KIND = "photo_shared_gallery"        # the email's slug, and `kind` on its log and queue rows
MAX_RECIPIENTS = 2000
MAX_SHOWN = 300          # names listed on the screen; the counts are always of everyone


class SharedGalleryIn(BaseModel):
    # `gallery_link` and `gallery_pin` are blanked in the Audit Log (operations/audit_redact).
    gallery_link: str = Field(min_length=1, max_length=600)
    title: str = Field(default="", max_length=160)
    gallery_pin: str = Field(default="", max_length=60)
    expires_on: Optional[str] = Field(default=None, max_length=10)
    message: str = Field(default="", max_length=500)     # a line from the owner, put in the email


class SharedGallerySendIn(BaseModel):
    again: bool = False      # also email the people who were already told


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _today() -> str:
    return datetime.now(ZoneInfo("America/New_York")).date().isoformat()


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def expired(gallery: dict) -> bool:
    return bool(gallery.get("expires_on")) and str(gallery["expires_on"]) < _today()


def register_shared_gallery_routes(
    *, api, db, logger, manage, base: str, owner_kind: str,
    load_owner: Callable[[str], Awaitable[dict]],
    recipients: Callable[[dict], Awaitable[List[dict]]],
) -> Dict[str, Any]:
    """`recipients(owner)` returns the people who came:
    [{"key": a stable id for that person, "email", "name", "pets"}]. One with no email is counted, never emailed."""
    path = f"{base}/{{owner_id}}/gallery"
    rows = db[COLLECTION]

    async def _find(owner_id: str) -> Optional[dict]:
        return await rows.find_one({"owner_kind": owner_kind, "owner_id": owner_id}, {"_id": 0})

    async def _people(owner: dict) -> List[dict]:
        """Who came, one entry per email address (a family that came twice is told once)."""
        seen, out = set(), []
        for p in (await recipients(owner))[:MAX_RECIPIENTS]:
            email = str(p.get("email") or "").strip().lower()
            if email and email in seen:
                continue
            seen.add(email)
            out.append({"key": str(p.get("key") or email), "email": email, "name": str(p.get("name") or "").strip(),
                        "pets": str(p.get("pets") or "").strip()})
        return out

    def _key(gallery: dict, person: dict) -> str:
        return f"{KIND}:{gallery['id']}:v{int(gallery.get('version') or 1)}:{person['key']}"

    async def _told(gallery: dict, people: List[dict]) -> Dict[str, str]:
        """For each person: "sent", "queued", or "" (not told this version of the link)."""
        out = {p["key"]: "" for p in people}
        if not out:
            return out
        version = f"v{int(gallery.get('version') or 1)}"
        async for row in db.notification_log.find({"kind": KIND, "gallery_id": gallery["id"], "version": version},
                                                  {"_id": 0, "recipient": 1}):
            if row.get("recipient") in out:
                out[row["recipient"]] = "sent"
        async for row in db.email_outbox.find({"on_success.meta.kind": KIND, "on_success.meta.gallery_id": gallery["id"],
                                               "on_success.meta.version": version}, {"_id": 0, "on_success": 1, "status": 1}):
            who = (row.get("on_success") or {}).get("meta", {}).get("recipient")
            if who in out and out[who] != "sent":
                out[who] = "queued" if row.get("status") == "pending" else "sent"
        return out

    async def _view(owner: dict) -> dict:
        gallery = await _find(owner["id"])
        people = await _people(owner)
        told = await _told(gallery, people) if gallery else {p["key"]: "" for p in people}
        reachable = [p for p in people if p["email"]]
        counts = {
            "came": len(people), "no_email": len(people) - len(reachable),
            "sent": sum(1 for p in reachable if told[p["key"]] == "sent"),
            "queued": sum(1 for p in reachable if told[p["key"]] == "queued"),
            "to_tell": sum(1 for p in reachable if not told[p["key"]]),
        }
        return {"gallery": ({**{k: v for k, v in gallery.items() if k not in ("owner_kind", "owner_id")},
                             "expired": expired(gallery)} if gallery else None),
                "people": counts,
                # Exactly who Send reaches, so staff can read the list before pressing it.
                "who": [{"name": p["name"] or "No name", "pets": p["pets"],
                         "state": (told[p["key"]] or "to_tell") if p["email"] else "no_email"} for p in people[:MAX_SHOWN]],
                "who_more": max(0, len(people) - MAX_SHOWN)}

    def _expiry(raw: Optional[str]) -> Optional[str]:
        if not str(raw or "").strip():
            return None
        try:
            day = date.fromisoformat(str(raw)[:10]).isoformat()
        except ValueError:
            raise HTTPException(status_code=400, detail="The last day must be a date like 2026-12-31.")
        if day < _today():
            raise HTTPException(status_code=400, detail="The last day has already passed. Pick today or a later day, or leave it empty.")
        return day

    @api.get(path)
    async def shared_gallery_get(owner_id: str, user: dict = Depends(manage)):
        return await _view(await load_owner(owner_id))

    @api.put(path)
    async def shared_gallery_save(owner_id: str, body: SharedGalleryIn, user: dict = Depends(manage)):
        """Save (or change) the shared gallery. Nobody is emailed by saving."""
        owner = await load_owner(owner_id)
        cfg = studio_settings.config(await db.settings.find_one({"id": "global"}, {"_id": 0}) or {})
        url = providers.get().clean_link(body.gallery_link, cfg["gallery_domains"])
        pin = body.gallery_pin.strip()[:60]
        existing = await _find(owner_id)
        now = _now()
        fields = {"title": body.title.strip()[:160] or f"{owner.get('name') or 'Event'} photos", "url": url, "gallery_pin": pin,
                  "expires_on": _expiry(body.expires_on), "message": body.message.strip()[:500],
                  "updated_at": now, "updated_by": _who(user)}
        if existing:
            # A different link or PIN is a new version: everyone already told gets the corrected one on the next Send.
            changed = existing.get("url") != url or (existing.get("gallery_pin") or "") != pin
            fields["version"] = int(existing.get("version") or 1) + (1 if changed else 0)
            await rows.update_one({"id": existing["id"]}, {"$set": fields})
        else:
            await rows.insert_one({"id": str(uuid.uuid4()), "owner_kind": owner_kind, "owner_id": owner_id, "provider": providers.DEFAULT,
                                   "version": 1, "created_at": now, "created_by": _who(user), **fields})
        return await _view(owner)

    @api.delete(path)
    async def shared_gallery_remove(owner_id: str, user: dict = Depends(manage)):
        """Take the link out of this app. The gallery itself on Pixieset is untouched, and emails already sent stay sent."""
        owner = await load_owner(owner_id)
        await deletion_log.delete_many(db, COLLECTION, {"owner_kind": owner_kind, "owner_id": owner_id})
        return await _view(owner)

    @api.post(f"{path}/send")
    async def shared_gallery_send(owner_id: str, body: SharedGallerySendIn, user: dict = Depends(manage)):
        """Email the gallery to everyone who came and has not been told (or, with `again`, to everyone)."""
        owner = await load_owner(owner_id)
        gallery = await _find(owner_id)
        if not gallery:
            raise HTTPException(status_code=409, detail="Add the gallery's link first.")
        if expired(gallery):
            raise HTTPException(status_code=409, detail="This gallery's last day has passed. Change the date before emailing it.")
        people = [p for p in await _people(owner) if p["email"]]
        told = await _told(gallery, people)
        version = f"v{int(gallery.get('version') or 1)}"
        went = 0
        for person in people:
            state = told[person["key"]]
            if state == "queued" or (state == "sent" and not body.again):
                continue
            key = _key(gallery, person) + (f":again:{uuid.uuid4().hex[:10]}" if state == "sent" else "")
            try:
                await email_service.send_photo_shared_gallery(
                    person, owner, gallery, delivery_key=key,
                    meta={"kind": KIND, "gallery_id": gallery["id"], "version": version, "recipient": person["key"],
                          "owner_kind": owner_kind, "owner_id": owner_id})
                went += 1
            except Exception as exc:   # one bad address never stops the rest
                logger.warning("shared gallery %s: email to one person failed: %s", gallery["id"], exc)
        out = await _view(owner)
        out["emailed_now"] = went
        return out

    return {"shared_gallery_get": shared_gallery_get, "shared_gallery_save": shared_gallery_save,
            "shared_gallery_remove": shared_gallery_remove, "shared_gallery_send": shared_gallery_send,
            "shared_gallery_view": _view}
