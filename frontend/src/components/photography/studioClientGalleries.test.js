/* Photography Studio → Galleries: a gallery for a customer with no session here.
 *
 * Mounted with the server faked. What these pin:
 *   - the customer is chosen by searching names (a moment after typing stops,
 *     never for one letter), and choosing one fills in their pets;
 *   - Create ShootProof gallery sends who, whose photos and when, with this
 *     form's own mark, once; afterwards the form starts over with a new mark
 *     and the list is read again;
 *   - a customer with no email address can't have one made in ShootProof, and
 *     is told why; pasting a link still works for them;
 *   - without ShootProof connected there is only pasting;
 *   - the list shows whose each gallery is and delivers with the same buttons
 *     as a session's gallery.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import StudioClientGalleries, { petWords } from "./StudioClientGalleries";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "staff" }));
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => jest.fn(async () => true), usePromptDialog: () => jest.fn() }));
jest.mock("../../lib/imageCompress", () => ({ compressImage: jest.fn(async () => "data:image/jpeg;base64,AAAA") }));

const { api } = require("../../lib/api");
const { toast } = require("sonner");
global.IS_REACT_ACT_ENVIRONMENT = true;

const READY = { ready: true, for_sale: true, price_sheet_name: "Studio Portraits" };
const SARAH = { id: "c1", name: "Sarah Jones", has_email: true, pets: ["Arlo", "Bella"] };
const TOM = { id: "c2", name: "Tom Reed", has_email: false, pets: [] };
const gallery = (over = {}) => ({ id: "g1", title: "Bella's photos", status: "draft", expired: false, expires_on: null, client_id: "c1", client_name: "Sarah Jones",
  standalone: true, pet_names: "Bella", taken_on: "2025-06-14", url: "https://sithappens.shootproof.com/gallery/9002/", gallery_pin: "", cover_image: null,
  shootproof: { status: "inactive", for_sale: true, price_sheet_name: "Studio Portraits", admin_url: "https://studio.shootproof.com/v2/500/gallery/9002" },
  notification: { state: "not_sent", sent_at: null, times_sent: 0, held_for_quiet_hours: false }, ...over });

let host, root, listed, people;
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  const el = q(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};
const wait = async (ms = 300) => { await act(async () => { jest.advanceTimersByTime(ms); }); await flush(); };
const gets = (url) => api.get.mock.calls.filter((c) => c[0] === url);

async function mount(shootproof = READY, galleries = []) {
  listed = { galleries, shootproof };
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<StudioClientGalleries />); });
  await flush();
}
const find = async (words) => { await type("photo-client-gallery-search", words); await wait(); };

beforeEach(() => {
  jest.useFakeTimers();
  people = [SARAH, TOM];
  [api.get, api.post, api.put, api.delete, toast.success, toast.error].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => (url === "/admin/photography/client-search"
    ? Promise.resolve({ data: { clients: people } }) : Promise.resolve({ data: listed })));
});
afterEach(() => { act(() => root.unmount()); host.remove(); jest.useRealTimers(); });

test("the customer is found by name a moment after typing stops, and choosing one fills in their pets", async () => {
  await mount();
  expect(gets("/admin/photography/client-galleries")).toHaveLength(1);
  await type("photo-client-gallery-search", "s");
  await wait();
  expect(gets("/admin/photography/client-search")).toHaveLength(0);          // one letter is not a search
  await type("photo-client-gallery-search", "sa");
  await type("photo-client-gallery-search", "sarah");                         // still typing: one search, for the last words
  await wait();
  expect(gets("/admin/photography/client-search").map((c) => c[1])).toEqual([{ params: { q: "sarah" } }]);
  expect(q("photo-client-gallery-pick-c1").textContent).toBe("Sarah Jones · Arlo and Bella");
  expect(q("photo-client-gallery-pick-c2").textContent).toBe("Tom Reed · no email address on file");

  await click("photo-client-gallery-pick-c1");
  expect(q("photo-client-gallery-for").textContent).toBe("Sarah Jones");
  expect(q("photo-client-gallery-pets").value).toBe("Arlo and Bella");
  expect(q("photo-client-gallery-search")).toBeNull();
  expect(q("photo-client-gallery-form").textContent).toMatch(/for sale with your "Studio Portraits" price sheet\. Sarah Jones is told nothing until you deliver it/);
  await click("photo-client-gallery-change");
  expect(q("photo-client-gallery-search").value).toBe("");

  people = [];
  await find("nobody here");
  expect(q("photo-client-gallery-nobody").textContent).toMatch(/Nobody on file by that name/);
  expect(petWords(["Pip"])).toBe("Pip");
  expect(petWords(["Pip", "Arlo", "Bella"])).toBe("Pip, Arlo and Bella");
});

test("Create ShootProof gallery sends who, whose photos and when with this form's mark, once, and then starts over", async () => {
  await mount();
  await find("sarah");
  await click("photo-client-gallery-pick-c1");
  await type("photo-client-gallery-pets", "Bella");
  await type("photo-client-gallery-taken", "2025-06-14");
  let done;
  api.post.mockImplementation(() => new Promise((resolve) => { done = resolve; }));
  await click("photo-client-gallery-make");
  await click("photo-client-gallery-make");                                    // an impatient second press
  expect(api.post).toHaveBeenCalledTimes(1);
  const [url, body] = api.post.mock.calls[0];
  expect(url).toBe("/admin/photography/client-galleries/shootproof");
  expect(body).toEqual({ client_id: "c1", pet_names: "Bella", taken_on: "2025-06-14", title: "", expires_on: null, request_id: expect.any(String) });
  expect(body.request_id.length).toBeGreaterThan(8);

  listed = { galleries: [gallery()], shootproof: READY };
  await act(async () => { done({ data: { ...gallery(), made: { again: false, for_sale: true } } }); });
  await flush();
  expect(toast.success).toHaveBeenCalledWith("Gallery made in ShootProof. Upload the photos there, then deliver it below.");
  expect(gets("/admin/photography/client-galleries")).toHaveLength(2);         // the list is read again
  expect(q("photo-client-gallery-search")).not.toBeNull();                     // the form starts over

  // The list shows whose it is, and it is delivered with the same button as any gallery.
  const list = q("photo-client-gallery-list");
  expect(list.textContent).toMatch(/Galleries added this way \(1\)/);
  expect(list.textContent).toMatch(/For Sarah Jones · Bella · Taken Jun 14, 2025 · /);   // years back: the year is said
  expect(q("photo-gallery-upload").getAttribute("href")).toBe("https://studio.shootproof.com/v2/500/gallery/9002");
  expect(q("photo-gallery-make")).toBeNull();                                  // the list has no add buttons of its own
  expect(q("photo-gallery-add")).toBeNull();
  api.post.mockResolvedValue({ data: gallery({ status: "published" }) });
  await click("photo-gallery-publish");
  expect(api.post.mock.calls[1]).toEqual(["/admin/photography/galleries/g1/publish"]);

  // The next gallery made from this form is a new press, with a new mark.
  await find("sarah");
  await click("photo-client-gallery-pick-c1");
  await click("photo-client-gallery-make");
  expect(api.post.mock.calls[2][1].request_id).not.toBe(body.request_id);
});

test("a customer with no email address can't have one made in ShootProof, and a pasted link still works", async () => {
  await mount();
  await find("tom");
  await click("photo-client-gallery-pick-c2");
  expect(q("photo-client-gallery-no-email").textContent).toMatch(/Tom Reed has no email address on file/);
  expect(q("photo-client-gallery-make").disabled).toBe(true);

  await click("photo-client-gallery-paste");
  await click("photo-client-gallery-save");
  expect(toast.error).toHaveBeenCalledWith("Paste the gallery's link.");
  expect(api.post).not.toHaveBeenCalled();
  await type("photo-client-gallery-pets", "Rex");
  await type("photo-client-gallery-link", " https://sithappens.pixieset.com/rex-2024/ ");
  await type("photo-client-gallery-pin", "4411");
  api.post.mockResolvedValue({ data: gallery({ shootproof: null }) });
  await click("photo-client-gallery-save");
  expect(api.post.mock.calls).toEqual([["/admin/photography/client-galleries",
    { client_id: "c2", pet_names: "Rex", taken_on: null, title: "", expires_on: null, gallery_link: "https://sithappens.pixieset.com/rex-2024/", gallery_pin: "4411" }]]);
  expect(toast.success).toHaveBeenCalledWith("Gallery saved as a draft.");
});

test("without ShootProof connected there is only pasting, and a refusal keeps what was typed", async () => {
  await mount({ ready: false, for_sale: false, price_sheet_name: "" });
  await find("sarah");
  await click("photo-client-gallery-pick-c1");
  expect(q("photo-client-gallery-make")).toBeNull();
  expect(q("photo-client-gallery-paste").textContent).toMatch(/Paste the gallery's link/);
  await click("photo-client-gallery-paste");
  await type("photo-client-gallery-link", "https://gallery.elsewhere.example/x/");
  api.post.mockRejectedValue({ response: { data: { detail: "That link is not on one of your gallery sites." } } });
  await click("photo-client-gallery-save");
  expect(toast.error).toHaveBeenCalledWith("That link is not on one of your gallery sites.");
  expect(q("photo-client-gallery-link").value).toBe("https://gallery.elsewhere.example/x/");
  expect(q("photo-client-gallery-for").textContent).toBe("Sarah Jones");
});

test("a list that can't be read says so", async () => {
  api.get.mockRejectedValue({ response: { data: { detail: "Missing permission: photo_galleries" } } });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<StudioClientGalleries />); });
  await flush();
  expect(q("photo-client-galleries-failed").textContent).toBe("Missing permission: photo_galleries");
});
