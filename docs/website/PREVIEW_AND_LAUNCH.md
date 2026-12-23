# Public website: private preview and launch runbook

Phase 7 puts the new website on a **private** address,
`preview.sithappensohiodogtraining.com`, that only people you list can open.
You then review it on real phones and finish the content. Phase 8, the launch,
is a separate decision with its own steps at the end of this document.

Nothing here changes `sithappens.app`, the Webador site, or email. Every step
can be undone; the undo is listed with it.

---

## 0. Before you start: what deploying this branch changes in the app

The website reads its pages from the app, so the app has to be updated first.
That brings these **additions** to sithappens.app (nothing existing is
removed):

* **Admin → Website** (Communication menu). It is visible to the owner and,
  by default, to **managers**, through the new `website` permission. To
  restrict it to the owner, untick "Public Website" for Manager in
  Settings → Roles.
* A new card in **Analytics → New Clients**: "Through the website".
* **Portal links** like `/portal?book=daycare` that open the booking wizard.
  Nothing links to them until the website is public.
* New read-only public endpoints under `/api/public/website/*`.
* New collections (all included in backups): `website_pages`,
  `website_page_versions`, `website_banners`, `website_config`,
  `website_photos`.

Prices, hours, bookings, payments and client data are untouched.

**How it gets to the server:** your usual way. The branch
`feature/public-website-backend` is merged into `main` (through a pull
request, so CI runs the new `website` and `website-e2e` checks too). Then the
server pulls and rebuilds as normal. `update.sh` is not needed.

---

## 1. Deploy the app (server, your usual routine)

```
cd ~/sit-happens
# Grab a fresh backup first: Settings → Backup & Restore → Download Backup
git pull
docker compose build --pull backend frontend
docker compose up -d
```

Mongo, `.env` and backups are untouched, as always. The website is **not**
built or started by these commands, because it lives in its own Compose
profile. The app now has Admin → Website.

*Undo:* `git log --oneline -5`, then `git checkout <the commit you were on>`,
and rebuild with the same two `docker compose` commands. (`git checkout main`
afterwards gets you back to the latest.)

## 2. Turn the website container on (server, once)

```
cd ~/sit-happens
scripts/website-enable.sh
```

It asks before doing anything, then:
1. Backs up `.env` and adds a random `WEBSITE_INTERNAL_TOKEN` (not printed).
2. Recreates the backend container so it reads the token. The app is
   unavailable for a few seconds, so do this at a quiet time.
3. Builds and starts the website on `127.0.0.1:8090` and runs
   `scripts/website-smoke.sh`.

The website is still **not on the internet**.

**From then on, every deploy gets one extra line** to update the website too:

```
git pull
docker compose build --pull backend frontend
docker compose up -d
docker compose --profile website up -d --build website
```

That last line only touches the website container. If it ever fails, the app
from the line before is already updated and running. Check the website any
time with `scripts/website-smoke.sh`.

*Check:* `scripts/website-enable.sh --status`
*Undo:* `scripts/website-enable.sh --off` (stops the container; the app is not touched)

## 3. Cloudflare Access: lock the preview address first

Do this **before** creating the address, so it is never public, not even for
a minute.

1. Check that `sithappensohiodogtraining.com` is a zone in your Cloudflare
   account (dash.cloudflare.com → Websites). If it isn't, stop here: the
   domain's DNS is somewhere else, and that needs a separate decision.
2. Cloudflare dashboard → **Zero Trust** → Access → **Applications** → Add
   an application → **Self-hosted**.
   * Name: `Website preview`
   * Domain: `preview.sithappensohiodogtraining.com`
   * Session duration: 24 hours
3. Add a policy: **Allow**, Include → **Emails** → your email address (plus
   anyone else who should review it). Login method: one-time PIN is fine.
4. Save.

*Undo:* delete the Access application. Do that only after step 5's undo, or
the preview becomes public.

## 4. Point the preview address at the website (server)

Edit the tunnel's config (`/etc/cloudflared/config.yml`). Add the preview
hostname **above** the catch-all line, next to the existing app hostname:

```yaml
ingress:
  - hostname: sithappens.app          # existing: unchanged
    service: http://localhost:8080
  - hostname: preview.sithappensohiodogtraining.com
    service: http://localhost:8090
  - service: http_status:404           # existing catch-all: stays last
```

Then:

```
sudo cloudflared tunnel ingress validate
sudo systemctl restart cloudflared
```

*Undo:* remove the two `preview` lines, then validate and restart again.

## 5. Create the preview DNS record (server)

```
cloudflared tunnel route dns sithappens preview.sithappensohiodogtraining.com
```

This adds **one** new record (`preview` → the tunnel). It does not touch
`www`, the bare domain, MX, SPF/DKIM (Resend) or anything Webador uses. In
Cloudflare → DNS, confirm that `preview` is the only new record.

*Undo:* delete the `preview` record in Cloudflare → DNS.

## 6. Review the preview

1. Open `https://preview.sithappensohiodogtraining.com`, sign in with the
   one-time PIN, and browse every page.
2. Search engines can't see it. Cloudflare Access blocks them, and the site
   also sends `noindex` until launch.
3. Do the **real-phone checklist** in `PUBLIC_WEBSITE.md` on one iPhone and
   one Android phone, on mobile data.
4. In **Admin → Website**:
   * **Pages:** check every page's wording, then publish. Until a page is
     published, visitors see the starter copy.
   * **Photos:** upload real photos of the facility and of dogs whose owners
     have agreed, with descriptions. Then pick them for the hero and gallery
     sections.
   * **Settings:** set "Note under the hours" (for example "Weekends by
     appointment").
5. Settle the open questions in `PUBLIC_WEBSITE.md`: the boarding pickup
   billing wording, where the old product pages should point, and the weekend
   wording.

Meet & greet and contact requests made on the preview are **real**: they go
into the app, they put a meet & greet on the calendar, and they email you.
Use your own details and cancel test meet & greets afterwards.

---

## Launch (phase 8; separate decision, not during the preview)

When you're happy with the preview:

1. **Tunnel:** add `www.sithappensohiodogtraining.com` and
   `sithappensohiodogtraining.com` → `http://localhost:8090` (step 4 again).
   The site redirects the bare domain to `www`.
2. **DNS:** in Cloudflare → DNS, note down the current Webador records for
   `www` and the bare domain (so you can restore them). Then replace them
   with the tunnel: `cloudflared tunnel route dns sithappens www.…` (and the
   same for the bare domain). Leave the **MX and TXT records exactly as they
   are**: email depends on them.
3. **Admin → Website → Settings:** tick "Let search engines list the
   website".
4. **Google Search Console:** verify the domain (paste the code into Website
   Settings), submit `https://www.sithappensohiodogtraining.com/sitemap.xml`,
   and request indexing of the home page.
5. **Google Business Profile:** the website link should already say
   `https://www.sithappensohiodogtraining.com`. Check it does.
6. Check that the old addresses redirect: open `/the-dogs-of-sit-happens` and
   one old `/product/…` link.
7. Keep the Webador subscription for a few weeks in case you need to roll
   back, then cancel it.

*Undo launch:* put the noted Webador DNS records back (Cloudflare → DNS) and
remove the two hostnames from the tunnel. The preview keeps working.

Still to decide before launch: whether sithappens.app's own logged-out pages
(`/daycare`, `/boarding`, …) should redirect to the new website, so Google
doesn't see two sites saying the same thing. That is a small app change,
planned for phase 8.
