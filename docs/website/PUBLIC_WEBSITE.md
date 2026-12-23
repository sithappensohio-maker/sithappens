# Public website (sithappensohiodogtraining.com)

The marketing website moves off Webador to a site we host ourselves. It stays
separate from the client portal at sithappens.app, but reads its business facts
from the app, so a price or an hour is never typed twice.

Status: **phases 1–6 done, phase 7 (private preview) ready to run on the server: see [PREVIEW_AND_LAUNCH.md](PREVIEW_AND_LAUNCH.md).** Nothing is live. No domain,
DNS, tunnel or production setting has changed.

## Plan

| Phase | What | Status |
|---|---|---|
| 1 | Inventory of the current Webador site (below) | done |
| 2 | Backend `domains/website` (content, facts, banners, photos, SEO data) | done |
| 3 | Admin → Website section (`/admin/website`: Pages, Photos, Banners, Settings) | done |

| 4 | Website container (Astro, server-rendered), Compose service on `127.0.0.1:8090` | done |
| 5 | Booking links into the portal + "came from the website" attribution | done |
| 6 | QA: Playwright, axe, Lighthouse in CI; phone testing | done (real-phone pass happens on the preview, phase 7) |
| 7 | Private preview at `website-preview.sithappens.app` behind Cloudflare Access | scripts + runbook ready; server and dashboard steps are the owner's |
| 8 | Launch (owner approval): tunnel route, DNS, redirects, Search Console, Google Business Profile | |

## Phase 1 — what the Webador site has today (fetched 2026-12-23)

* **Canonical host is `www.sithappensohiodogtraining.com`.** The bare domain
  301-redirects to it, and every page's canonical tag says `www`. The new site
  must keep `www` as canonical (`website_config.canonical_base_url`).
* **The domain's DNS is not on Cloudflare** (checked 2026-12-23). The
  nameservers are Openprovider (through Webador), MX is `mail.webador.com`,
  SPF covers Webador and MailerLite, and there are a MailerLite verification
  and two Google site-verification TXT records. Moving the DNS to Cloudflare
  is part of the launch (see PREVIEW_AND_LAUNCH.md), so the preview runs at
  `website-preview.sithappens.app`.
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

## Phase 4 — the website (`website/`, Astro 7, Node 22)

Server-rendered on every request from `/api/public/website/*` (cached 30 s in
memory, cleared when the admin publishes). If the app is briefly unreachable,
the last good copy of each page keeps being served for up to 24 hours.

| Path | What |
|---|---|
| `/`, `/dog-daycare`, `/dog-boarding`, `/training`, `/pet-photography`, `/about-us`, `/contact` | Pages, from the admin's published content |
| `/meet-greet` | Free meet & greet request: the target of every "meet & greet" button on a page without its own form |
| `/media/website/{id}/{size}`, `/media/photography/cover/{id}` | Photos, proxied from the app (images only, cached a year) |
| `/forms/meet-greet-slots?date=` | Open times for the form's script (never cached) |
| `/sitemap.xml`, `/robots.txt` | Built from the page list. Both block everything while `site_noindex` is on |
| `/healthz` | Container health check |

**Forms** post back to their page (they work without JavaScript) and are
forwarded to the app's existing `/api/public/meet-greet-request` and
`/api/public/contact-inquiry`, with the visitor's `CF-Connecting-IP`. That
means the app's rate limits apply per visitor. Each form also has a hidden
honeypot field (trap field) that catches bots. The meet & greet picks a date
with a GET that carries only the date, never personal details. JavaScript then
loads the times in place.

**Security:**
* Content-Security-Policy `<meta>` with hashes. Only `'self'` is allowed for
  scripts, styles, fonts, images and form actions. There are no third-party
  scripts, fonts or frames.
* Response headers: HSTS (behind HTTPS), `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy` and COOP.
* Astro's origin check refuses cross-site form posts.
* Redirect targets are limited to this site or `https://`.
* The bare domain 301-redirects to `www`.
* While unlaunched, every response carries `X-Robots-Tag: noindex`.
* The container runs as non-root with a read-only filesystem, all capabilities
  dropped and `no-new-privileges`, and is bound to `127.0.0.1:8090`.

**Accessibility:** a skip link, one h1 per page, labelled form fields with error
text linked to the field (`aria-describedby`), focus moves to the form result,
a mobile menu that works without JavaScript, colour contrast is checked by a
test, and reduced-motion is respected.

### Run it locally

```
cd website
npm ci
npm test                      # unit tests (no network)
npm run build
BACKEND_URL=http://127.0.0.1:8001 node dist/server/entry.mjs    # → http://127.0.0.1:8090
npm run test:e2e              # starts a seeded test app + the built site itself; see phase 6
```

### Settings

| Variable | Where | Meaning |
|---|---|---|
| `BACKEND_URL` | website | The app's API (`http://backend:8001` in Compose) |
| `WEBSITE_INTERNAL_TOKEN` | website **and** backend (`.env`) | Same long random value on both. The website's own page reads then skip the per-IP limit. Leave empty and nothing is exempt |
| (no switch) | | The website is in the `website` Compose profile, so the usual deploy (`git pull`, `docker compose build --pull backend frontend`, `docker compose up -d`) never touches it. Turn it on once with `scripts/website-enable.sh`; after each deploy, `docker compose --profile website up -d --build website` updates it |

### Switching it on

Step by step, with how to undo each step: **[PREVIEW_AND_LAUNCH.md](PREVIEW_AND_LAUNCH.md)**.
In short:
1. Your usual git pull + rebuild, then `scripts/website-enable.sh`.
2. Turn on Cloudflare Zero Trust (free) and lock `website-preview.sithappens.app`
   with Access.
3. Add that hostname to the tunnel, then its DNS record (in the `sithappens.app`
   zone), and review.
4. The launch is a separate decision. It moves `sithappensohiodogtraining.com`'s
   DNS from Webador/Openprovider to Cloudflare, keeping its Webador mail and
   MailerLite records, then points `www` and the bare domain at the tunnel.

### Known

* `npm audit` reports advisories in `svgo` → `css-select`/`css-what`/`domutils`,
  pulled in by Astro for SVG optimisation at build time. The site does not
  optimise SVGs or parse visitor-supplied markup, so they are not reachable at
  runtime. Re-check when Astro updates.
* The Docker image was not built on the development PC (no Docker there). CI
  builds the site (`website` job), and the image's first build happens on the
  server.

## Phase 5 — booking links and "came from the website"

**Booking links.** "Book daycare" and "Book boarding" go to
`https://sithappens.app/portal?book=daycare` (or `boarding`). The portal
(`screens/Portal.jsx`, `lib/landing.js`) then opens the booking wizard with
that service already chosen, through the same gate as Book Now:
* no dog yet → "Add your dog";
* setup incomplete → the checklist;
* otherwise → the wizard.

A signed-out visitor is sent to sign in or register first, then lands back in
the wizard. Only `daycare`, `boarding`, `training` and `grooming` are
accepted. The photography link (`?view=photography&book=<id>`) is unchanged.

**Tagging.** Every link from the website into the app carries
`from=website&page=/the-page` plus any `utm_source`/`utm_medium`/`utm_campaign`
the visitor arrived with. Nothing about the person is added.
* The app keeps that for the browser tab only (sessionStorage, no cookie).
* Sign-up then sends it as `landing`.
* The website's own meet & greet and contact forms send the same `landing`.

**What the app records** (`domains/growth/attribution.py`):
* `lead_source.landing = {site, page, utm_*}` on the new client, first touch
  only.
* `inquiries.landing` on the inquiry.
* The server re-checks every value. Only `site: "website"`, a short lowercase
  path and `utm_*` made of letters and digits are kept.
* Lead source **"Our website"** is used only when the person didn't say how
  they found us. Their answer, or a referral/partner code, still wins, and the
  website arrival is kept beside it.
* A form can't claim "website" as its answer, and it is never offered as a
  choice.

**Report.** Analytics → New Clients has a **"Through the website"** card: new
clients, how many booked and came in, and inquiries, broken down by the page
they arrived on.

Tests: `backend/test_website_attribution.py`, `frontend/src/lib/landing.test.js`,
`frontend/src/screens/analytics/newClientsWebsite.test.js`, plus the link
tests in `website/tests/site.test.js`.

## Phase 6 — automated quality checks

`cd website && npm run build && npm run test:e2e` runs the whole set.
Playwright starts everything itself:
1. Seeds a throwaway database (`backend/e2e_website_seed.py` →
   `sit_happens_test_e2e_website`; the name must contain "test" and the
   database is wiped first).
2. Starts the app's backend on :8031 with email switched off.
3. Starts the built website on :8091.

It runs the same way in CI (`website-e2e` job), which keeps the Lighthouse
reports and any failure traces as a download.

| File | What it checks |
|---|---|
| `e2e/pages.spec.js` | Every page at 4 sizes (320 px phone, 412 px phone, 1280 and 1440 px desktop): one h1 and no skipped heading levels, a title and description, **axe WCAG 2.2 AA with zero violations**, no console or CSP errors, no sideways scrolling |
| `e2e/flows.spec.js` | Meet & greet booked for real, with and without JavaScript; a missing field is flagged field by field; contact form without JavaScript; the app's "bad email" message shown with input kept; honeypot; live prices, hours and banner; tagged booking links; old-address redirects; a real 404; security headers; strict CSP with no `unsafe-inline`; cross-site form post refused (403); noindex/robots/sitemap before launch; LocalBusiness and Service+Offer structured data; hero photo served as cached WEBP with alt text and srcset |
| `e2e/lighthouse.spec.js` | Lighthouse (mobile, throttled) on home, daycare, boarding, meet & greet and contact. Must reach performance ≥ 85, accessibility ≥ 95 and best practices ≥ 95, and every SEO audit except "blocked from indexing" (on purpose until launch) must pass. Reports go to `test-results/lighthouse/` |

First local run (2026-12-23): **52/52 checks pass**. Lighthouse scored
performance 100, accessibility 100, best practices 100 on all five pages. SEO
is 66–69 only because indexing is off before launch; every other SEO audit
passes. The checks found one heading-order issue on the home page, which is
fixed.

### Real-phone checklist (on the preview hostname, before launch)

Emulators can't replace a real phone. On one iPhone (Safari) and one Android
phone (Chrome), on mobile data, not Wi-Fi:

1. Open the home page. It loads quickly, the text is readable without
   zooming, and nothing scrolls sideways.
2. Tap **Menu**: every page opens and the menu closes.
3. On **Dog Daycare**, the prices are right ($30 full day, $15 half day,
   50% off additional dogs).
4. Tap **Call us** in the bottom bar: the phone app opens with
   330-978-5575.
5. **Request a free meet & greet**: the date picker opens, times appear, and
   the request goes through. Check it shows on the app's calendar, then cancel
   it there.
6. **Contact** form: send one test message and check it appears in Admin →
   Inquiries.
7. **Book daycare**: it opens sithappens.app, sign-in works, and you land in
   the booking wizard with Daycare chosen.
8. Turn the phone sideways on one page. Nothing overlaps.
9. iPhone only: turn on Settings → Accessibility → Display & Text Size → Larger
   Text. Pages still read well.

