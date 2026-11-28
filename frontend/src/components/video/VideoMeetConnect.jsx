import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import { leaveTo } from "../../lib/leavePage";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";

const labelClass = "text-[13px] font-black text-shTextMuted uppercase tracking-widest";

/**
 * Setup → "A Meet link for each session".
 *
 * With Google connected, every session gets a Meet link of its own the
 * moment it is confirmed, instead of every client sharing the one saved
 * link (backend/domains/video_sessions/meet.py). `meet` is the server's
 * status: it never includes the key itself.
 *
 *   not set up on the server → the steps to do that, once
 *   set up, not connected    → Connect Google
 *   connected                → which account, and Disconnect
 *   stopped working          → why, and Connect again
 *
 * Connecting leaves this page for Google's own "allow this app" screen and
 * comes back to Video Sessions, which says how it went.
 */
export default function VideoMeetConnect({ meet, onChanged }) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const going = useRef(false);
  if (!meet) return null;
  const orange = accentRgb("orange");

  const connect = async () => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    try {
      const { data } = await api.post("/admin/video-sessions/meet/connect");
      leaveTo(data.url);   // Google's screen; it sends them back to Video Sessions
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't start connecting Google. Please try again.");
      going.current = false;
      setBusy(false);
    }
  };

  const disconnect = async () => {
    const ok = await confirm({
      title: "Disconnect Google?",
      body: "New sessions will go back to using your saved call link.\nSessions that already have their own Meet link keep it.",
      confirmText: "Disconnect",
      cancelText: "Keep it",
      tone: "warning",
    });
    if (!ok || going.current) return;
    going.current = true;
    setBusy(true);
    try {
      const { data } = await api.post("/admin/video-sessions/meet/disconnect");
      toast.success("Google disconnected");
      onChanged?.(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't disconnect Google. Please try again.");
    } finally {
      going.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="rounded-md border border-shBorder p-3" data-testid="video-meet">
      <p className={labelClass}>A Meet link for each session</p>
      <p className="text-[13px] text-shTextMuted mt-1">
        Connect your Google account and every session gets a Google Meet link of its own when it is confirmed, so one
        client can never walk into another client's call.
      </p>

      {meet.connected && (
        <div className="mt-3" data-testid="video-meet-connected">
          <p className="text-[15px] text-shText">
            <i className="fas fa-circle-check text-shPrimary mr-2" />
            Connected{meet.account ? ` as ${meet.account}` : ""}. New sessions get their own link.
          </p>
          {meet.last_error && (
            <p className="text-[13px] mt-1" style={{ color: `rgb(${orange})` }} data-testid="video-meet-error">{meet.last_error}</p>
          )}
          <PremiumButton variant="ghost" type="button" disabled={busy} onClick={disconnect} className="mt-2" data-testid="video-meet-disconnect">
            Disconnect
          </PremiumButton>
        </div>
      )}

      {!meet.connected && meet.configured && (
        <div className="mt-3" data-testid="video-meet-ready">
          {meet.needs_reconnect && (
            <p className="text-[14px] mb-2" style={{ color: `rgb(${orange})` }} data-testid="video-meet-error">
              <i className="fas fa-triangle-exclamation mr-2" />
              {meet.last_error || "Google stopped accepting this app's access."} Until you connect again, new sessions use your
              saved call link.
            </p>
          )}
          <PremiumButton type="button" disabled={busy} onClick={connect} data-testid="video-meet-connect">
            <i className="fab fa-google" />{busy ? "Opening Google…" : meet.needs_reconnect ? "Connect Google again" : "Connect Google"}
          </PremiumButton>
          <p className="text-[13px] text-shTextMuted mt-2">
            Google will ask you to sign in and allow this app to create Meet links. Because it is your own app, Google shows
            a "Google hasn't verified this app" page first: choose Advanced, then continue.
          </p>
        </div>
      )}

      {!meet.configured && (
        <details className="mt-3" data-testid="video-meet-not-configured">
          <summary className="text-[14px] font-bold text-shText cursor-pointer">Not set up on the server yet: how to set it up (once)</summary>
          <ol className="list-decimal pl-5 mt-2 space-y-1.5 text-[14px] text-shText">
            <li>Go to console.cloud.google.com, signed in to the Google account you run your calls from, and create a project (any name).</li>
            <li>In "APIs &amp; Services" → Library, find <strong>Google Meet REST API</strong> and press Enable.</li>
            <li>
              Open the OAuth consent screen (Google Auth Platform): choose <strong>External</strong>, fill in an app name and your
              email, then under Audience press <strong>Publish app</strong> so it says "In production". If it stays in "Testing",
              Google disconnects it every 7 days.
            </li>
            <li>
              Under Clients, create an OAuth client of type <strong>Web application</strong> and add this as an Authorized redirect URI:
              <code className="block mt-1 p-2 rounded bg-black/30 text-[13px] break-all select-all" data-testid="video-meet-redirect">{meet.redirect_uri}</code>
            </li>
            <li>
              Google shows a Client ID and a Client secret. On the server, add them to the app's <code>.env</code> file as{" "}
              <code>GOOGLE_MEET_CLIENT_ID</code> and <code>GOOGLE_MEET_CLIENT_SECRET</code>, then restart the app.
            </li>
            <li>Come back here and press Connect Google.</li>
          </ol>
        </details>
      )}
    </div>
  );
}
