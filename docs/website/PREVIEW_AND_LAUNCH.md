# Public website: private preview and launch runbook

Phase 7 puts the new website on a **private** address,
`website-preview.sithappens.app`, that only people you list can open. You then
review it on real phones and finish the content. Phase 8, the launch on
www.sithappensohiodogtraining.com, is a separate decision with its own steps
at the end of this document.

**Why the preview uses a sithappens.app address.** Checked on 2026-12-23 in
your Cloudflare account: `sithappens.app` is a Cloudflare zone and the
`sithappens` tunnel serves it. `sithappensohiodogtraining.com` is **not** on
Cloudflare: its DNS is at Openprovider through Webador. Its website records
point at Webador, its email (MX) goes to `mail.webador.com`, and its SPF
covers Webador and MailerLite. A Cloudflare tunnel can only serve a domain
whose DNS is on Cloudflare, so the preview uses the zone you already have, and
moving the real domain is part of the launch.

Nothing here changes the app's own address, the Webador site, or any email
records. Every step can be undone; the undo is listed with it.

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

**How it gets to the server:** your usual way. The website was merged into
`main` in PR #25. The small follow-up that allows the
`website-preview.sithappens.app` address is merged the same way. Then the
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

## 3. Turn on Cloudflare Zero Trust (dashboard, once)

Cloudflare Access, the lock in front of the preview, is part of **Zero
Trust**. It isn't turned on for your account yet.

1. dash.cloudflare.com → **Zero Trust**.
2. Choose a team name, for example `sithappens`. It becomes
   `sithappens.cloudflareaccess.com`, the sign-in page reviewers see.
3. Choose the **Free** plan (up to 50 users). Cloudflare may ask for a card
   even for the free plan; it is not charged on Free.

*Undo:* nothing to undo; an unused free plan costs nothing.

## 4. Lock the preview address (dashboard)

Do this **before** the address exists, so it is never public, not even for a
minute.

1. Zero Trust → Access → **Applications** → Add an application →
   **Self-hosted**.
   * Name: `Website preview`
   * Domain: `website-preview.sithappens.app`
   * Session duration: 24 hours
2. Add a policy: **Allow**, Include → **Emails** → your email address (plus
   anyone else who should review it). Login method: one-time PIN is fine.
3. Save.

Only that one address is locked. The app at `sithappens.app` is not affected.

*Undo:* delete the Access application. Do that only after step 6's undo, or
the preview becomes public.

## 5. Point the preview address at the website (server)

The `sithappens` tunnel is configured by the file on the server
(`/etc/cloudflared/config.yml`). Add the preview hostname **above** the
catch-all line. Leave every existing line exactly as it is: today that file
serves `sithappens.app` and `echoes.sithappens.app`.

```yaml
ingress:
  # …your existing hostnames, unchanged…
  - hostname: website-preview.sithappens.app
    service: http://localhost:8090
  - service: http_status:404           # existing catch-all: stays last
```

Then:

```
sudo cloudflared tunnel ingress validate
sudo systemctl restart cloudflared
```

The restart drops connections to the app for a second or two, so do it at a
quiet time.

*Undo:* remove the two `website-preview` lines, then validate and restart again.

## 6. Create the preview DNS record (server)

```
cloudflared tunnel route dns sithappens website-preview.sithappens.app
```

This adds **one** record to the `sithappens.app` zone (`website-preview` → the
tunnel, proxied). It does not touch the `sithappens.app` record itself,
`echoes`, or any mail records (Resend/SES). In Cloudflare → sithappens.app →
DNS, confirm that `website-preview` is the only new record.

*Undo:* delete the `website-preview` record in Cloudflare → DNS.

## 7. Review the preview

1. Open `https://website-preview.sithappens.app`, sign in with the one-time
   PIN, and browse every page.
2. Search engines can't see it. Cloudflare Access blocks them, the site sends
   `noindex` until launch, and every page names
   `www.sithappensohiodogtraining.com` as its real address.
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

The real domain has to move its DNS to Cloudflare first. That touches its
**email**, so answer these before starting:

* **Webador mail.** Does anyone use an `@sithappensohiodogtraining.com`
  mailbox at Webador (MX `mail.webador.com`)? If yes, it keeps working only
  while Webador hosts it. Cancelling Webador later would stop it, so it would
  need a new home first (for example Google Workspace, or Cloudflare Email
  Routing forwarding to the Gmail inbox).
* **MailerLite.** The domain is verified for MailerLite sending (TXT and SPF).
  Those records must be copied exactly so newsletters keep being delivered.
* **Who controls the nameservers?** They are at Openprovider through Webador.
  Check in Webador's domain settings that you can change nameservers. Some
  builder plans require transferring the domain out first.

Then:

1. **Add the domain to Cloudflare** (Free plan): dash.cloudflare.com → Add a
   domain → `sithappensohiodogtraining.com`. Cloudflare copies the existing
   records. **Compare them line by line** with the current ones before going
   further:
   * the bare domain and `www` (Webador, for now);
   * MX `mail.webador.com`;
   * SPF `v=spf1 include:_spf.mlsend.com include:_spf.webador.com ~all`;
   * the MailerLite verification TXT;
   * both `google-site-verification` TXTs.

   Add any that are missing. Set the web records to **DNS only** (grey cloud)
   for now, so nothing about the live site changes.
2. **Change the nameservers** at Webador/Openprovider to the two Cloudflare
   gives you. Wait until Cloudflare says the zone is **Active** (minutes to a
   day). The site and email keep working throughout, because the records are
   identical.
3. **Tunnel:** add `www.sithappensohiodogtraining.com` and
   `sithappensohiodogtraining.com` → `http://localhost:8090` (like step 5).
   The site redirects the bare domain to `www`.
4. **Switch the web records:** note down the current `www` and bare-domain
   records (so you can restore them). Then replace them with the tunnel:
   `cloudflared tunnel route dns sithappens www.sithappensohiodogtraining.com`,
   and the same for the bare domain. Leave the **MX and TXT records exactly as
   they are**.
5. **Admin → Website → Settings:** tick "Let search engines list the
   website".
6. **Google Search Console:** the domain is already verified (its TXT records
   are kept). Submit `https://www.sithappensohiodogtraining.com/sitemap.xml`
   and request indexing of the home page.
7. **Google Business Profile:** check the website link says
   `https://www.sithappensohiodogtraining.com`.
8. Check that the old addresses redirect: open `/the-dogs-of-sit-happens` and
   one old `/product/…` link.
9. Keep Webador for a few weeks in case you need to roll back. Cancel it only
   once email (if any) has moved.

*Undo launch:* put the noted Webador records for `www` and the bare domain
back in Cloudflare → DNS, and remove the two hostnames from the tunnel. Email
is unaffected throughout. The preview keeps working.

Still to decide before launch: whether sithappens.app's own logged-out pages
(`/daycare`, `/boarding`, …) should redirect to the new website, so Google
doesn't see two sites saying the same thing. That is a small app change,
planned for phase 8.
