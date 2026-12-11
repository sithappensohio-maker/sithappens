"""Crawler pages for the public website (not the shop — that is domains/shop/seo_routes).

nginx sends a crawler or link-preview bot asking for `/`, `/daycare`,
`/training` ... here instead of the JavaScript shell. A person still gets
the app. Same facts either way: they come from the same settings and the
same services list the website itself shows.
"""
from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException, Request
from fastapi.responses import HTMLResponse

from domains.public_site import seo_pages
from domains.public_site.routes import _public_site_info
from domains.shop import seo

CACHE = "public, max-age=900"


async def site_context(server_globals: dict) -> Tuple[dict, str, List[dict], dict]:
    """(site facts, base url, page table, settings) — one read for every caller."""
    get_settings = server_globals["get_settings"]
    settings = await get_settings() or {}
    site = _public_site_info(settings, server_globals["_default_settings"])
    base = seo.base_url(settings, os.environ.get("APP_PUBLIC_URL", "")) or "http://localhost:3000"
    try:
        services = await server_globals["public_list_services"]()
    except Exception:   # a pricing hiccup must never take the website's titles down
        services = []
    fv = {**server_globals["_default_feature_visibility"](), **(settings.get("feature_visibility") or {})}
    pages = seo_pages.site_pages(
        site=site, services=services, feature_visibility=fv,
        service_descriptions=settings.get("service_descriptions") or {},
        photography_page=settings.get("photography_page") or {},
        meet_greet_enabled=bool((settings.get("meet_greet") or {}).get("enabled", True)),
    )
    return site, base, pages, settings


async def upcoming_events(db) -> List[dict]:
    """Published events that have not ended — the same rule as /public/events."""
    now = datetime.now(timezone.utc)
    out = []
    async for ev in db.events.find({"published": True}, {"_id": 0}).sort("start_at", 1):
        end_raw = ev.get("end_at") or ev.get("start_at")
        try:
            end = datetime.fromisoformat(str(end_raw).replace("Z", "+00:00"))
            if end.tzinfo is None:
                end = end.replace(tzinfo=timezone.utc)
        except (TypeError, ValueError):
            end = None
        if end and end < now:
            continue
        if ev.get("slug"):
            out.append(ev)
    return out


async def site_sitemap_urls(server_globals: dict, base: str) -> List[Dict[str, Any]]:
    """The website's own pages plus upcoming events, for the one sitemap."""
    _site, _base, pages, _settings = await site_context(server_globals)
    urls = [{"loc": f"{base}{p['path']}", "changefreq": p.get("changefreq")} for p in pages]
    try:
        for ev in await upcoming_events(server_globals["db"]):
            urls.append({"loc": f"{base}/events/{ev['slug']}", "changefreq": "daily"})
    except Exception:
        pass
    return urls


def register_site_seo_routes(*, api, server_globals: dict) -> None:
    def _s(name):
        return server_globals[name]

    async def _limit(request: Request) -> None:
        await _s("_enforce_rate_limit")(request, "site_page_meta", _s("_client_ip")(request),
                                        limit=120, window_seconds=60)

    @api.get("/public/site/page-meta", response_class=HTMLResponse)
    async def public_site_page_meta(request: Request, path: str = "/"):
        """A real HTML page for one public website page (crawlers only, via nginx)."""
        await _limit(request)
        site, base, pages, settings = await site_context(server_globals)
        wanted = "/" + path.strip("/") if path.strip("/") else "/"
        page: Optional[dict] = next((p for p in pages if p["path"] == wanted), None)
        if page is None:
            raise HTTPException(status_code=404, detail="Not found.")
        return HTMLResponse(
            seo_pages.render_page(page, site=site, business_hours=settings.get("business_hours") or {}, base=base),
            headers={"Cache-Control": CACHE})

    @api.get("/public/site/event-meta/{slug}", response_class=HTMLResponse)
    async def public_site_event_meta(slug: str, request: Request):
        """One upcoming public event as real HTML, with schema.org Event data."""
        await _limit(request)
        site, base, _pages, settings = await site_context(server_globals)
        ev = next((e for e in await upcoming_events(_s("db")) if e.get("slug") == slug), None)
        if ev is None:
            raise HTTPException(status_code=404, detail="Not found.")
        page = seo_pages.event_page(ev, site=site, base=base)
        return HTMLResponse(
            seo_pages.render_page(page, site=site, business_hours=settings.get("business_hours") or {}, base=base),
            headers={"Cache-Control": CACHE})
