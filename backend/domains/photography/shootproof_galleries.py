"""Making a session's gallery in ShootProof, instead of pasting its link.

Built on the connection (shootproof.py). Staff press "Create ShootProof
gallery" on a studio session and the app:

  1. finds the customer in ShootProof by their email address, or adds them
     (name and email only);
  2. makes the gallery there ("event" is ShootProof's word): private, with no
     password, for sale with the studio's chosen price sheet, and SWITCHED
     OFF;
  3. attaches the customer to it;
  4. saves it here as an ordinary draft gallery whose link is the one
     ShootProof gave, so everything a pasted gallery does (preview, deliver,
     the customer's portal, the expiry reminder) works the same.

Staff then upload the photos in ShootProof. Delivering the gallery here is
what switches it on there (`switch_on`, called by galleries.publish): a
customer is never sent to a gallery that is still empty or still hidden. If
ShootProof can't switch it on, it is not delivered and the screen says why.

The gallery's cover picture is ShootProof's too. When a gallery made this
way is delivered, its cover photo there (or, with none chosen, its first
photo) is fetched once, made small and kept on the gallery here, so the
customer's portal card shows it. Staff can fetch it again (`use_cover`). A
cover staff uploaded themselves is never replaced at delivery, and a cover
that can't be fetched never stops a delivery.

A photo ORDER (a Photo Special or an event, domains/photo_orders) gets a
gallery of its own the same way (`create_for_order`), with two differences.
Its customer has already paid for the photos in it, so free downloads are
switched on: every photo, full size, no PIN. And it is tied to the order, not
to a gallery row here: its link becomes the order's download link, and
pressing Send on the order is what switches it on (`switch_on_for_order`).
Staff upload only the photos that customer bought. With a price sheet chosen
in Settings the customer can also order prints of them.

What this does NOT do: upload photos, delete anything in ShootProof (removing
a gallery here only removes the link, as it always has), or read orders.

ShootProof's docs are silent on a few things this depends on, so each is
checked at run time rather than assumed:

  * where the customer's link is. It is read from the gallery's `client`
    link. If ShootProof's answer has none, the gallery just made is deleted
    again and nothing is saved here: a guessed address is never shown to a
    customer;
  * what a new gallery must carry. ShootProof refuses one without a theme,
    a photo layout, a landing layout and a language (found on the first real
    try: its docs mark them required, and nothing fills them in). They are
    the studio's own choices, so they are copied from the studio's gallery
    defaults in ShootProof (`_studio_settings`), never invented here;
  * whether a "part" update may send only the changed field. `switch_on`
    reads the gallery first and sends its own name and date back with the
    new status, so a gallery renamed in ShootProof is not renamed back.
"""
from __future__ import annotations

import asyncio
import base64
import io
import ipaddress
import logging
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException

from domains.bookings.blocks import pretty_date
from domains.photography import galleries, sessions, shootproof

_log = logging.getLogger(__name__)

ACCESS_LEVEL = "private-no-password"   # not listed anywhere; whoever has the link can open it (owner's choice 2026-12)
OFF, ON = "inactive", "active"
JUST_MADE_SECONDS = 120                # a second press inside this time gets the gallery the first press made
MAX_PRICE_SHEETS = 100
_making: Dict[str, asyncio.Lock] = {}  # one at a time per session, in this process

# A cover picture: which of ShootProof's sizes to take (first one it offers), and how it is kept here.
COVER_SIZES = ("mediumLarge", "large", "medium", "extraLarge", "small", "thumb", "original")
COVER_FETCH_LIMIT = 25 * 1024 * 1024
COVER_FROM_SHOOTPROOF = "shootproof"   # `cover_source` on a gallery whose cover was fetched, not uploaded by staff
FREE_RULE_NAME = "Purchased photos (full size)"   # the download rule on a photo order's gallery

# What ShootProof refuses a new gallery without (besides its name, date, status and access level).
REQUIRED_SETTINGS = ("brandThemeId", "viewType", "landingLayoutType", "languageCode")
# What a gallery shares with the studio's "gallery defaults" (EventSettings in ShootProof's API) and is copied
# from them, so a gallery made here looks and behaves like one made in ShootProof itself. Left out on purpose:
#   - what this app decides: eventStatus, eventAccessLevel, priceSheetId, enableStore;
#   - emailAutomationGroupId: ShootProof's own automatic emails. The customer hears from this app, once,
#     when the gallery is delivered; a second set of emails nobody here chose is not started for them;
#   - read-only echoes (brandTheme, priceSheet, eventCategory, playlist).
COPIED_SETTINGS = REQUIRED_SETTINGS + (
    "pickupOptions", "thumbnailSize", "thumbnailGutterWidth", "eventCategoryId",
    "isPreRegistration", "preRegistrationMessage", "headline", "information", "videoUrl",
    "bannerText", "bannerUrl", "bannerExpirationDate", "allowBlackWhiteFiltering", "allowCropping",
    "requireEmail", "showHomepageLink", "homepageLinkTo", "showSocialSharingLinks", "socialSharingMessage",
    "hideAlbums", "hideAllPhotosAlbum", "hidePhotoCountAlbums", "minimumOrderAmount", "showFilenames", "exifSearchFieldLabel",
    "allowFreeDigitals", "allowFreeDigitalsDownloadAll", "printRelease", "playlistId", "musicAutoPlay",
    "allowAddAllToCart", "priceSheetShowPackagesOnly", "allowOrderItemClientComments", "autoArchiveDays", "allowPayLater",
    "checkoutText", "autoSetAlbumCovers", "abandonedCartEmailEnabled", "useCoversAsBanners",
    "hasScreenshotDeterrenceDesktop", "screenshotDeterrenceDesktopTitle", "screenshotDeterrenceDesktopBody",
    "screenshotDeterrenceMobileType", "screenshotDeterrenceMobileScope", "screenshotDeterrenceMobileShowBanner",
    "screenshotDeterrenceMobileBannerTitle", "screenshotDeterrenceMobileBannerBody",
)


# The status a ShootProof refusal is answered with. NOT 502 or 504: the live site sits behind
# Cloudflare, which throws away the body of a 502/504 from the server and shows its own "the
# origin web server returned an invalid or incomplete response" instead, so the one sentence
# that says what ShootProof refused never reached the screen (found on the first real try).
UPSTREAM_REFUSED = 424


def _refuse(exc: shootproof.ShootProofError, doing: str) -> HTTPException:
    """ShootProof's refusal, as a sentence for the person who pressed the button."""
    return HTTPException(status_code=409 if exc.reconnect else UPSTREAM_REFUSED, detail=f"{doing} {exc}")


def _href(resource: Any, relation: str) -> str:
    """The address of one of a ShootProof resource's links ("" when it has none)."""
    link = ((resource or {}).get("links") or {}).get(relation) if isinstance(resource, dict) else None
    if isinstance(link, list):
        link = link[0] if link else None
    href = str((link or {}).get("href") or "") if isinstance(link, dict) else ""
    return href if href.startswith("https://") else ""


def _sp_id(value: Any) -> Any:
    """An id as ShootProof sends them: a number. They are kept here as text; a body that names one sends it back as a number."""
    text = str(value if value is not None else "")
    return int(text) if text.isdigit() else value


# ───────────────────────────────────────────── prices

async def price_sheets(g: dict) -> List[dict]:
    """The studio's ShootProof price sheets, for choosing which one new galleries sell from."""
    try:
        listing = await shootproof.call(g, "GET", "/price-sheet")
    except shootproof.ShootProofError as exc:
        raise _refuse(exc, "Your price sheets couldn't be read.")
    out = []
    for item in (listing.get("items") or [])[:MAX_PRICE_SHEETS]:
        if isinstance(item, dict) and item.get("id") not in (None, ""):
            out.append({"id": str(item["id"]), "name": str(item.get("name") or f"Price sheet {item['id']}")[:200]})
    return out


async def choose_price_sheet(g: dict, price_sheet_id: Any) -> dict:
    """The price sheet new galleries are for sale with. Empty = none: new galleries are for viewing only."""
    wanted = str(price_sheet_id or "").strip()
    chosen: Optional[dict] = None
    if wanted:
        chosen = next((p for p in await price_sheets(g) if p["id"] == wanted), None)
        if not chosen:
            raise HTTPException(status_code=400, detail="That price sheet isn't in your ShootProof account any more. Choose another.")
    await g["db"][shootproof.COLLECTION].update_one({"id": shootproof.ROW_ID}, {"$set": {"price_sheet": chosen}})
    return await status(g)


async def status(g: dict) -> dict:
    """The connection's status, plus what making a gallery needs: `ready`, and the chosen price sheet."""
    out = await shootproof.status(g)
    row = await g["db"][shootproof.COLLECTION].find_one({"id": shootproof.ROW_ID}, {"_id": 0, "price_sheet": 1}) or {}
    sheet = row.get("price_sheet") if isinstance(row.get("price_sheet"), dict) else None
    return {**out, "price_sheet": sheet if out["connected"] else None, "ready": bool(out["connected"] and out["brand"])}


# ───────────────────────────────────────────── making one

def _event_name(bookings: List[dict], client_id: str, client_name: str) -> str:
    """What the gallery is called in ShootProof: "Bella and Arlo - Sarah Jones - Sat, Dec 12, 2026"."""
    lead = sessions.lead_of(bookings)
    dogs = [b.get("dog_name") for b in bookings if b.get("client_id") == client_id and b.get("dog_name")]
    pets = dogs[0] if len(dogs) == 1 else (", ".join(dogs[:-1]) + " and " + dogs[-1] if dogs else "")
    return " - ".join(x for x in (pets, client_name, pretty_date(lead.get("date")) if lead.get("date") else "") if x)[:100] or "Photography session"


def _event_date(g: dict, bookings: List[dict]) -> Optional[str]:
    lead = sessions.lead_of(bookings)
    try:
        at = datetime.fromisoformat(f"{lead.get('date')}T{(lead.get('time') or '12:00')[:5]}:00").replace(tzinfo=g["BUSINESS_TZ"])
    except (TypeError, ValueError):
        return None
    return at.isoformat()


async def _contact_id(g: dict, brand: str, client: dict) -> str:
    """The customer's ShootProof contact: the one already there with this email address, or a new one."""
    email = str(client.get("email") or "").strip()
    found = await shootproof.call(g, "GET", f"/brand/{brand}/contact", params={"searchEmail": email, "rows": 5})
    for item in found.get("items") or []:
        if isinstance(item, dict) and item.get("id") not in (None, "") and str(item.get("email") or "").strip().lower() == email.lower():
            return str(item["id"])
    name = str(client.get("name") or "").strip() or email
    first, _, last = name.partition(" ")
    body: Dict[str, Any] = {"type": "contact", "email": email, "name": name, "firstName": first, "lastName": last.strip()}
    if client.get("id"):   # this app's own id for the customer, where ShootProof has a place for it (a walk-up has none)
        body["thirdPartyId"] = str(client["id"])
    made = await shootproof.call(g, "POST", f"/brand/{brand}/contact", body=body)
    if made.get("id") in (None, ""):
        raise shootproof.ShootProofError("ShootProof didn't say who the new contact is.")
    return str(made["id"])


def _complete(source: Any) -> bool:
    return isinstance(source, dict) and all(source.get(k) not in (None, "") for k in REQUIRED_SETTINGS)


async def _whole(g: dict, path: str, item: Any) -> Any:
    """A list's row, read in full when the list gave a short version of it."""
    if _complete(item) or not isinstance(item, dict) or item.get("id") in (None, ""):
        return item
    return {**item, **(await shootproof.call(g, "GET", f"{path}/{item['id']}"))}


async def _studio_settings(g: dict, brand: str) -> dict:
    """The settings a new gallery carries: the studio's own. Read from its
    gallery defaults in ShootProof (the one marked as the default, else the
    first), or failing that from its newest gallery. Raises ShootProofError
    when the studio has neither: a theme and a layout are not guessed."""
    defaults = f"/brand/{brand}/event-defaults"
    found = (await shootproof.call(g, "GET", defaults, params={"filterDefault": "true"})).get("items") or []
    if not found:
        found = (await shootproof.call(g, "GET", defaults)).get("items") or []
    rows = [i for i in found if isinstance(i, dict)]
    source = await _whole(g, defaults, next((i for i in rows if i.get("isDefault")), rows[0] if rows else None))
    if not _complete(source):   # no defaults saved in ShootProof: what the newest gallery there uses
        events = f"/brand/{brand}/event"
        newest = [i for i in (await shootproof.call(g, "GET", events, params={"rows": 1})).get("items") or [] if isinstance(i, dict)]
        source = await _whole(g, events, newest[0] if newest else None)
    if not _complete(source):
        raise shootproof.ShootProofError(
            "Your ShootProof account has no gallery defaults to take the theme and layout from. In ShootProof, save a set of "
            "gallery defaults (or make one gallery there by hand), then try again.")
    return {k: source[k] for k in COPIED_SETTINGS if source.get(k) is not None}


async def _recent(g: dict, key: str, client_id: str, request_id: str = "") -> Optional[dict]:
    """The gallery a press that arrived a moment ago already made. For a session: the same session and
    customer. For a gallery with no session: the same press only (`request_id`, made by the screen when
    its form opens), because two galleries for one customer a minute apart can both be meant."""
    since = (datetime.fromisoformat(g["now_iso"]()) - timedelta(seconds=JUST_MADE_SECONDS)).isoformat()
    query: Dict[str, Any] = {"session_key": key, "client_id": client_id, "shootproof.event_id": {"$exists": True}, "created_at": {"$gte": since}}
    if not key:
        if not request_id:
            return None
        query["shootproof.request_id"] = request_id
    return await g["db"].photo_galleries.find_one(query, {"_id": 0})


async def _ready(g: dict) -> dict:
    """The connection's status, or the reason a gallery can't be made in ShootProof right now."""
    state = await status(g)
    if not state["connected"]:
        raise HTTPException(status_code=409, detail="ShootProof isn't connected. Connect it in Photography Studio, Settings, or add the gallery by pasting its link.")
    if not state["brand"]:
        raise HTTPException(status_code=409, detail="Choose which ShootProof studio this app works with (Photography Studio, Settings) first.")
    return state


def _with_email(client: Optional[dict]) -> dict:
    if not client or not str(client.get("email") or "").strip():
        raise HTTPException(status_code=400, detail="This customer has no email address on file. ShootProof needs one to know whose gallery it is: "
                                                    "add their email first, or add the gallery by pasting its link.")
    return client


async def _free_downloads(g: dict, brand: str, event_id: str) -> None:
    """Make sure the gallery has a rule letting its customer download every
    photo in it, full size, with no PIN. Free downloads being switched on is
    not enough by itself: ShootProof serves them according to a rule."""
    path = f"/brand/{brand}/event/{event_id}/digital-rule"
    rules = [r for r in (await shootproof.call(g, "GET", path)).get("items") or [] if isinstance(r, dict)]
    if any(r.get("downloadAll") and not r.get("resolution") and not r.get("requireDownloadPin") and not r.get("downloadPin") for r in rules):
        return
    # resolution None = the original, full-size file.
    await shootproof.call(g, "POST", path, body={"type": "digital-rule", "name": FREE_RULE_NAME, "resolution": None, "downloadAll": True})


async def _make_event(g: dict, state: dict, client: dict, *, name: str, event_date: Optional[str], expires: Optional[str],
                      free_downloads: bool = False) -> dict:
    """Make the gallery in ShootProof for `client`: switched off, private, no password. Returns what
    the app keeps about it. If it can't be finished, whatever was made is removed again and the reason is raised.
    `free_downloads`: the customer has already paid for what is in it (a photo order)."""
    brand, sheet = state["brand"]["id"], state["price_sheet"]
    event: Dict[str, Any] = {}
    try:
        settings = await _studio_settings(g, brand)   # first: with none to copy, nothing at all is made
        contact = await _contact_id(g, brand, client)
        wanted: Dict[str, Any] = {
            **settings,
            # ShootProof refuses a gallery with no date. With none given (photos from "some time ago"), it is dated today.
            "type": "event", "name": name, "eventDate": event_date or datetime.now(g["BUSINESS_TZ"]).replace(microsecond=0).isoformat(),
            "eventAccessLevel": ACCESS_LEVEL, "eventStatus": OFF, "contactId": _sp_id(contact),
            # The price sheet chosen in this app's Settings. None chosen = no shopping cart: for viewing only.
            "priceSheetId": _sp_id(sheet["id"]) if sheet else None, "enableStore": bool(sheet)}
        if expires:
            wanted["expirationDate"] = f"{expires}T23:59:59{datetime.now(g['BUSINESS_TZ']).strftime('%z')[:3]}:00"
        if free_downloads:   # this app's decision, whatever the studio's defaults say
            wanted.update({"allowFreeDigitals": True, "allowFreeDigitalsDownloadAll": True})
        event = await shootproof.call(g, "POST", f"/brand/{brand}/event", body=wanted)
        if event.get("id") in (None, ""):
            raise shootproof.ShootProofError("ShootProof didn't say which gallery it made.")
        if not _href(event, "client"):   # some answers are brief: ask for the whole gallery
            event = {**event, **(await shootproof.call(g, "GET", f"/brand/{brand}/event/{event['id']}"))}
        link = _href(event, "client")
        if not link:
            raise shootproof.ShootProofError("ShootProof made the gallery but didn't say where customers open it.")
        if str(event.get("contactId") or (event.get("contact") or {}).get("id") or "") != contact:
            await _attach(g, brand, str(event["id"]), contact)
        if free_downloads:   # a gallery that can't be downloaded from is not the one that was asked for: all or nothing
            await _free_downloads(g, brand, str(event["id"]))
    except shootproof.ShootProofError as exc:
        await _undo(g, brand, event)
        raise _refuse(exc, "The gallery wasn't made.")
    return {"event": event, "brand": brand, "link": link, "sheet": sheet,
            "keep": {"event_id": str(event["id"]), "brand_id": brand, "contact_id": contact, "status": OFF, "free_downloads": bool(free_downloads),
                     "admin_url": _href(event, "client-admin"), "price_sheet_id": (sheet or {}).get("id"),
                     "price_sheet_name": (sheet or {}).get("name") or ""}}


async def _again(g: dict, gallery: dict) -> dict:
    return {**(await galleries._staff_one(g, gallery)), "made": {"again": True, "for_sale": bool((gallery.get("shootproof") or {}).get("price_sheet_id"))}}


async def create_for_session(g: dict, booking_id: str, body: dict, user: dict) -> dict:
    """Make this session's gallery in ShootProof and add it here as a draft.
    `body`: client_id (a shared session), title, expires_on, all optional.
    Returns the gallery as the session page shows it, with `made` saying what
    happened for the toast."""
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    key = sessions.key_of(bookings[0])
    lead = sessions.lead_of(bookings)
    client_id = str(body.get("client_id") or "").strip() or lead.get("client_id")
    if not client_id or client_id not in [b.get("client_id") for b in bookings]:
        raise HTTPException(status_code=400, detail="Choose a customer who is part of this session.")
    state = await _ready(g)
    client = _with_email(await db.clients.find_one({"id": client_id, "deleted_at": {"$in": [None, ""]}}, {"_id": 0, "id": 1, "name": 1, "email": 1}))
    async with _making.setdefault(key, asyncio.Lock()):
        again = await _recent(g, key, client_id)
        if again:   # the same press, arriving twice
            return await _again(g, again)
        # The same checks as a pasted gallery, BEFORE anything is made in ShootProof.
        await galleries.check_can_attach(g, bookings)
        expires = galleries._clean_expiry(body.get("expires_on"))
        made = await _make_event(g, state, client, name=_event_name(bookings, client_id, str(client.get("name") or "")),
                                 event_date=_event_date(g, bookings), expires=expires)
        try:
            saved = await galleries.attach(
                g, booking_id, {"client_id": client_id, "title": body.get("title"), "expires_on": expires}, user,
                trusted_url=made["link"], advance=False, extra={"shootproof": made["keep"]})
        except Exception:
            await _undo(g, made["brand"], made["event"])   # nothing here points at it, so it would be lost in ShootProof
            raise
    sheet = made["sheet"]
    return {**saved, "made": {"again": False, "for_sale": bool(sheet), "price_sheet": (sheet or {}).get("name") or ""}}


async def create_for_client(g: dict, body: dict, user: dict) -> dict:
    """Make a gallery in ShootProof for a customer who has no session in this
    app (photos taken before the app, or with no booking), and add it here as
    a draft. `body`: client_id; optionally pet_names (free text), taken_on,
    title, expires_on, and request_id (the screen's own mark for this press,
    so the same press arriving twice makes one gallery)."""
    state = await _ready(g)
    # The same checks as a pasted gallery, BEFORE anything is made in ShootProof.
    client = _with_email(await galleries.check_can_add_for_client(g, body.get("client_id")))
    request_id = str(body.get("request_id") or "").strip()[:64]
    pets = " ".join(str(body.get("pet_names") or "").split())[:120]
    taken = galleries._clean_day(body.get("taken_on"))
    expires = galleries._clean_expiry(body.get("expires_on"))
    async with _making.setdefault(f"client:{client['id']}", asyncio.Lock()):
        again = await _recent(g, "", client["id"], request_id)
        if again:
            return {**(await _again(g, again)), "client_name": client.get("name") or ""}
        name = " - ".join(x for x in (pets, str(client.get("name") or ""), pretty_date(taken) if taken else "") if x)[:100] or "Photography"
        when = datetime.fromisoformat(f"{taken}T12:00:00").replace(tzinfo=g["BUSINESS_TZ"]).isoformat() if taken else None
        made = await _make_event(g, state, client, name=name, event_date=when, expires=expires)
        try:
            saved = await galleries.add_for_client(
                g, {"client_id": client["id"], "title": body.get("title"), "pet_names": pets, "taken_on": taken, "expires_on": expires}, user,
                trusted_url=made["link"], extra={"shootproof": {**made["keep"], "request_id": request_id}})
        except Exception:
            await _undo(g, made["brand"], made["event"])
            raise
    sheet = made["sheet"]
    return {**saved, "made": {"again": False, "for_sale": bool(sheet), "price_sheet": (sheet or {}).get("name") or ""}}


async def _attach(g: dict, brand: str, event_id: str, contact: str) -> None:
    """Attach the customer to the gallery when ShootProof's answer doesn't show them on it. The gallery was
    made naming them, so this is a second way to the same end: it never undoes a gallery that was made.
    (A 409 here means "Event already has a contact": they are attached.)"""
    try:
        await shootproof.call(g, "PUT", f"/brand/{brand}/event/{event_id}/contact/{contact}")
    except shootproof.ShootProofError as exc:
        if "409" not in str(exc):
            _log.warning("shootproof: gallery %s was made, but the customer may not be attached to it: %s", event_id, exc)


async def _undo(g: dict, brand: str, event: Dict[str, Any]) -> None:
    """Take back a gallery that was made in ShootProof but could not be finished. Never raises."""
    if not isinstance(event, dict) or event.get("id") in (None, ""):
        return
    try:
        await shootproof.call(g, "DELETE", f"/brand/{brand}/event/{event['id']}")
    except shootproof.ShootProofError as exc:
        _log.error("shootproof: gallery %s was made but not finished, and could not be removed again: %s", event.get("id"), exc)


# ───────────────────────────────────────────── delivering it

async def switch_on(g: dict, gallery: dict) -> None:
    """Make a ShootProof gallery openable by its customer. Called just before
    a gallery is delivered here. Does nothing for a pasted gallery. Raises
    HTTPException (and so stops the delivery) when ShootProof can't do it."""
    sp = gallery.get("shootproof") if isinstance(gallery.get("shootproof"), dict) else None
    if not sp or not sp.get("event_id"):
        return
    event = await _switch_on_event(g, sp, then="deliver it", so="it was not delivered")
    await _cover_at_delivery(g, gallery, event)
    await g["db"].photo_galleries.update_one({"id": gallery["id"]}, {"$set": {"shootproof.status": ON, "shootproof.switched_on_at": g["now_iso"]()}})


async def _switch_on_event(g: dict, sp: dict, *, then: str, so: str) -> dict:
    """Switch the gallery on in ShootProof if it isn't, and return it as ShootProof has it.
    Refused (HTTPException) for one that is archived or has no photos, and when ShootProof can't do it."""
    path = f"/brand/{sp.get('brand_id')}/event/{sp['event_id']}"
    try:
        event = await shootproof.call(g, "GET", path)
        if event.get("eventStatus") == "archived":
            raise HTTPException(status_code=409, detail=f"This gallery is archived in ShootProof, so customers can't open it. Un-archive it there, then {then}.")
        if photos_in(event) == 0:
            raise HTTPException(status_code=409, detail=f"This gallery has no photos in ShootProof yet. Upload them there first, then {then}.")
        if event.get("eventStatus") != ON:
            # Its own name and date go back with the new status, so nothing changed in ShootProof is undone.
            await shootproof.call(g, "PATCH", path, body={"type": "event", "name": event.get("name"), "eventDate": event.get("eventDate"),
                                                          "eventStatus": ON})
    except shootproof.ShootProofError as exc:
        raise _refuse(exc, f"The gallery couldn't be switched on in ShootProof, so {so}.")
    return event


# ───────────────────────────────────────────── a photo order's gallery

async def ready_words(g: dict) -> dict:
    """What a screen needs to offer "Create ShootProof gallery": whether it can, and what the gallery will sell from."""
    state = await status(g)
    return {"ready": state["ready"], "for_sale": bool(state["price_sheet"]), "price_sheet_name": (state["price_sheet"] or {}).get("name") or ""}


def _day_or_none(g: dict, raw: Any) -> Optional[str]:
    try:
        return datetime.fromisoformat(f"{str(raw)[:10]}T12:00:00").replace(tzinfo=g["BUSINESS_TZ"]).isoformat()
    except (TypeError, ValueError):
        return None


async def create_for_order(g: dict, orders: Any, where: dict, owner: dict) -> dict:
    """Make the gallery for one paid photo order: its customer's own, holding
    the photos they bought, free to download, and (with a price sheet chosen)
    with prints for sale. `orders` is the order's collection and `where`
    finds it. One gallery per order: a second press gets the first one.
    Returns {"again": bool, "for_sale": bool, "price_sheet": str}."""
    state = await _ready(g)
    async with _making.setdefault(f"order:{where.get('id')}", asyncio.Lock()):
        order = await orders.find_one(where, {"_id": 0})
        if not order:
            raise HTTPException(status_code=404, detail="Photo order not found")
        have = order.get("shootproof") if isinstance(order.get("shootproof"), dict) else None
        if have and have.get("event_id"):
            return {"again": True, "for_sale": bool(have.get("price_sheet_id")), "price_sheet": have.get("price_sheet_name") or ""}
        if order.get("status") == "ordered":
            raise HTTPException(status_code=409, detail="Take payment first. A gallery of free downloads is for photos that are paid for.")
        if order.get("status") == "refunded":
            raise HTTPException(status_code=409, detail="This order was refunded at the register, so it gets no gallery.")
        customer = _with_email({"id": order.get("client_id") or "", "name": order.get("primary_contact") or "", "email": order.get("email") or ""})
        dogs = [d for d in order.get("dogs") or [] if d]
        pets = dogs[0] if len(dogs) == 1 else (", ".join(dogs[:-1]) + " and " + dogs[-1] if dogs else "")
        what = str(owner.get("photos_title") or owner.get("name") or "Photos")
        name = " - ".join(x for x in (pets, customer["name"], what) if x)[:100 - len(str(order.get("order_number") or "")) - 3]
        name = f"{name} ({order['order_number']})" if order.get("order_number") else name
        when = _day_or_none(g, order.get("reservation_date")) or _day_or_none(g, owner.get("date")) or _day_or_none(g, owner.get("event_date"))
        made = await _make_event(g, state, customer, name=name, event_date=when, expires=None, free_downloads=True)
        try:
            changes: Dict[str, Any] = {"shootproof": {**made["keep"], "client_url": made["link"]}, "updated_at": g["now_iso"]()}
            if not str(order.get("delivery_link") or "").strip():
                changes["delivery_link"] = made["link"]   # what Send will email, unless staff type something else
            await orders.update_one(where, {"$set": changes})
        except Exception:
            await _undo(g, made["brand"], made["event"])   # nothing here points at it, so it would be lost in ShootProof
            raise
    sheet = made["sheet"]
    return {"again": False, "for_sale": bool(sheet), "price_sheet": (sheet or {}).get("name") or ""}


async def switch_on_for_order(g: dict, orders: Any, where: dict, order: dict, link: str) -> None:
    """Before a photo order's link is emailed: if it is the order's own
    ShootProof gallery, switch that on, so the customer is never sent a
    gallery they can't open. Any other link (Drive, Dropbox, another gallery)
    is none of ShootProof's business. Raises HTTPException to stop the send."""
    sp = order.get("shootproof") if isinstance(order.get("shootproof"), dict) else None
    if not sp or not sp.get("event_id") or str(link or "").strip() != sp.get("client_url"):
        return
    await _switch_on_event(g, sp, then="send it", so="the photos were not sent")
    await orders.update_one(where, {"$set": {"shootproof.status": ON, "shootproof.switched_on_at": g["now_iso"]()}})


# ───────────────────────────────────────────── its cover picture

async def _fetch_image(url: str) -> bytes:
    """One picture from ShootProof's picture servers. Their addresses are not the
    API, so this app's ShootProof access is NOT sent with the request."""
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as http:
            async with http.stream("GET", url) as resp:
                if resp.status_code != 200:
                    raise shootproof.ShootProofError(f"ShootProof's picture couldn't be fetched (error {resp.status_code}).")
                parts, size = [], 0
                async for chunk in resp.aiter_bytes():
                    size += len(chunk)
                    if size > COVER_FETCH_LIMIT:
                        raise shootproof.ShootProofError("ShootProof's picture is too large to use as a cover.")
                    parts.append(chunk)
                return b"".join(parts)
    except httpx.HTTPError as exc:
        raise shootproof.ShootProofError(f"ShootProof's picture couldn't be fetched ({type(exc).__name__}).")


def _picture_url(image: Any) -> str:
    """The address of a size of this picture that suits a card, from ShootProof's own list of sizes."""
    urls = image.get("displayUrl") if isinstance(image, dict) else None
    if not isinstance(urls, dict):
        return ""
    for size in COVER_SIZES:
        url = str(urls.get(size) or "")
        host = host_of(url)
        if not url.startswith("https://") or not host or host == "localhost":
            continue
        try:
            ipaddress.ip_address(host)   # a bare number is not one of ShootProof's picture servers
        except ValueError:
            return url
    return ""


def _as_cover(blob: bytes) -> str:
    """The picture as this app keeps a gallery's cover: a small JPEG held on the gallery itself."""
    try:
        from PIL import Image, ImageOps
        picture = ImageOps.exif_transpose(Image.open(io.BytesIO(blob))).convert("RGB")
        for side, quality in ((900, 80), (800, 72), (640, 68), (480, 60)):
            small = picture.copy()
            small.thumbnail((side, side))
            out = io.BytesIO()
            small.save(out, "JPEG", quality=quality, optimize=True)
            if out.tell() <= galleries.MAX_COVER_BYTES:
                return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode("ascii")
    except shootproof.ShootProofError:
        raise
    except Exception as exc:   # not a picture PIL can read
        raise shootproof.ShootProofError(f"ShootProof's picture couldn't be read ({type(exc).__name__}).")
    raise shootproof.ShootProofError("ShootProof's picture couldn't be made small enough to use as a cover.")


async def _cover_of(g: dict, sp: dict, event: Optional[dict] = None) -> str:
    """The gallery's cover as ShootProof has it now: the cover photo chosen there,
    else its first photo. "" when the gallery has no photos. Raises ShootProofError."""
    path = f"/brand/{sp.get('brand_id')}/event/{sp['event_id']}"
    event = event if isinstance(event, dict) and event else await shootproof.call(g, "GET", path)
    chosen = event.get("coverPhoto") if isinstance(event.get("coverPhoto"), dict) else None
    url = _picture_url(chosen) if chosen and chosen.get("coverPhotoStatus") in (None, "", "active") else ""
    if not url:
        first = [i for i in (await shootproof.call(g, "GET", f"{path}/photo", params={"rows": 1})).get("items") or [] if isinstance(i, dict)]
        url = _picture_url(first[0]) if first else ""
    return _as_cover(await _fetch_image(url)) if url else ""


async def _keep_cover(g: dict, gallery_id: str, cover: str) -> dict:
    changes = {"cover_image": cover, "cover_source": COVER_FROM_SHOOTPROOF, "updated_at": g["now_iso"]()}
    await g["db"].photo_galleries.update_one({"id": gallery_id}, {"$set": changes})
    return changes


async def _cover_at_delivery(g: dict, gallery: dict, event: dict) -> None:
    """Fetch the cover as the gallery is delivered. Never raises: a cover is
    a nicety, and the delivery goes ahead without one. A cover staff uploaded
    themselves is left alone."""
    sp = gallery.get("shootproof") or {}
    if gallery.get("cover_image") and gallery.get("cover_source") != COVER_FROM_SHOOTPROOF:
        return
    try:
        cover = await _cover_of(g, sp, event)
        if cover:
            await _keep_cover(g, gallery["id"], cover)
    except Exception as exc:
        _log.warning("shootproof: gallery %s was delivered without its cover picture: %s", sp.get("event_id"), exc)


async def use_cover(g: dict, gallery_id: str, user: dict) -> dict:
    """Staff asked for the gallery's cover picture to be fetched from ShootProof
    (again). It replaces whatever cover the gallery has here."""
    gallery = await galleries._get(g, gallery_id)
    sp = gallery.get("shootproof") if isinstance(gallery.get("shootproof"), dict) else None
    if not sp or not sp.get("event_id"):
        raise HTTPException(status_code=400, detail="This gallery's link was pasted, so its cover can't be fetched. Add a cover picture with Edit.")
    try:
        cover = await _cover_of(g, sp)
    except shootproof.ShootProofError as exc:
        raise _refuse(exc, "The cover picture wasn't changed.")
    if not cover:
        raise HTTPException(status_code=409, detail="This gallery has no photos in ShootProof yet, so there is no cover picture to use.")
    return await galleries._staff_one(g, {**gallery, **(await _keep_cover(g, gallery_id, cover))})


def photos_in(event: Any) -> Optional[int]:
    try:
        return int((event or {}).get("photosCount"))
    except (TypeError, ValueError):
        return None


async def photo_count(g: dict, gallery: dict) -> Optional[int]:
    """How many photos the gallery has in ShootProof right now, or None when
    that can't be told (a pasted gallery, not connected, ShootProof unreachable)."""
    sp = gallery.get("shootproof") if isinstance(gallery.get("shootproof"), dict) else None
    if not sp or not sp.get("event_id"):
        return None
    try:
        return photos_in(await shootproof.call(g, "GET", f"/brand/{sp.get('brand_id')}/event/{sp['event_id']}"))
    except shootproof.ShootProofError:
        return None


def host_of(url: str) -> str:
    try:
        return (urlsplit(str(url or "")).hostname or "").lower()
    except ValueError:
        return ""
