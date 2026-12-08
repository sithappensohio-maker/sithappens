import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import { leaveTo } from "../../lib/leavePage";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";

const LABEL = "block text-[13px] font-black uppercase tracking-widest text-shTextMuted";
const FIELD = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] min-h-[44px] focus:border-shPrimary outline-none";
const said = (e, fallback) => formatErr(e.response?.data?.detail) || fallback;

/**
 * Photography Studio → Settings → "ShootProof connection".
 *
 * Connecting lets this app talk to the studio's ShootProof account
 * (backend/domains/photography/shootproof.py). The server's status never
 * includes a key.
 *
 *   not set up on the server → the one line to add, once
 *   set up, not connected    → Connect ShootProof
 *   connected                → which account and studio, Check, Disconnect
 *   stopped working          → why, and Connect again
 *
 * Connecting leaves this page for ShootProof's own sign-in and comes back to
 * the Photography Studio, which says how it went.
 *
 * Connected, staff can make a session's gallery in ShootProof from the
 * session's page (StudioGalleries, "Create ShootProof gallery"). The price
 * sheet chosen here is what those galleries are for sale with. Pasting a
 * link still works, connected or not.
 */
export default function ShootProofConnect() {
  const confirm = useConfirm();
  const [sp, setSp] = useState(null);       // the server's status
  const [failed, setFailed] = useState("");
  const [busy, setBusy] = useState("");     // "" | connect | check | brand | disconnect
  const going = useRef(false);              // a second press while the first is still going does nothing
  const orange = accentRgb("orange");

  const load = useCallback(() => api.get("/admin/photography/shootproof")
    .then(({ data }) => { setSp(data || null); setFailed(""); })
    .catch((e) => setFailed(said(e, "We couldn't check the ShootProof connection."))), []);
  useEffect(() => { load(); }, [load]);

  /** One press, one request: `run` does it and returns what to show; a refusal is said in the server's words. */
  const press = async (what, run, sorry) => {
    if (going.current) return;
    going.current = true;
    setBusy(what);
    try { await run(); }
    catch (e) { toast.error(said(e, sorry)); }
    going.current = false;
    setBusy("");
  };

  const connect = () => press("connect", async () => {
    const { data } = await api.post("/admin/photography/shootproof/connect");
    leaveTo(data.url);   // ShootProof's sign-in; it sends them back to the Photography Studio
  }, "Couldn't start connecting ShootProof. Please try again.");

  const check = () => press("check", async () => {
    const { data } = await api.post("/admin/photography/shootproof/check");
    setSp(data);
    if (data.needs_reconnect) toast.error(data.last_error || "ShootProof needs connecting again.");
    else if (data.last_error) toast.error(data.last_error);
    else toast.success(`ShootProof is connected${data.account ? ` as ${data.account}` : ""}.`);
  }, "Couldn't check the ShootProof connection. Please try again.");

  const chooseBrand = (brandId) => press("brand", async () => {
    const { data } = await api.put("/admin/photography/shootproof/brand", { brand_id: brandId });
    setSp(data);
    toast.success(`Working with ${data.brand?.name || "that studio"}.`);
  }, "That studio wasn't saved. Please try again.");

  // Which of the studio's ShootProof price sheets a new gallery is for sale with. The list is read
  // from ShootProof when the owner opens it, not on every visit to Settings.
  const [sheets, setSheets] = useState(null);
  const loadSheets = () => press("sheets", async () => {
    const { data } = await api.get("/admin/photography/shootproof/price-sheets");
    setSheets(data?.price_sheets || []);
  }, "Your price sheets couldn't be read. Please try again.");
  const chooseSheet = (id) => press("sheet", async () => {
    const { data } = await api.put("/admin/photography/shootproof/price-sheet", { price_sheet_id: id || null });
    setSp(data);
    toast.success(data.price_sheet ? `New galleries will be for sale with "${data.price_sheet.name}".` : "New galleries will be for viewing only.");
  }, "That wasn't saved. Please try again.");

  const disconnect = async () => {
    if (!(await confirm({ title: "Disconnect ShootProof?", confirmText: "Disconnect", cancelText: "Keep it", tone: "warning",
      body: "This app forgets its access to your ShootProof account. Nothing in ShootProof is changed or removed, and galleries already added here keep working: they are links." }))) return;
    press("disconnect", async () => {
      const { data } = await api.post("/admin/photography/shootproof/disconnect");
      setSp(data);
      toast.success("ShootProof disconnected.");
    }, "Couldn't disconnect ShootProof. Please try again.");
  };

  if (failed) return <p className="text-[14px] text-red-300" role="alert" data-testid="shootproof-failed">{failed}</p>;
  if (!sp) return null;
  const brands = sp.brands || [];
  // ShootProof sends the owner back to the address the SERVER believes is its own. If that is not
  // the site they are on now (the server was never told its public address), the sign-in would end
  // somewhere else and nothing would be connected. Say so before they try.
  const wrongReturn = (() => { try { return new URL(sp.redirect_uri).host !== window.location.host; } catch { return false; } })();
  const returnNote = wrongReturn && (
    <p className="text-[14px] mt-2 rounded-md border p-2" style={{ color: `rgb(${orange})`, borderColor: `rgba(${orange},0.5)` }} data-testid="shootproof-wrong-return">
      <i className="fas fa-triangle-exclamation mr-2" />
      After you sign in, ShootProof would send you to <code className="break-all">{sp.redirect_uri}</code>, which is not this site. The server
      has not been told its own address: add <code className="break-all">APP_PUBLIC_URL={window.location.origin}</code> to the same <code>.env</code> file
      and start the app again before connecting.
    </p>
  );

  return (
    <div className="rounded-md border border-shBorder p-3" data-testid="shootproof">
      <p className={LABEL}>ShootProof connection</p>
      <p className="text-[13px] text-shTextMuted mt-1">
        Connect your ShootProof account so this app can make a session&apos;s gallery there for you (the Create ShootProof gallery
        button on a session&apos;s page). Bringing in orders automatically will use this connection too. Pasting a link still works.
      </p>

      {sp.connected && (
        <div className="mt-3 space-y-2" data-testid="shootproof-connected">
          <p className="text-[15px] text-shText">
            <i className="fas fa-circle-check text-shPrimary mr-2" />
            Connected{sp.account ? ` as ${sp.account}` : ""}{sp.account_name ? ` (${sp.account_name})` : ""}.
          </p>
          {sp.brand && brands.length <= 1 && <p className="text-[14px] text-shText" data-testid="shootproof-brand">Studio: <span className="font-bold">{sp.brand.name || `Brand ${sp.brand.id}`}</span></p>}
          {brands.length > 1 && (
            <label className={LABEL}>Which studio this app works with
              <select className={FIELD} value={sp.brand?.id || ""} disabled={!!busy} onChange={(e) => e.target.value && chooseBrand(e.target.value)} data-testid="shootproof-brand-select">
                {!sp.brand && <option value="">Choose a studio…</option>}
                {brands.map((b) => <option key={b.id} value={b.id}>{b.name || `Brand ${b.id}`}{b.is_default ? " (your default)" : ""}</option>)}
              </select>
            </label>
          )}
          {!sp.brand && brands.length === 0 && <p className="text-[14px] text-shText" data-testid="shootproof-no-brand">Your studio&apos;s details haven&apos;t been read yet. Press Check the connection.</p>}
          {sp.brand && (
            <div data-testid="shootproof-prices">
              <p className="text-[14px] text-shText">
                Prices for new galleries: <span className="font-bold">{sp.price_sheet ? sp.price_sheet.name : "none chosen (new galleries are for viewing only)"}</span>
              </p>
              {sheets === null ? (
                <button type="button" className="text-[13px] font-bold underline text-shText min-h-[44px]" disabled={!!busy} onClick={loadSheets} data-testid="shootproof-prices-change">
                  {busy === "sheets" ? "Reading your price sheets…" : sp.price_sheet ? "Change the price sheet" : "Choose a price sheet"}
                </button>
              ) : (
                <label className={LABEL}>Price sheet a new gallery is for sale with
                  <select className={FIELD} value={sp.price_sheet?.id || ""} disabled={!!busy} onChange={(e) => chooseSheet(e.target.value)} data-testid="shootproof-prices-select">
                    <option value="">None: for viewing only</option>
                    {sheets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  {sheets.length === 0 && <span className="block text-[12px] font-normal normal-case tracking-normal text-shTextMuted mt-1">No price sheets were found in your ShootProof account. Make one there first.</span>}
                </label>
              )}
            </div>
          )}
          {sp.last_error && <p className="text-[13px]" style={{ color: `rgb(${orange})` }} data-testid="shootproof-error"><i className="fas fa-triangle-exclamation mr-2" />{sp.last_error}</p>}
          <div className="flex flex-wrap gap-2">
            <PremiumButton variant="secondary" type="button" disabled={!!busy} onClick={check} data-testid="shootproof-check">
              <i className={`fas ${busy === "check" ? "fa-spinner fa-spin" : "fa-plug-circle-check"}`} /> {busy === "check" ? "Checking…" : "Check the connection"}
            </PremiumButton>
            <PremiumButton variant="ghost" type="button" disabled={!!busy} onClick={disconnect} data-testid="shootproof-disconnect">Disconnect</PremiumButton>
          </div>
        </div>
      )}

      {!sp.connected && sp.configured && (
        <div className="mt-3" data-testid="shootproof-ready">
          {sp.needs_reconnect && (
            <p className="text-[14px] mb-2" style={{ color: `rgb(${orange})` }} data-testid="shootproof-error">
              <i className="fas fa-triangle-exclamation mr-2" />
              {sp.last_error || "ShootProof stopped accepting this app's access."} Galleries you already added keep working.
            </p>
          )}
          {returnNote}
          <PremiumButton type="button" disabled={!!busy} onClick={connect} className={wrongReturn ? "mt-2" : ""} data-testid="shootproof-connect">
            <i className="fas fa-link" />{busy === "connect" ? "Opening ShootProof…" : sp.needs_reconnect ? "Connect ShootProof again" : "Connect ShootProof"}
          </PremiumButton>
          <p className="text-[13px] text-shTextMuted mt-2">
            ShootProof will ask you to sign in and allow this app. Only the owner&apos;s login can connect it. Your ShootProof
            password is typed on ShootProof&apos;s own page and never reaches this app.
          </p>
        </div>
      )}

      {!sp.configured && (
        <details className="mt-3" data-testid="shootproof-not-configured">
          <summary className="text-[14px] font-bold text-shText cursor-pointer">Not set up on the server yet: how to set it up (once)</summary>
          <ol className="list-decimal pl-5 mt-2 space-y-1.5 text-[14px] text-shText">
            <li>Find the App ID in ShootProof&apos;s email (&quot;Your new App ID is…&quot;).</li>
            <li>On the server, add this line to the <code>.env</code> file that sits beside <code>docker-compose.yml</code>, with your App ID after the equals sign: <code className="break-all">SHOOTPROOF_CLIENT_ID=</code></li>
            <li>Start the app again the way you do after an update (a new setting is only read when the app is started again), then come back here and press Connect ShootProof.</li>
          </ol>
          {returnNote}
          <p className="text-[13px] text-shTextMuted mt-2">
            ShootProof sends you back to <code className="break-all">{sp.redirect_uri}</code>. That must be one of the return addresses you gave
            ShootProof when you asked for the App ID.
          </p>
        </details>
      )}
    </div>
  );
}
