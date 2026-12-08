/* The shared gallery of a Photo Special or an event.
 *
 * Mounted with the server faked. What these pin:
 *   - with no gallery there is one thing to do: add its link; saving sends
 *     the link, PIN, last day and note, and says nobody was emailed;
 *   - the gallery opens in a new tab as an ordinary link, never a frame;
 *   - "Email it to N people" asks first, then is ONE request, and what staff
 *     are told is how many emails the server says went;
 *   - once everyone is told, the only send left is a deliberate "again";
 *   - the counts line is the server's counts, in words;
 *   - a refused save shows the server's own sentence and keeps the form.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import SharedEventGallery, { toldWords } from "./SharedEventGallery";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => (typeof e === "string" ? e : ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));
jest.mock("../../lib/date", () => ({ ...jest.requireActual("../../lib/date"), todayISO: () => "2031-12-10" }));

const mockConfirm = jest.fn(async () => true);
const { api } = require("../../lib/api");
const { toast } = require("sonner");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/photo-specials/ps1";
const LINK = "https://sithappens.pixieset.com/santa-paws/";
const GALLERY = { id: "g1", title: "Santa Paws photos", url: LINK, gallery_pin: "4411", expires_on: "2032-01-31", message: "", version: 1, expired: false };
const people = (over = {}) => ({ came: 14, no_email: 1, sent: 0, queued: 0, to_tell: 13, ...over });

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(q(id), value);
    q(id).dispatchEvent(new Event("input", { bubbles: true }));
    q(id).dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};
let host, root;
async function mount(first) {
  api.get.mockResolvedValue({ data: first });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<SharedEventGallery base={BASE} />); });
  await flush();
}
afterEach(() => { act(() => root.unmount()); host.remove(); });
beforeEach(() => {
  [api.get, api.post, api.put, api.delete, toast.success, toast.error].forEach((m) => m.mockReset());
  mockConfirm.mockClear(); mockConfirm.mockImplementation(async () => true);
});

test("adding the gallery sends its link, PIN, last day and note, and emails nobody", async () => {
  await mount({ gallery: null, people: people() });
  expect(api.get).toHaveBeenCalledWith(`${BASE}/gallery`);
  expect(q("shared-gallery-send")).toBeNull();
  await click("shared-gallery-add");
  expect(q("shared-gallery-save").disabled).toBe(true);
  await type("shared-gallery-link", `  ${LINK} `);
  await type("shared-gallery-pin-input", "4411");
  await type("shared-gallery-until", "2032-01-31");
  await type("shared-gallery-note", "Thank you for coming!");
  api.put.mockResolvedValue({ data: { gallery: GALLERY, people: people() } });
  await click("shared-gallery-save");
  expect(api.put).toHaveBeenCalledWith(`${BASE}/gallery`, { gallery_link: LINK, title: "", gallery_pin: "4411", expires_on: "2032-01-31", message: "Thank you for coming!" });
  expect(api.post).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledWith("Gallery saved. Nobody has been emailed yet.");
  expect(q("shared-gallery-form")).toBeNull();
  expect(q("shared-gallery-title").textContent).toBe("Santa Paws photos");
});

test("the gallery opens in a new tab, and emailing it asks first and is one request", async () => {
  await mount({ gallery: GALLERY, people: people() });
  const open = q("shared-gallery-open");
  expect([open.tagName, open.getAttribute("href"), open.getAttribute("target")]).toEqual(["A", LINK, "_blank"]);
  expect(open.getAttribute("rel")).toContain("noopener");
  expect(host.querySelector("iframe")).toBeNull();
  expect(q("shared-gallery-pin").textContent).toBe("4411");
  expect(q("shared-gallery-people").textContent).toBe("14 came · 13 not told yet · 1 with no email address.");
  expect(q("shared-gallery-send").textContent).toMatch(/Email it to 13 people/);

  mockConfirm.mockImplementationOnce(async () => false);       // changed their mind
  await click("shared-gallery-send");
  expect(api.post).not.toHaveBeenCalled();

  api.post.mockResolvedValue({ data: { gallery: GALLERY, people: people({ sent: 13, to_tell: 0 }), emailed_now: 13 } });
  await click("shared-gallery-send");
  expect(mockConfirm.mock.calls[1][0].body).toMatch(/13 people who came and have not been told get an email with the gallery's link and PIN/);
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith(`${BASE}/gallery/send`, { again: false });
  expect(toast.success).toHaveBeenCalledWith("13 emails on their way.");
  // Everyone is told: the only send left is a deliberate second one.
  expect(q("shared-gallery-send")).toBeNull();
  api.post.mockResolvedValue({ data: { gallery: GALLERY, people: people({ sent: 13, to_tell: 0 }), emailed_now: 13 } });
  await click("shared-gallery-send-again");
  expect(mockConfirm.mock.calls[2][0].body).toMatch(/All 13 people who came get this email again/);
  expect(api.post).toHaveBeenLastCalledWith(`${BASE}/gallery/send`, { again: true });
});

test("a refused save shows the server's sentence and keeps what was typed", async () => {
  await mount({ gallery: null, people: people() });
  await click("shared-gallery-add");
  await type("shared-gallery-link", "https://example.com/album");
  api.put.mockRejectedValue({ response: { data: { detail: "That link is not on one of your gallery sites (pixieset.com)." } } });
  await click("shared-gallery-save");
  expect(toast.error).toHaveBeenCalledWith("That link is not on one of your gallery sites (pixieset.com).");
  expect(q("shared-gallery-link").value).toBe("https://example.com/album");
});

test("a closed gallery cannot be emailed, and removing it asks first", async () => {
  await mount({ gallery: { ...GALLERY, expired: true }, people: people() });
  expect(q("shared-gallery-send")).toBeNull();
  expect(host.textContent).toMatch(/Closed on 2032-01-31/);
  api.delete.mockResolvedValue({ data: { gallery: null, people: people() } });
  await click("shared-gallery-remove");
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/gallery itself, on your gallery site, is untouched/);
  expect(api.delete).toHaveBeenCalledWith(`${BASE}/gallery`);
  expect(q("shared-gallery-add")).not.toBeNull();
});

test("staff can read exactly who gets it before sending, and what counts as having come", async () => {
  api.get.mockResolvedValue({ data: { gallery: GALLERY, people: people({ came: 3, to_tell: 1, sent: 1, no_email: 1 }), who_more: 0,
    who: [{ name: "Sam Tester", pets: "Biscuit, Max", state: "to_tell" }, { name: "Robin Vale", pets: "Clover", state: "sent" }, { name: "Pat Quiet", pets: "", state: "no_email" }] } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<SharedEventGallery base={BASE} comeHint="A reservation on its own is not enough." />); });
  await flush();
  expect(q("shared-gallery-hint").textContent).toBe("A reservation on its own is not enough.");
  const who = q("shared-gallery-who");
  expect(who.querySelector("summary").textContent).toBe("Who gets it (3)");
  expect([...who.querySelectorAll("li")].map((li) => li.textContent)).toEqual(
    ["Sam Tester · Biscuit, Maxnot told yet", "Robin Vale · Cloveremailed", "Pat Quietno email address"]);
});

test("the counts line is the server's counts in words", () => {
  expect(toldWords(null)).toBe("");
  expect(toldWords({ came: 0, no_email: 0, sent: 0, queued: 0, to_tell: 0 })).toMatch(/Nobody is counted as having come yet/);
  expect(toldWords({ came: 5, no_email: 0, sent: 3, queued: 2, to_tell: 0 })).toBe("5 came · 3 emailed · 2 waiting to send.");
});
