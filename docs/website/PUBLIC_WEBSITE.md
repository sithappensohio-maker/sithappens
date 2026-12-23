# Public website (sithappensohiodogtraining.com)

The marketing website moves off Webador to a site we host ourselves. It stays
separate from the client portal at sithappens.app, but reads its business facts
from the app, so a price or an hour is never typed twice.

Status: **phases 1–3 done (inventory, backend, admin Website section).** Nothing is live. No domain,
DNS, tunnel or production setting has changed.

## Plan

| Phase | What | Status |
|---|---|---|
| 1 | Inventory of the current Webador site (below) | done |
| 2 | Backend `domains/website` (content, facts, banners, photos, SEO data) | done |
| 3 | Admin → Website section (`/admin/website`: Pages, Photos, Banners, Settings) | done |

| 4 | Website container (Astro, server-rendered), Compose service on `127.0.0.1:8090` | next |
| 5 | Booking links into the portal + "came from the website" attribution | |
| 6 | QA: Playwright, axe, Lighthouse in CI; phone testing | |
| 7 | Private preview hostname behind Cloudflare Access | |
| 8 | Launch (owner approval): tunnel route, DNS, redirects, Search Console, Google Business Profile | |

## Phase 1 — what the Webador site has today (fetched 2026-12-23)

* **Canonical host is `www.sithappensohiodogtraining.com`.** The bare domain
  301-redirects to it, and every page's canonical tag says `www`. The new site
  must keep `www` as canonical (`website_config.canonical_base_url`).
* `robots.txt` only names the sitemap. The sitemap lists 11 URLs.
* Every page has a canonical tag, a meta description and JSON-LD.
* **No prices, hours, or boarding/pickup/vaccination/cancellation policies
  appear anywhere on the current site.** All "BOOK NOW" buttons (8) go to
  `https://sithappens.app/`. The photography page links to the Pixieset gallery.
* Contact details shown: (330) 978-5575 and the business email.

| Old path | Title today | New home |
|---|---|---|
| `/` | Dog Training, Daycare & Boarding in Warren, OH | `/` (same) |
| `/training` | Dog Training Programs in Warren, OH | `/training` (same) |
| `/pet-photography` | Pet Photography in Warren, OH | `/pet-photography` (same) |
| `/about-us` | About Us | `/about-us` (same) |
| `/contact` | Contact | `/contact` (same) |
| `/the-dogs-of-sit-happens` | The Dogs Of Sit Happens (photo gallery) | 301 → `/about-us` (gallery section) |
| `/test` | test (meme uploads; publicly in the sitemap) | 301 → `/` |
| `/product/21527349/pet-id-tags-metal-dog-bone` and 3 other `/product/*` | ID tags, paracord leash (no prices) | 301 → `https://sithappens.app/shop` |
| `/account`, `/cart` | Webador shop pages | 301 → app login / shop |
| (new) | — | `/dog-daycare`, `/dog-boarding` |

These redirects are the defaults in `domains/website/content.DEFAULT_REDIRECTS`
and are editable in website settings. The website container (phase 4) applies them.

### Open questions for the owner

1. **Boarding pickup billing.** The redesign kit left this out on purpose
   because the existing public policy conflicts with it. The app bills pickups by
   `booking_rules.boarding_full_day_pickup_cutoff`. The seeded pages do not
   state the rule until the owner confirms what the website should say.
2. **Product pages.** The four Webador products have no prices, and the app shop
   may not carry them. Point them at the shop (default) or at a specific item.
3. **Weekend hours.** Business Hours in Settings drive the site. The default
   website setting shows a closed day as "By appointment". Confirm that wording,
   or set `hours_note`.

## Phase 2 — backend (`backend/domains/website`)

| File | Role |
|---|---|
| `facts.py` | Prices, half-day rate, household discount, hours, contact details. Read from Services and Settings, nothing stored. Placeholders such as `{{daycare_price}}`. |
| `content.py` | The 7 pages, the section types, link rules (https/tel/sms/mailto/relative + `book:*`/`action:*`), plain-text cleaning, the seeded copy and the old-URL redirects. |
| `render.py` | Stored content + facts → the payload the website prints, plus schema.org data (LocalBusiness, Service + Offer with live prices, FAQPage, BreadcrumbList). Admin preview uses the same function. |
| `routes.py` | Public read endpoints and the admin endpoints (permission `website`). |

**Data it keeps** (all included in backups; photos are stored as bytes like Theme Studio images):
`website_pages` (draft + published per page, revision for safe concurrent
editing), `website_page_versions` (every publish; restore copies an old version
into the draft), `website_banners` (dated announcements per page),
`website_photos` (WEBP sizes, alt text required), `website_config` (canonical
and booking base URLs, hours note, search-engine verification, site-wide
noindex, redirects, `content_version`).

**Data it reads, never copies:** services (`base_price`), `booking_rules`
(half-day %, half-day hours), `multi_dog_discount_by_service`,
`business_hours`, `public_site` (name, phone, email, address), `meet_greet.enabled`.

**Safety defaults:**
* `site_noindex` is **on** until launch, so a preview can't be indexed.
* Public endpoints are read-only and rate-limited per IP. The website container's
  own server-side reads skip the limit with `X-Website-Token` (env
  `WEBSITE_INTERNAL_TOKEN`). If that env var is unset, nothing is exempt.
* Text is stored plain and escaped by the website.
* Links are restricted to safe schemes.
* Photos go through the shop's image pipeline (type and size checks;
  re-encoding drops camera GPS/EXIF).
* Admin writes go to the audit log (existing middleware). A save made from a
  stale copy is refused (409).

### Endpoints

Public: `GET /api/public/website/site`, `GET /api/public/website/pages/{key}`,
`GET /api/public/website/photos/{id}/{thumb|card|pdp|zoom}`.

Admin (`website` permission): `overview`, `pages/{key}` (GET; `draft` PUT;
`publish`, `discard-draft`, `preview` POST; `versions` GET;
`versions/{n}/restore` POST), `config` GET/PUT, `banners` CRUD, `photos` CRUD.
All are under `/api/admin/website/`.

Prices, hours and contact details are edited where they already are (Services,
Settings). The admin Website screen links there instead of duplicating them.

Training programs and photography session types come from the existing
`/api/public/training-programs` and `/api/public/photography`. Forms post to
the existing `/api/public/meet-greet-request` and `/api/public/contact-inquiry`.
The website forwards these and passes along the visitor's IP, so the existing
rate limits and honeypots apply.

Tests: `backend/test_website_content.py` (no database),
`backend/test_website_routes.py` (API).

## Phase 3 — admin Website section (`/admin/website`, permission `website`)

* **Pages:** the 7 pages, each showing "Starter copy", "Unpublished changes" or
  "Live". The editor covers the top of the page, the sections (add, reorder,
  hide, remove), search title and description with Google length counters, and
  the sharing photo. There is a placeholder list showing today's values, and a
  live preview rendered by the server, so `{{daycare_price}}` shows as "$30".
  Buttons: Save draft, Publish (with confirmation), Discard draft, and Published
  versions (load an old one into the draft).
* **Photos:** upload (resized in the browser, re-encoded on the server). A
  description is required unless the photo is marked decorative. Each photo
  shows where it is used. A photo still in use can't be deleted.
* **Banners:** message, dates, pages, style and an optional link, with a
  "Showing now" indicator.
* **Settings:** the launch switch (search engines off by default), website and
  booking addresses, closed-day wording and hours note, a pin for which service
  row supplies the daycare and boarding price, Search Console/Bing codes, the
  default sharing photo, and old-address redirects.
* **"What the website shows":** daycare, boarding, discount, hours and contact,
  read-only. Each links to the Settings section where it is really changed
  (only for accounts with the `settings` permission).

Tests: `frontend/src/screens/websiteManager.test.js`.

