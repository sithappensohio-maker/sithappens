// A photography session type's cover picture, proxied from the app.
import { proxyImage } from "../../../../lib/proxy.js";

const ID = /^[A-Za-z0-9-]{8,64}$/;

export async function GET({ params, request, url }) {
  if (!ID.test(params.id || "")) return new Response("Not found", { status: 404 });
  const v = (url.searchParams.get("v") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16);
  return proxyImage(`/public/photography/covers/${params.id}${v ? `?v=${v}` : ""}`, request);
}
