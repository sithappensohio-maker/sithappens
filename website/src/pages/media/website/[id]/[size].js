// Website photos, proxied from the app (which stores them as WEBP sizes).
import { proxyImage } from "../../../../lib/proxy.js";

const SIZES = new Set(["thumb", "card", "pdp", "zoom"]);
const ID = /^[A-Za-z0-9-]{8,64}$/;

export async function GET({ params, request }) {
  if (!ID.test(params.id || "") || !SIZES.has(params.size)) return new Response("Not found", { status: 404 });
  return proxyImage(`/public/website/photos/${params.id}/${params.size}`, request);
}
