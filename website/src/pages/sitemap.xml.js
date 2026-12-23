import { getSite } from "../lib/backend.js";
import { sitemapXml } from "../lib/site.js";

export async function GET() {
  const site = await getSite();
  const base = site.canonical_base_url.replace(/\/+$/, "");
  const pages = site.site_noindex ? [] : [...site.pages, { url: `${base}/meet-greet` }];
  return new Response(sitemapXml(pages), { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
