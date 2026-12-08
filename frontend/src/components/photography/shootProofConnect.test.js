/* Photography Studio → Settings → the ShootProof connection.
 *
 * Mounted with the server faked. What these pin:
 *   - each state says what to do next: not set up on the server, ready to
 *     connect, connected, and stopped working;
 *   - Connect asks the server for ShootProof's sign-in address and sends the
 *     browser there, once, however many times it is pressed;
 *   - Check says what the server found, in its words;
 *   - with more than one studio the owner chooses, and the choice is sent;
 *   - Disconnect asks first;
 *   - a refusal (a staff login) is shown in the server's words.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import ShootProofConnect from "./ShootProofConnect";

jest.mock("../../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn(), put: jest.fn() }, formatErr: (e) => String(e || "") }));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/leavePage", () => ({ leaveTo: jest.fn() }));
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));

const mockConfirm = jest.fn(async () => true);
const { api } = require("../../lib/api");
const { toast } = require("sonner");
const { leaveTo } = require("../../lib/leavePage");
global.IS_REACT_ACT_ENVIRONMENT = true;

const RETURN = "https://app.example.test/api/photography/shootproof/callback";
const status = (over = {}) => ({ configured: true, connected: false, needs_reconnect: false, account: "", account_name: "", brand: null, brands: [],
  connected_at: "", last_checked_at: "", last_error: "", last_error_at: "", redirect_uri: RETURN, ...over });
const ONE = { id: "500", name: "Sit Happens Photography", is_default: true };
const CONNECTED = status({ connected: true, account: "studio@example.test", account_name: "Pat Owner", brand: ONE, brands: [ONE] });

let host, root;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
async function mount(first) {
  api.get.mockResolvedValue({ data: first });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<ShootProofConnect />); });
  await flush();
}
beforeEach(() => { [api.get, api.post, api.put, leaveTo, toast.success, toast.error].forEach((m) => m.mockReset()); mockConfirm.mockClear(); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("not set up on the server: it says the one line to add, and offers nothing to press", async () => {
  await mount(status({ configured: false }));
  expect(api.get.mock.calls).toEqual([["/admin/photography/shootproof"]]);
  expect(q("shootproof-not-configured").textContent).toMatch(/SHOOTPROOF_CLIENT_ID=/);
  expect(q("shootproof-not-configured").textContent).toContain(RETURN);
  expect(q("shootproof-connect")).toBeNull();
  expect(q("shootproof-connected")).toBeNull();
});

test("Connect asks the server where to go and sends the browser there, once", async () => {
  await mount(status());
  expect(q("shootproof-connect").textContent).toMatch(/Connect ShootProof/);
  expect(q("shootproof-ready").textContent).toMatch(/never reaches this app/);
  let answer;
  api.post.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  await click("shootproof-connect");
  await click("shootproof-connect");   // an impatient second press while the first is still going
  expect(api.post.mock.calls).toEqual([["/admin/photography/shootproof/connect"]]);
  await act(async () => { answer({ data: { url: "https://auth.shootproof.com/oauth2/authorization/new?x=1" } }); });
  await flush();
  expect(leaveTo.mock.calls).toEqual([["https://auth.shootproof.com/oauth2/authorization/new?x=1"]]);
});

test("a refusal is shown in the server's words and the button comes back", async () => {
  await mount(status());
  api.post.mockRejectedValue({ response: { data: { detail: "Only the owner's login can connect or disconnect ShootProof." } } });
  await click("shootproof-connect");
  expect(toast.error).toHaveBeenCalledWith("Only the owner's login can connect or disconnect ShootProof.");
  expect(leaveTo).not.toHaveBeenCalled();
  expect(q("shootproof-connect").disabled).toBe(false);
});

test("connected: it names the account and the studio, and Check says what the server found", async () => {
  await mount(CONNECTED);
  expect(q("shootproof-connected").textContent).toMatch(/Connected as studio@example\.test \(Pat Owner\)\./);
  expect(q("shootproof-brand").textContent).toBe("Studio: Sit Happens Photography");
  expect(q("shootproof-brand-select")).toBeNull();   // one studio: nothing to choose
  expect(q("shootproof-connect")).toBeNull();

  api.post.mockResolvedValue({ data: CONNECTED });
  await click("shootproof-check");
  expect(api.post.mock.calls).toEqual([["/admin/photography/shootproof/check"]]);
  expect(toast.success).toHaveBeenCalledWith("ShootProof is connected as studio@example.test.");

  // The check found something wrong: said in the server's words, on the screen too.
  api.post.mockResolvedValue({ data: { ...CONNECTED, last_error: "ShootProof wouldn't do that (error 403: You do not have permission)." } });
  await click("shootproof-check");
  expect(toast.error).toHaveBeenCalledWith("ShootProof wouldn't do that (error 403: You do not have permission).");
  expect(q("shootproof-error").textContent).toMatch(/error 403/);
});

test("with more than one studio the owner chooses which one the app works with", async () => {
  const two = [{ id: "501", name: "Second Studio", is_default: false }, { id: "502", name: "Third Studio", is_default: false }];
  await mount({ ...CONNECTED, brand: null, brands: two });
  const select = q("shootproof-brand-select");
  expect([...select.options].map((o) => o.textContent)).toEqual(["Choose a studio…", "Second Studio", "Third Studio"]);
  api.put.mockResolvedValue({ data: { ...CONNECTED, brand: two[1], brands: two } });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(select, "502");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(api.put.mock.calls).toEqual([["/admin/photography/shootproof/brand", { brand_id: "502" }]]);
  expect(toast.success).toHaveBeenCalledWith("Working with Third Studio.");
  expect(q("shootproof-brand-select").value).toBe("502");
});

test("stopped working says why and offers to connect again; Disconnect asks first", async () => {
  await mount(status({ needs_reconnect: true, last_error: "ShootProof stopped accepting this app's access. Connect ShootProof again." }));
  expect(q("shootproof-error").textContent).toMatch(/stopped accepting this app's access.*Galleries you already added keep working/);
  expect(q("shootproof-connect").textContent).toMatch(/Connect ShootProof again/);
  act(() => root.unmount()); host.remove();

  await mount(CONNECTED);
  mockConfirm.mockResolvedValueOnce(false);
  await click("shootproof-disconnect");
  expect(api.post).not.toHaveBeenCalled();                       // "Keep it": nothing is sent
  api.post.mockResolvedValue({ data: status() });
  await click("shootproof-disconnect");
  expect(mockConfirm.mock.calls[1][0].body).toMatch(/Nothing in ShootProof is changed or removed/);
  expect(api.post.mock.calls).toEqual([["/admin/photography/shootproof/disconnect"]]);
  expect(toast.success).toHaveBeenCalledWith("ShootProof disconnected.");
  expect(q("shootproof-connect")).not.toBeNull();
});

test("a server that was never told its own address is said so before the owner tries to connect", async () => {
  // jsdom's page is on localhost; the server thinks it lives at app.example.test.
  await mount(status());
  expect(q("shootproof-wrong-return").textContent).toMatch(/would send you to https:\/\/app\.example\.test\/api\/photography\/shootproof\/callback, which is not this site/);
  expect(q("shootproof-wrong-return").textContent).toContain("APP_PUBLIC_URL=http://localhost");
  act(() => root.unmount()); host.remove();
  // The return address is on this site: nothing to warn about.
  await mount(status({ redirect_uri: `${window.location.origin}/api/photography/shootproof/callback` }));
  expect(q("shootproof-wrong-return")).toBeNull();
  expect(q("shootproof-connect")).not.toBeNull();
});

test("a status that can't be read says so instead of looking disconnected", async () => {
  api.get.mockRejectedValue({ response: { data: { detail: "Missing permission: photo_settings" } } });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<ShootProofConnect />); });
  await flush();
  expect(q("shootproof-failed").textContent).toBe("Missing permission: photo_settings");
  expect(q("shootproof-connect")).toBeNull();
});

/* ── Prices for new galleries (the price sheet a gallery made by the app is for sale with) ── */

test("the price sheets are read from ShootProof only when the owner opens the list, and the choice is sent", async () => {
  await mount({ ...CONNECTED, price_sheet: null, ready: true });
  expect(q("shootproof-prices").textContent).toMatch(/none chosen \(new galleries are for viewing only\)/);
  expect(api.get.mock.calls).toEqual([["/admin/photography/shootproof"]]);     // not read just by visiting Settings
  expect(q("shootproof-prices-change").textContent).toMatch(/Choose a price sheet/);

  api.get.mockResolvedValue({ data: { price_sheets: [{ id: "71", name: "Studio Portraits" }, { id: "72", name: "Holiday Minis" }] } });
  await click("shootproof-prices-change");
  expect(api.get.mock.calls[1]).toEqual(["/admin/photography/shootproof/price-sheets"]);
  const pick = q("shootproof-prices-select");
  expect([...pick.options].map((o) => o.textContent)).toEqual(["None: for viewing only", "Studio Portraits", "Holiday Minis"]);

  api.put.mockResolvedValue({ data: { ...CONNECTED, price_sheet: { id: "72", name: "Holiday Minis" }, ready: true } });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(pick, "72");
    pick.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(api.put.mock.calls).toEqual([["/admin/photography/shootproof/price-sheet", { price_sheet_id: "72" }]]);
  expect(toast.success).toHaveBeenCalledWith('New galleries will be for sale with "Holiday Minis".');
  expect(q("shootproof-prices").textContent).toMatch(/Prices for new galleries: Holiday Minis/);

  // Back to none: sent as empty, and said plainly.
  api.put.mockResolvedValue({ data: { ...CONNECTED, price_sheet: null, ready: true } });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(q("shootproof-prices-select"), "");
    q("shootproof-prices-select").dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(api.put.mock.calls[1]).toEqual(["/admin/photography/shootproof/price-sheet", { price_sheet_id: null }]);
  expect(toast.success).toHaveBeenLastCalledWith("New galleries will be for viewing only.");
});

test("an account with no price sheets says to make one in ShootProof, and a failed read is said", async () => {
  await mount({ ...CONNECTED, price_sheet: null, ready: true });
  api.get.mockRejectedValue({ response: { data: { detail: "Your price sheets couldn't be read. ShootProof answered with error 500." } } });
  await click("shootproof-prices-change");
  expect(toast.error).toHaveBeenCalledWith("Your price sheets couldn't be read. ShootProof answered with error 500.");
  expect(q("shootproof-prices-select")).toBeNull();
  api.get.mockResolvedValue({ data: { price_sheets: [] } });
  await click("shootproof-prices-change");
  expect(q("shootproof-prices").textContent).toMatch(/No price sheets were found in your ShootProof account/);
});

test("prices are not offered until a studio is chosen", async () => {
  await mount(status({ connected: true, account: "studio@example.test", brand: null, brands: [] }));
  expect(q("shootproof-prices")).toBeNull();
});
