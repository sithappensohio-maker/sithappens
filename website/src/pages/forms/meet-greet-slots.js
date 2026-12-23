// Open meet & greet times for one day (used by the form's script). Never cached:
// a time can be taken a minute later.
import { getLive } from "../../lib/backend.js";

export async function GET({ url, request }) {
  const date = url.searchParams.get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Response.json({ slots: [] }, { status: 400 });
  try {
    const r = await getLive(`/public/meet-greet-slots?date_str=${date}`, request);
    const slots = (r.data?.slots || []).map((t) => ({ time: String(t.time), available: !!t.available }));
    return Response.json({ slots, closed: !!r.data?.closed }, { status: r.ok ? 200 : r.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ slots: [] }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}
