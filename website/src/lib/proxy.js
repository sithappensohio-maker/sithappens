// Stream an image from the app to the visitor with long-lived caching.
// Only images pass: anything else the app returns is refused.
import { backendUrl } from "./backend.js";

const IMAGE = /^image\/(webp|jpeg|png|gif|avif)$/;

export async function proxyImage(path, request, { fetchImpl = fetch } = {}) {
  const headers = { Accept: "image/*" };
  const inm = request.headers.get("if-none-match");
  if (inm) headers["If-None-Match"] = inm;
  if (process.env.WEBSITE_INTERNAL_TOKEN) headers["X-Website-Token"] = process.env.WEBSITE_INTERNAL_TOKEN;
  let res;
  try {
    res = await fetchImpl(`${backendUrl()}/api${path}`, { headers, signal: AbortSignal.timeout(10_000) });
  } catch {
    return new Response("Image unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  const cache = { "Cache-Control": "public, max-age=31536000, immutable" };
  if (res.status === 304) return new Response(null, { status: 304, headers: { ...cache, ETag: res.headers.get("etag") || "" } });
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!res.ok || !IMAGE.test(type)) {
    return new Response("Not found", { status: res.status === 404 || res.ok ? 404 : 502, headers: { "Cache-Control": "no-store" } });
  }
  const out = { ...cache, "Content-Type": type, "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline" };
  const etag = res.headers.get("etag");
  if (etag) out.ETag = etag;
  return new Response(res.body, { status: 200, headers: out });
}
