"""Routes for the public marketing website and the admin's Website section.

Public (no account; read-only):
    GET  /api/public/website/site                site-wide data: nav, facts, banners, redirects, page list
    GET  /api/public/website/pages/{key}         one published page, ready to render
    GET  /api/public/website/photos/{id}/{size}  a website photo (WEBP derivative)

Admin (permission ``website``):
    GET  /api/admin/website/overview
    GET  /api/admin/website/pages/{key}
    PUT  /api/admin/website/pages/{key}/draft          save draft (optimistic: base_revision)
    POST /api/admin/website/pages/{key}/publish
    POST /api/admin/website/pages/{key}/discard-draft
    POST /api/admin/website/pages/{key}/preview        render unsaved content
    GET  /api/admin/website/pages/{key}/versions
    POST /api/admin/website/pages/{key}/versions/{n}/restore   → into the draft
    GET/PUT          /api/admin/website/config
    GET/POST         /api/admin/website/banners
    PUT/DELETE       /api/admin/website/banners/{id}
    GET/POST         /api/admin/website/photos
    PATCH/DELETE     /api/admin/website/photos/{id}

Prices, hours, address and the household discount are NOT edited here: they
stay in Services, Settings → Business Hours and Settings → Public Website,
which bookings already use. The admin screen links to them and the overview
reports exactly what the website will show.

Every write is recorded by the app's audit-log middleware (admin writes to
/api/*), and every write bumps ``content_version`` so the website container
knows to drop its cache.
"""
from __future__ import annotations

import hmac
import os
import uuid
from datetime import date
from typing import Any, Dict, List, Literal, Optional

from fastapi import Depends, HTTPException, Request, Response
from pymongo.errors import DuplicateKeyError
from pydantic import BaseModel, Field, ValidationError, field_validator, model_validator

from domains.backup import deletion_log
from domains.public_site.routes import _public_site_info
from domains.shop import media as shop_media
from domains.website import content as content_mod
from domains.website import facts as facts_mod
from domains.website import render as render_mod

CONFIG_ID = "global"
PUBLIC_CACHE = "public, max-age=60, stale-while-revalidate=300"

DEFAULT_CONFIG: Dict[str, Any] = {
    "canonical_base_url": render_mod.DEFAULT_CANONICAL,
    "booking_base_url": render_mod.DEFAULT_BOOKING,
    "hours_note": "",
    "closed_day_label": "By appointment",
    "price_services": {},
    "google_site_verification": "",
    "bing_site_verification": "",
    "default_og_image_id": None,
    # Off the search engines until the owner says the site is ready: a
    # preview hostname must never be indexed ahead of the real launch.
    "site_noindex": True,
    "redirects": content_mod.DEFAULT_REDIRECTS,
    "content_version": 0,
}


def _https_base(v: str) -> str:
    v = (v or "").strip().rstrip("/")
    if not v.startswith("https://") or any(c in v for c in " <>\"'") or v.count("/") > 2:
        raise ValueError("Use a full https:// address with no path, e.g. https://www.example.com.")
    return v


class Redirect(BaseModel):
    from_: str = Field(alias="from", min_length=2, max_length=200)
    to: str = Field(min_length=1, max_length=500)
    permanent: bool = True
    model_config = {"populate_by_name": True}

    @field_validator("from_")
    @classmethod
    def _f(cls, v):
        v = v.strip()
        if not v.startswith("/") or v.startswith("//") or " " in v or (v.count("*") > 1) or ("*" in v and not v.endswith("/*")):
            raise ValueError("A redirect starts at a path like /old-page (a trailing /* matches everything under it).")
        if v.rstrip("/") in {p["path"] for p in content_mod.PAGES.values() if p["path"] != "/"}:
            raise ValueError(f"{v} is one of the website's own pages and cannot be redirected.")
        return v

    @field_validator("to")
    @classmethod
    def _t(cls, v):
        v = v.strip()
        if not (v.startswith("https://") or (v.startswith("/") and not v.startswith("//"))) or " " in v:
            raise ValueError("A redirect goes to a page on this site (/page) or an https:// address.")
        return v


class ConfigIn(BaseModel):
    canonical_base_url: Optional[str] = None
    booking_base_url: Optional[str] = None
    hours_note: Optional[str] = Field(default=None, max_length=120)
    closed_day_label: Optional[str] = Field(default=None, max_length=40)
    price_services: Optional[Dict[Literal["daycare", "boarding"], Optional[str]]] = None
    google_site_verification: Optional[str] = Field(default=None, max_length=120, pattern=r"^[A-Za-z0-9_\-]*$")
    bing_site_verification: Optional[str] = Field(default=None, max_length=120, pattern=r"^[A-Za-z0-9_\-]*$")
    default_og_image_id: Optional[str] = Field(default=None, max_length=64)
    site_noindex: Optional[bool] = None
    redirects: Optional[List[Redirect]] = Field(default=None, max_length=200)

    @field_validator("canonical_base_url", "booking_base_url")
    @classmethod
    def _u(cls, v):
        return None if v is None else _https_base(v)

    @model_validator(mode="after")
    def _distinct_redirects(self):
        if self.redirects:
            froms = [r.from_ for r in self.redirects]
            dupes = sorted({f for f in froms if froms.count(f) > 1})
            if dupes:
                raise ValueError("Each old address can redirect once; repeated: " + ", ".join(dupes))
        return self


class DraftIn(BaseModel):
    content: Dict[str, Any]
    base_revision: int = Field(ge=0)


class PublishIn(BaseModel):
    base_revision: int = Field(ge=0)
    note: str = Field(default="", max_length=200)


class BannerIn(BaseModel):
    message: str = Field(min_length=1, max_length=200)
    link_label: str = Field(default="", max_length=40)
    link_href: str = Field(default="", max_length=500)
    tone: Literal["info", "alert", "celebrate"] = "info"
    starts_on: Optional[date] = None
    ends_on: Optional[date] = None
    pages: List[Literal[content_mod.PAGE_KEYS]] = Field(default_factory=list)   # empty = every page
    active: bool = True

    @field_validator("message", "link_label", mode="before")
    @classmethod
    def _c(cls, v):
        return content_mod._clean(v).replace("\n", " ")

    @model_validator(mode="after")
    def _check(self):
        if self.link_href:
            problem = content_mod.href_problem(self.link_href)
            if problem:
                raise ValueError(problem)
            if not self.link_label:
                raise ValueError("A banner link needs a label.")
        if self.starts_on and self.ends_on and self.ends_on < self.starts_on:
            raise ValueError("The end date is before the start date.")
        bad = facts_mod.unknown_tokens(self.message)
        if bad:
            raise ValueError("Unknown placeholder(s): " + ", ".join(bad))
        return self


class PhotoUploadIn(BaseModel):
    data: str = Field(min_length=10)
    filename: str = Field(min_length=1, max_length=140)
    alt: str = Field(default="", max_length=250)
    caption: str = Field(default="", max_length=250)
    decorative: bool = False

    @model_validator(mode="after")
    def _alt(self):
        self.alt = content_mod._clean(self.alt).replace("\n", " ")
        if not self.decorative and len(self.alt) < 5:
            raise ValueError("Describe the photo for people using screen readers (at least a few words), "
                             "or mark it decorative.")
        return self


class PhotoPatchIn(BaseModel):
    alt: Optional[str] = Field(default=None, max_length=250)
    caption: Optional[str] = Field(default=None, max_length=250)
    decorative: Optional[bool] = None


def _validation_detail(e: ValidationError) -> str:
    msgs = []
    for err in e.errors()[:6]:
        where = ".".join(str(x) for x in err.get("loc", ()) if x != "__root__")
        msg = str(err.get("msg", "")).removeprefix("Value error, ")
        msgs.append(f"{where}: {msg}" if where else msg)
    return " ".join(msgs) or "The page content is not valid."


async def ensure_indexes(db) -> None:
    await db.website_pages.create_index("key", unique=True)
    await db.website_page_versions.create_index([("page_key", 1), ("version", -1)], unique=True)
    await db.website_photos.create_index("id", unique=True)
    await db.website_banners.create_index("id", unique=True)


def register_website_routes(*, api, server_globals: dict) -> None:
    def g(name):
        return server_globals[name]

    def db():
        return server_globals["db"]

    perm = g("require_admin_and_permission")("website")

    # ---------------------------------------------------------------- helpers

    async def _config() -> Dict[str, Any]:
        doc = await db().website_config.find_one({"id": CONFIG_ID}, {"_id": 0}) or {}
        return {**DEFAULT_CONFIG, **{k: v for k, v in doc.items() if k != "id"}}

    async def _bump(user: Optional[dict] = None) -> None:
        await db().website_config.update_one(
            {"id": CONFIG_ID},
            {"$inc": {"content_version": 1},
             "$set": {"updated_at": g("now_iso")(), "updated_by": (user or {}).get("id")}},
            upsert=True)

    async def _facts(config: dict) -> Dict[str, Any]:
        settings = await g("get_settings")() or {}
        site = _public_site_info(settings, g("_default_settings"))
        try:
            services = await g("public_list_services")()
        except Exception:   # a pricing hiccup must not take the website down
            services = []
        return facts_mod.build_facts(settings=settings, site=site, services=services, config=config)

    async def _photos(ids: List[str]) -> Dict[str, dict]:
        ids = sorted({i for i in ids if i})
        if not ids:
            return {}
        rows = await db().website_photos.find(
            {"id": {"$in": ids}},
            {"_id": 0, "id": 1, "alt": 1, "caption": 1, "decorative": 1,
             "derivatives.thumb.w": 1, "derivatives.thumb.h": 1, "derivatives.card.w": 1, "derivatives.card.h": 1,
             "derivatives.pdp.w": 1, "derivatives.pdp.h": 1, "derivatives.zoom.w": 1, "derivatives.zoom.h": 1},
        ).to_list(len(ids))
        return {r["id"]: r for r in rows}

    async def _page_doc(key: str) -> Dict[str, Any]:
        doc = await db().website_pages.find_one({"key": key}, {"_id": 0})
        if doc:
            return doc
        seed = content_mod.default_page(key)
        return {"key": key, "draft": seed, "published": seed, "revision": 0, "published_version": 0,
                "published_at": None, "seeded": True}

    CONFLICT = "Someone else saved this page since you opened it. Reload to see their changes."

    async def _write_page(doc: Dict[str, Any], fields: Dict[str, Any]) -> int:
        """Compare-and-swap on the page's revision: a save made from a stale
        copy is refused (409) rather than silently overwriting someone else's
        work. The first save of a never-edited page inserts it; the unique
        index on `key` makes two simultaneous first saves a conflict too."""
        rev = doc.get("revision", 0) + 1
        if doc.get("seeded"):
            row = {"key": doc["key"], "draft": doc["draft"], "published": doc["published"],
                   "published_version": 0, "published_at": None, **fields, "revision": rev}
            try:
                await db().website_pages.insert_one(dict(row))
            except DuplicateKeyError:
                raise HTTPException(status_code=409, detail=CONFLICT)
            return rev
        res = await db().website_pages.update_one(
            {"key": doc["key"], "revision": doc.get("revision", 0)}, {"$set": {**fields, "revision": rev}})
        if res.matched_count == 0:
            raise HTTPException(status_code=409, detail=CONFLICT)
        return rev

    def _key(key: str) -> str:
        if key not in content_mod.PAGES:
            raise HTTPException(status_code=404, detail="Unknown page.")
        return key

    def _validate(content: Dict[str, Any]) -> Dict[str, Any]:
        try:
            return content_mod.PageContent.model_validate(content).model_dump()
        except ValidationError as e:
            raise HTTPException(status_code=422, detail=_validation_detail(e))

    async def _check_photos_exist(content: Dict[str, Any]) -> None:
        refs = content_mod.all_image_refs(content)
        if not refs:
            return
        found = await _photos(refs)
        gone = [r for r in refs if r not in found]
        if gone:
            raise HTTPException(status_code=422, detail="A section points at a photo that is not in the website "
                                                        "photo library any more. Choose another photo.")

    async def _resolve(key: str, page_content: Dict[str, Any], config: dict, facts: dict) -> Dict[str, Any]:
        photos = await _photos(content_mod.all_image_refs(page_content) + [config.get("default_og_image_id")])
        return render_mod.resolve_page(key=key, content=page_content, facts=facts, config=config, photos=photos)

    def _internal(request: Request) -> bool:
        """The website container's own server-side reads carry a shared secret
        so they are not throttled as if every visitor were one IP."""
        secret = os.environ.get("WEBSITE_INTERNAL_TOKEN", "")
        sent = request.headers.get("x-website-token", "")
        return bool(secret) and bool(sent) and hmac.compare_digest(secret, sent)

    async def _limit(request: Request, scope: str, limit: int) -> None:
        if _internal(request):
            return
        await g("_enforce_rate_limit")(request, scope, g("_client_ip")(request), limit=limit, window_seconds=60)

    def _banner_live(b: dict, today: date) -> bool:
        if not b.get("active"):
            return False
        if b.get("starts_on") and str(b["starts_on"]) > today.isoformat():
            return False
        if b.get("ends_on") and str(b["ends_on"]) < today.isoformat():
            return False
        return True

    async def _banners(facts: dict, config: dict, live_only: bool) -> List[dict]:
        rows = await db().website_banners.find({}, {"_id": 0}).sort("created_at", -1).to_list(200)
        if not live_only:
            return rows
        today = g("business_today")()
        out = []
        for b in rows:
            if not _banner_live(b, today):
                continue
            link = render_mod.resolve_href(b["link_href"], facts, config) if b.get("link_href") else None
            out.append({"id": b["id"], "message": facts_mod.fill_tokens(b.get("message") or "", facts),
                        "tone": b.get("tone") or "info", "pages": b.get("pages") or [],
                        "link": {"label": b.get("link_label") or "", **link} if link else None})
        return out

    # ---------------------------------------------------------------- public

    @api.get("/public/website/site")
    async def public_website_site(request: Request, response: Response):
        await _limit(request, "website_site", 240)
        config = await _config()
        facts = await _facts(config)
        pages = await db().website_pages.find({}, {"_id": 0, "key": 1, "published_at": 1,
                                                   "published.seo.noindex": 1}).to_list(50)
        by_key = {p["key"]: p for p in pages}
        response.headers["Cache-Control"] = PUBLIC_CACHE
        return {
            "content_version": config.get("content_version", 0),
            "canonical_base_url": config["canonical_base_url"],
            "booking_base_url": config["booking_base_url"],
            "site_noindex": bool(config.get("site_noindex")),
            "verification": {"google": config.get("google_site_verification") or "",
                             "bing": config.get("bing_site_verification") or ""},
            "nav": [{"key": k, **v} for k, v in content_mod.PAGES.items()],
            "pages": [{"key": k, "path": v["path"], "url": render_mod.page_url(k, config),
                       "lastmod": (by_key.get(k) or {}).get("published_at"),
                       "noindex": bool(((by_key.get(k) or {}).get("published") or {}).get("seo", {}).get("noindex"))}
                      for k, v in content_mod.PAGES.items()],
            "redirects": config.get("redirects") or [],
            "facts": {k: v for k, v in facts.items() if k != "business_hours"},
            "local_business": render_mod.local_business(facts, config),
            "banners": await _banners(facts, config, live_only=True),
        }

    @api.get("/public/website/pages/{key}")
    async def public_website_page(key: str, request: Request, response: Response):
        await _limit(request, "website_page", 240)
        _key(key)
        config = await _config()
        facts = await _facts(config)
        doc = await _page_doc(key)
        page = await _resolve(key, doc["published"], config, facts)
        page.pop("missing_facts", None)   # an admin concern, not a visitor's
        page["content_version"] = config.get("content_version", 0)
        page["banners"] = [b for b in await _banners(facts, config, live_only=True)
                           if not b["pages"] or key in b["pages"]]
        response.headers["Cache-Control"] = PUBLIC_CACHE
        return page

    @api.get("/public/website/photos/{photo_id}/{size}")
    async def public_website_photo(photo_id: str, size: str, request: Request):
        await _limit(request, "website_photo", 600)
        if size not in shop_media.SIZES:
            raise HTTPException(status_code=404, detail="Not found.")
        row = await db().website_photos.find_one({"id": photo_id}, {"_id": 0, f"derivatives.{size}": 1})
        deriv = ((row or {}).get("derivatives") or {}).get(size)
        if not deriv:
            raise HTTPException(status_code=404, detail="Not found.")
        etag = f'"{deriv["etag"]}"'
        headers = {"ETag": etag, "Cache-Control": "public, max-age=31536000, immutable",
                   "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline"}
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers=headers)
        return Response(content=bytes(deriv["data"]), media_type=deriv["mime"], headers=headers)

    # ---------------------------------------------------------------- admin: pages

    @api.get("/admin/website/overview")
    async def admin_website_overview(_: dict = Depends(perm)):
        config = await _config()
        facts = await _facts(config)
        pages = []
        for key, meta in content_mod.PAGES.items():
            doc = await _page_doc(key)
            preview = await _resolve(key, doc["draft"], config, facts)
            pages.append({
                "key": key, **meta, "url": render_mod.page_url(key, config),
                "revision": doc.get("revision", 0), "published_version": doc.get("published_version", 0),
                "published_at": doc.get("published_at"), "draft_updated_at": doc.get("draft_updated_at"),
                "has_unpublished_changes": doc["draft"] != doc["published"],
                "never_edited": bool(doc.get("seeded")),
                "missing_facts": preview["missing_facts"],
            })
        return {"pages": pages, "facts": facts, "config": config,
                "tokens": {name: fn(facts) for name, fn in facts_mod.TOKENS.items()},
                "actions": content_mod.INTERNAL_ACTIONS, "section_types": list(content_mod.SECTION_TYPES),
                "sources": {
                    "prices": "Services (each service's base price) and Settings → Pricing → additional-dog discount",
                    "hours": "Settings → Business Hours",
                    "contact": "Settings → Marketing & Branding → Public Website",
                }}

    @api.get("/admin/website/pages/{key}")
    async def admin_website_page(key: str, _: dict = Depends(perm)):
        _key(key)
        config = await _config()
        facts = await _facts(config)
        doc = await _page_doc(key)
        return {**doc, "has_unpublished_changes": doc["draft"] != doc["published"],
                "preview": await _resolve(key, doc["draft"], config, facts)}

    @api.post("/admin/website/pages/{key}/preview")
    async def admin_website_preview(key: str, body: Dict[str, Any], _: dict = Depends(perm)):
        _key(key)
        content = _validate(body.get("content") if isinstance(body.get("content"), dict) else body)
        config = await _config()
        return await _resolve(key, content, config, await _facts(config))

    @api.put("/admin/website/pages/{key}/draft")
    async def admin_website_save_draft(key: str, body: DraftIn, user: dict = Depends(perm)):
        _key(key)
        content = _validate(body.content)
        await _check_photos_exist(content)
        doc = await _page_doc(key)
        if body.base_revision != doc.get("revision", 0):
            raise HTTPException(status_code=409, detail="Someone else saved this page since you opened it. "
                                                        "Reload to see their changes.")
        rev = await _write_page(doc, {"draft": content, "draft_updated_at": g("now_iso")(),
                                      "draft_updated_by": user.get("id")})
        return {"ok": True, "revision": rev, "has_unpublished_changes": content != doc["published"]}

    @api.post("/admin/website/pages/{key}/publish")
    async def admin_website_publish(key: str, body: PublishIn, user: dict = Depends(perm)):
        _key(key)
        doc = await _page_doc(key)
        if body.base_revision != doc.get("revision", 0):
            raise HTTPException(status_code=409, detail="This page changed since you opened it. Reload first.")
        content = _validate(doc["draft"])
        await _check_photos_exist(content)
        version = (doc.get("published_version") or 0) + 1
        now = g("now_iso")()
        rev = await _write_page(doc, {"draft": content, "published": content, "published_version": version,
                                      "published_at": now, "published_by": user.get("id")})
        await db().website_page_versions.insert_one({
            "id": str(uuid.uuid4()), "page_key": key, "version": version, "content": content,
            "published_at": now, "published_by": user.get("id"),
            "published_by_name": user.get("name") or "", "note": body.note.strip(),
        })
        await _bump(user)
        return {"ok": True, "published_version": version, "published_at": now, "revision": rev}

    @api.post("/admin/website/pages/{key}/discard-draft")
    async def admin_website_discard(key: str, user: dict = Depends(perm)):
        _key(key)
        doc = await _page_doc(key)
        if doc.get("seeded"):
            return {"ok": True, "revision": 0}
        rev = await _write_page(doc, {"draft": doc["published"], "draft_updated_at": g("now_iso")(),
                                      "draft_updated_by": user.get("id")})
        return {"ok": True, "revision": rev}

    @api.get("/admin/website/pages/{key}/versions")
    async def admin_website_versions(key: str, _: dict = Depends(perm)):
        _key(key)
        rows = await db().website_page_versions.find(
            {"page_key": key}, {"_id": 0, "content": 0}).sort("version", -1).to_list(100)
        return {"versions": rows}

    @api.post("/admin/website/pages/{key}/versions/{version}/restore")
    async def admin_website_restore(key: str, version: int, user: dict = Depends(perm)):
        """Copies an old published version into the draft. Nothing goes live
        until the owner presses Publish."""
        _key(key)
        old = await db().website_page_versions.find_one({"page_key": key, "version": version}, {"_id": 0})
        if not old:
            raise HTTPException(status_code=404, detail="That version does not exist.")
        content = _validate(old["content"])
        doc = await _page_doc(key)
        rev = await _write_page(doc, {"draft": content, "draft_updated_at": g("now_iso")(),
                                      "draft_updated_by": user.get("id")})
        return {"ok": True, "revision": rev}

    # ---------------------------------------------------------------- admin: config

    @api.get("/admin/website/config")
    async def admin_website_config(_: dict = Depends(perm)):
        return await _config()

    @api.put("/admin/website/config")
    async def admin_website_save_config(body: ConfigIn, user: dict = Depends(perm)):
        update = body.model_dump(exclude_none=True, by_alias=True)
        if "redirects" in update:
            update["redirects"] = [r.model_dump(by_alias=True) for r in body.redirects or []]
        if "hours_note" in update:
            update["hours_note"] = content_mod._clean(update["hours_note"]).replace("\n", " ")
        if "closed_day_label" in update:
            update["closed_day_label"] = content_mod._clean(update["closed_day_label"]).replace("\n", " ")
        if update.get("default_og_image_id"):
            if not await db().website_photos.find_one({"id": update["default_og_image_id"]}, {"_id": 0, "id": 1}):
                raise HTTPException(status_code=422, detail="That photo is not in the website photo library.")
        if "price_services" in update:
            ids = [v for v in update["price_services"].values() if v]
            if ids:
                found = {s["id"] async for s in db().services.find({"id": {"$in": ids}}, {"_id": 0, "id": 1})}
                if set(ids) - found:
                    raise HTTPException(status_code=422, detail="That service does not exist.")
        if update:
            await db().website_config.update_one({"id": CONFIG_ID}, {"$set": update}, upsert=True)
        await _bump(user)
        return await _config()

    # ---------------------------------------------------------------- admin: banners

    @api.get("/admin/website/banners")
    async def admin_website_banners(_: dict = Depends(perm)):
        config = await _config()
        facts = await _facts(config)
        today = g("business_today")()
        rows = await _banners(facts, config, live_only=False)
        for b in rows:
            b["showing_now"] = _banner_live(b, today)
        return {"banners": rows}

    def _banner_doc(body: BannerIn) -> Dict[str, Any]:
        d = body.model_dump()
        d["starts_on"] = body.starts_on.isoformat() if body.starts_on else None
        d["ends_on"] = body.ends_on.isoformat() if body.ends_on else None
        return d

    @api.post("/admin/website/banners")
    async def admin_website_create_banner(body: BannerIn, user: dict = Depends(perm)):
        now = g("now_iso")()
        doc = {"id": str(uuid.uuid4()), **_banner_doc(body), "created_at": now, "created_by": user.get("id"),
               "updated_at": now}
        await db().website_banners.insert_one(dict(doc))
        await _bump(user)
        return doc

    @api.put("/admin/website/banners/{banner_id}")
    async def admin_website_update_banner(banner_id: str, body: BannerIn, user: dict = Depends(perm)):
        res = await db().website_banners.update_one(
            {"id": banner_id}, {"$set": {**_banner_doc(body), "updated_at": g("now_iso")(),
                                         "updated_by": user.get("id")}})
        if res.matched_count == 0:
            raise HTTPException(status_code=404, detail="Banner not found.")
        await _bump(user)
        return await db().website_banners.find_one({"id": banner_id}, {"_id": 0})

    @api.delete("/admin/website/banners/{banner_id}")
    async def admin_website_delete_banner(banner_id: str, user: dict = Depends(perm)):
        if not await deletion_log.delete_one(db(), "website_banners", {"id": banner_id}):
            raise HTTPException(status_code=404, detail="Banner not found.")
        await _bump(user)
        return {"ok": True}

    # ---------------------------------------------------------------- admin: photos

    def _photo_out(r: dict) -> Dict[str, Any]:
        return {k: r.get(k) for k in ("id", "filename", "alt", "caption", "decorative", "size_bytes",
                                      "uploaded_at", "uploaded_by")} | {
            "sizes": {k: {"w": v.get("w"), "h": v.get("h")} for k, v in (r.get("derivatives") or {}).items()}}

    @api.get("/admin/website/photos")
    async def admin_website_photos(_: dict = Depends(perm)):
        rows = await db().website_photos.find(
            {}, {"_id": 0, "derivatives.thumb.data": 0, "derivatives.card.data": 0,
                 "derivatives.pdp.data": 0, "derivatives.zoom.data": 0}).sort("uploaded_at", -1).to_list(1000)
        used = await _photo_usage()
        return {"photos": [{**_photo_out(r), "used_on": used.get(r["id"], [])} for r in rows]}

    async def _photo_usage() -> Dict[str, List[str]]:
        used: Dict[str, List[str]] = {}
        async for p in db().website_pages.find({}, {"_id": 0, "key": 1, "draft": 1, "published": 1}):
            for ref in set(content_mod.all_image_refs(p.get("draft")) + content_mod.all_image_refs(p.get("published"))):
                used.setdefault(ref, []).append(p["key"])
        config = await _config()
        if config.get("default_og_image_id"):
            used.setdefault(config["default_og_image_id"], []).append("site settings (sharing image)")
        return used

    @api.post("/admin/website/photos")
    async def admin_website_upload_photo(body: PhotoUploadIn, user: dict = Depends(perm)):
        # The Shop's image pipeline: JPEG/PNG/WEBP only, 5 MB and 50 MP ceilings,
        # Pillow-validated, re-encoded to WEBP (which also drops camera EXIF/GPS).
        mime, blob = shop_media.decode_data_url(body.data)
        derivatives = shop_media.build_derivatives(blob)
        doc = {"id": str(uuid.uuid4()), "filename": body.filename[:140], "alt": body.alt,
               "caption": content_mod._clean(body.caption).replace("\n", " "), "decorative": body.decorative,
               "mime": mime, "size_bytes": len(blob), "derivatives": derivatives,
               "uploaded_at": g("now_iso")(), "uploaded_by": user.get("id")}
        await db().website_photos.insert_one(dict(doc))
        return {**_photo_out(doc), "used_on": []}

    @api.patch("/admin/website/photos/{photo_id}")
    async def admin_website_patch_photo(photo_id: str, body: PhotoPatchIn, user: dict = Depends(perm)):
        row = await db().website_photos.find_one({"id": photo_id}, {"_id": 0, "alt": 1, "decorative": 1})
        if not row:
            raise HTTPException(status_code=404, detail="Photo not found.")
        update: Dict[str, Any] = {}
        if body.alt is not None:
            update["alt"] = content_mod._clean(body.alt).replace("\n", " ")
        if body.caption is not None:
            update["caption"] = content_mod._clean(body.caption).replace("\n", " ")
        if body.decorative is not None:
            update["decorative"] = body.decorative
        decorative = update.get("decorative", row.get("decorative"))
        if not decorative and len(update.get("alt", row.get("alt") or "")) < 5:
            raise HTTPException(status_code=422, detail="Describe the photo (alt text), or mark it decorative.")
        if update:
            await db().website_photos.update_one({"id": photo_id}, {"$set": update})
            await _bump(user)
        out = await db().website_photos.find_one({"id": photo_id}, {"_id": 0})
        return _photo_out(out)

    @api.delete("/admin/website/photos/{photo_id}")
    async def admin_website_delete_photo(photo_id: str, user: dict = Depends(perm)):
        used = (await _photo_usage()).get(photo_id)
        if used:
            raise HTTPException(status_code=400, detail="Still used on: " + ", ".join(sorted(set(used)))
                                + ". Choose another photo there first.")
        if not await deletion_log.delete_one(db(), "website_photos", {"id": photo_id}):
            raise HTTPException(status_code=404, detail="Photo not found.")
        await _bump(user)
        return {"ok": True}
