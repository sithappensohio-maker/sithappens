import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { codeFromSearch, rememberRef } from "../lib/referral";

/**
 * The welcome strip on a referral or partner link (/?ref=CODE).
 *
 * A partner link says who sent them and the offer the OWNER wrote for that
 * partner. A client's link says only that a friend sent them — it never
 * names the client. An unknown code (an old flyer, a typo, a QR tracking
 * tag) shows nothing at all, and the page is just the page.
 */
export default function ReferralWelcome({ onMeetGreet }) {
  const [info, setInfo] = useState(null);
  useEffect(() => {
    const code = typeof window !== "undefined" ? codeFromSearch(window.location.search) : "";
    if (!code) return undefined;
    let alive = true;
    api.get(`/public/referral/${encodeURIComponent(code)}`)
      .then((r) => { if (!alive) return; rememberRef(code); setInfo(r.data || null); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  if (!info) return null;
  const partner = info.kind === "partner";
  return (
    <div className="bg-shGreen/15 border-b border-shGreen/40" data-testid="site-referral-welcome">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
        <p className="flex-1 text-[14px] text-white">
          <i className="fas fa-gift text-shGreen mr-2" />
          {partner ? <>Welcome, friends of <strong>{info.name}</strong>!</> : <>A friend sent you our way. Welcome!</>}
          {partner && info.offer && <span className="block sm:inline sm:ml-2 font-black text-shGreen" data-testid="site-referral-offer">{info.offer}</span>}
        </p>
        <div className="flex gap-2 shrink-0">
          {onMeetGreet && (
            <button type="button" onClick={onMeetGreet} data-testid="site-referral-meet-greet"
                    className="min-h-[40px] px-3 rounded bg-shGreen text-bgBase text-[12px] font-black uppercase tracking-widest">
              Free Meet &amp; Greet
            </button>
          )}
          <Link to={`/login?ref=${encodeURIComponent(info.code)}`} data-testid="site-referral-signup"
                className="min-h-[40px] inline-flex items-center px-3 rounded border border-shGreen/60 text-shGreen text-[12px] font-black uppercase tracking-widest">
            Create my account
          </Link>
        </div>
      </div>
    </div>
  );
}
