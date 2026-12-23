// Talking to the app's API from the website's server.
//
// Every page is rendered from /api/public/website/*. Reads are cached in
// memory for a short time and, if the app is briefly unreachable, the last
// good copy keeps being served (marked stale) so a backend restart never
// blanks the public website. Writes (the two forms) are forwarded with the
// visitor's IP so the app's own rate limits and spam checks still apply.

const DEFAULT_TTL_MS = 30_000;
const STALE_LIMIT_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 6_000;

export function backendUrl(env = process.env) {
  return (env.BACKEND_URL || "http://127.0.0.1:8001").replace(/\/+$/, "");
}

export class BackendError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

/** A tiny TTL cache with "serve stale on failure". Exported for tests. */
export function createCache({ ttlMs = DEFAULT_TTL_MS, staleLimitMs = STALE_LIMIT_MS, now = () => Date.now() } = {}) {
  const store = new Map();
  const inflight = new Map();
  return {
    async get(key, load) {
      const hit = store.get(key);
      const t = now();
      if (hit && t - hit.at < ttlMs) return hit.value;
      if (inflight.has(key)) return inflight.get(key);
      const p = (async () => {
        try {
          const value = await load();
          store.set(key, { value, at: now() });
          return value;
        } catch (err) {
          // 404 is an answer, not an outage: never paper over it with an old copy.
          if (hit && !(err instanceof BackendError && err.status === 404) && t - hit.at < staleLimitMs) return hit.value;
          throw err;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
      return p;
    },
    clear() { store.clear(); },
    size() { return store.size; },
  };
}

const cache = createCache();
let lastVersion = null;

function headers(extra = {}) {
  const h = { Accept: "application/json", ...extra };
  if (process.env.WEBSITE_INTERNAL_TOKEN) h["X-Website-Token"] = process.env.WEBSITE_INTERNAL_TOKEN;
  return h;
}

async function getJson(path, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${backendUrl()}/api${path}`, { headers: headers(), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).detail; } catch { /* not JSON */ }
    throw new BackendError(`GET ${path} → ${res.status}`, res.status, detail);
  }
  return res.json();
}

/** Site-wide data. When the admin publishes anything, content_version moves
 *  and every cached page is dropped so the change shows on the next view. */
export async function getSite() {
  const site = await cache.get("site", () => getJson("/public/website/site"));
  if (lastVersion !== null && site.content_version !== lastVersion) {
    cache.clear();
    lastVersion = site.content_version;
    return cache.get("site", () => getJson("/public/website/site"));
  }
  lastVersion = site.content_version;
  return site;
}

export const getPage = (key) => cache.get(`page:${key}`, () => getJson(`/public/website/pages/${encodeURIComponent(key)}`));
export const getTrainingPrograms = () => cache.get("programs", () => getJson("/public/training-programs"));
export const getPhotography = () => cache.get("photography", () => getJson("/public/photography"));
export const getInquiryOptions = () => cache.get("inquiry-options", () => getJson("/public/contact-inquiry-options"));

/** The visitor's IP as Cloudflare saw it. Only the tunnel reaches this
 *  server, so CF-Connecting-IP is set by Cloudflare, not the visitor. */
export function visitorIp(request) {
  return (request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
}

/** Forward a form to one of the app's existing public endpoints. */
export async function postForm(path, body, request, { fetchImpl = fetch } = {}) {
  const ip = visitorIp(request);
  const res = await fetchImpl(`${backendUrl()}/api${path}`, {
    method: "POST",
    // No website token here: these endpoints must rate-limit per visitor.
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, data };
}

/** Forward a GET for live data that must not be cached (open meet & greet times). */
export async function getLive(path, request, { fetchImpl = fetch } = {}) {
  const ip = visitorIp(request);
  const res = await fetchImpl(`${backendUrl()}/api${path}`, {
    headers: { Accept: "application/json", ...(ip ? { "CF-Connecting-IP": ip } : {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { ok: res.ok, status: res.status, data };
}

export { getJson as _getJsonForTests };
