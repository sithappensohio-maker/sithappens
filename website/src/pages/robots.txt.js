import { getSite } from "../lib/backend.js";
import { robotsTxt } from "../lib/site.js";

export async function GET() {
  let site = null;
  try { site = await getSite(); } catch { /* unknown → say nothing indexable */ }
  const body = robotsTxt({ noindex: !site || site.site_noindex, base: site?.canonical_base_url || "" });
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
