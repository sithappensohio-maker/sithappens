/* Gallery delivery: the staff controls on a session, and the client's cards.
 *
 * Mounted with the server faked. What these pin:
 *   - Preview and "View Gallery & Shop" are ordinary links that open Pixieset
 *     in a new tab (never an embedded frame);
 *   - "Publish and notify customer" is one request, and what staff are told
 *     afterwards is what the server said happened to the email;
 *   - the email state on a gallery is the server's (sent / waiting / none /
 *     no address), and "send again" asks first and says it is a resend;
 *   - someone without the galleries permission gets no link and no buttons;
 *   - adding needs a link; editing sends only what changed;
 *   - a client sees their galleries, with the PIN, and a closed one has no link.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import StudioGalleries, { deliveredWords, emailWords } from "./StudioGalleries";
import MyPhotoGalleries, { petsInWords } from "./MyPhotoGalleries";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "staff" }));
jest.mock("../../lib/useConfirm", () => ({ useConfirm: () => mockConfirm, usePromptDialog: () => jest.fn() }));
jest.mock("../../lib/imageCompress", () => ({ compressImage: jest.fn(async () => "data:image/jpeg;base64,AAAA") }));

const mockConfirm = jest.fn(async () => true);
const { api } = require("../../lib/api");
const { toast } = require("sonner");

global.IS_REACT_ACT_ENVIRONMENT = true;

const LINK = "https://sithappens.pixieset.com/bella-private/";
const gallery = (over = {}) => ({ id: "g1", title: "Bella's photos", status: "draft", expired: false, expires_on: "2031-06-30", client_id: "c1",
  url: LINK, gallery_pin: "7731", cover_image: null, notification: { state: "not_sent", sent_at: null, times_sent: 0, held_for_quiet_hours: false }, ...over });
const sessionWith = (galleries, clients = [{ client_id: "c1", client_name: "Sarah Jones" }]) => ({ galleries, clients });

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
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

let host, root;
async function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(node); });
  await flush();
}
afterEach(() => { act(() => root.unmount()); host.remove(); });
beforeEach(() => {
  [api.get, api.post, api.put, api.delete].forEach((m) => m.mockReset());
  [toast.success, toast.error].forEach((m) => m.mockReset());
  mockConfirm.mockClear();
  mockConfirm.mockImplementation(async () => true);
});

const staff = (galleries, props = {}) => {
  const onReload = jest.fn(async () => {});
  return mount(<StudioGalleries session={sessionWith(galleries, props.clients)} bookingId="b-1" canEdit closed={false} onReload={onReload} {...props} />).then(() => onReload);
};

test("a draft is previewed on Pixieset in a new tab and delivered with one request", async () => {
  api.post.mockResolvedValue({ data: gallery({ status: "published", notification: { state: "sent", sent_at: "2031-05-06T15:00:00Z", times_sent: 1 } }) });
  const onReload = await staff([gallery()]);
  const preview = q("photo-gallery-preview");
  expect(preview.tagName).toBe("A");
  expect(preview.getAttribute("href")).toBe(LINK);
  expect(preview.getAttribute("target")).toBe("_blank");
  expect(preview.getAttribute("rel")).toContain("noopener");
  expect(document.querySelector("iframe")).toBeNull();
  expect(q("photo-gallery-status").textContent).toBe("Draft");
  expect(q("photo-gallery-email-state")).toBeNull();          // nothing to say about an email for a draft

  await click("photo-gallery-deliver");
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/deliver"]]);
  expect(onReload).toHaveBeenCalledTimes(1);
  expect(toast.success).toHaveBeenCalledWith("Published. The customer has been emailed.");
});

test("publishing without an email is its own button and says so", async () => {
  api.post.mockResolvedValue({ data: gallery({ status: "published" }) });
  await staff([gallery()]);
  await click("photo-gallery-publish");
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/publish"]]);
  expect(toast.success).toHaveBeenCalledWith("Published. No email was sent.");
});

test("what staff are told after publishing is what happened to the email", () => {
  expect(deliveredWords({ notification: { state: "queued", held_for_quiet_hours: true } })).toMatch(/Quiet Hours end/);
  expect(deliveredWords({ notification: { state: "queued", held_for_quiet_hours: false } })).toMatch(/retry by itself/);
  expect(deliveredWords({ notification: { state: "no_email" } })).toMatch(/no email address/);
  expect(emailWords({ state: "sent", sent_at: "2031-05-06T15:00:00Z", times_sent: 2 }).text).toMatch(/sent 2 times/);
  expect(emailWords({ state: "not_sent" }).text).toMatch(/has not been emailed/);
});

test("a published gallery shows the email's real state and resending asks first", async () => {
  api.post.mockResolvedValue({ data: gallery({ status: "published", notification: { state: "sent", times_sent: 2 } }) });
  await staff([gallery({ status: "published", notification: { state: "sent", sent_at: "2031-05-06T15:00:00Z", times_sent: 1 } })]);
  expect(q("photo-gallery-status").textContent).toBe("With the customer");
  expect(q("photo-gallery-email-state").textContent).toMatch(/Customer emailed/);
  expect(q("photo-gallery-deliver")).toBeNull();
  expect(q("photo-gallery-notify")).toBeNull();

  mockConfirm.mockImplementationOnce(async () => false);       // "no, don't"
  await click("photo-gallery-resend");
  expect(api.post).not.toHaveBeenCalled();
  await click("photo-gallery-resend");
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/notify", { resend: true }]]);
});

test("published but never emailed offers the email; no address says why it can't", async () => {
  api.post.mockResolvedValue({ data: gallery({ status: "published", notification: { state: "queued", held_for_quiet_hours: true } }) });
  await staff([gallery({ status: "published" }),
    gallery({ id: "g2", status: "published", notification: { state: "no_email", times_sent: 0 } }),
    gallery({ id: "g3", status: "published", notification: { state: "queued", held_for_quiet_hours: true, times_sent: 0 } })]);
  const cards = ["g1", "g2", "g3"].map((id) => q(`photo-gallery-${id}`));
  expect(cards[0].textContent).toMatch(/has not been emailed/);
  expect(cards[1].textContent).toMatch(/no email address on file/);
  expect(cards[1].querySelector('[data-testid="photo-gallery-notify"]')).toBeNull();
  expect(cards[2].textContent).toMatch(/waiting for Quiet Hours/);
  await act(async () => { cards[0].querySelector('[data-testid="photo-gallery-notify"]').click(); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/notify", { resend: false }]]);
  expect(toast.success).toHaveBeenCalledWith("The email is waiting to send.");
});

test("a refusal is shown in the server's words and the session is read again", async () => {
  api.post.mockRejectedValue({ response: { data: { detail: "The email could not be sent or saved to send later. The gallery is still published." } } });
  const onReload = await staff([gallery()]);
  await click("photo-gallery-deliver");
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/still published/));
  expect(toast.success).not.toHaveBeenCalled();
  expect(onReload).toHaveBeenCalledTimes(1);
});

test("without the galleries permission there is no link, no PIN and no button", async () => {
  await mount(<StudioGalleries session={sessionWith([{ id: "g1", title: "Bella's photos", status: "published", expired: false, client_id: "c1",
    notification: { state: "sent", sent_at: "2031-05-06T15:00:00Z", times_sent: 1 } }])} bookingId="b-1" canEdit={false} />);
  expect(q("photo-session-galleries").textContent).toMatch(/Bella's photos/);
  expect(q("photo-session-galleries").textContent).not.toMatch(/PIN/);
  ["photo-gallery-preview", "photo-gallery-add", "photo-gallery-unpublish", "photo-gallery-resend", "photo-gallery-edit", "photo-gallery-remove"]
    .forEach((id) => expect(q(id)).toBeNull());
  expect(host.querySelector("a")).toBeNull();
});

test("adding needs the link, and a shared session asks whose gallery it is", async () => {
  api.post.mockResolvedValue({ data: gallery() });
  await staff([], { clients: [{ client_id: "c1", client_name: "Ann Lee" }, { client_id: "c2", client_name: "Bob Ray" }] });
  await click("photo-gallery-add");
  await act(async () => { q("photo-gallery-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(api.post).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Paste the gallery's link/));

  await type("photo-gallery-link", ` ${LINK} `);
  await type("photo-gallery-pin", "7731");
  await act(async () => {
    const pick = q("photo-gallery-client");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(pick, "c2");
    pick.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => { q("photo-gallery-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
  expect(api.post.mock.calls).toEqual([["/admin/photography/sessions/b-1/galleries",
    { gallery_link: LINK, gallery_pin: "7731", expires_on: null, cover_image: null, client_id: "c2" }]]);
  expect(q("photo-gallery-form")).toBeNull();
});

test("editing sends only what changed; unpublish and remove ask first", async () => {
  api.put.mockResolvedValue({ data: gallery() });
  api.post.mockResolvedValue({ data: gallery() });
  api.delete.mockResolvedValue({ data: { ok: true } });
  await staff([gallery({ status: "published", notification: { state: "sent", times_sent: 1 } })]);
  await click("photo-gallery-edit");
  expect(q("photo-gallery-link").value).toBe(LINK);
  await type("photo-gallery-expires", "2031-08-31");
  await act(async () => { q("photo-gallery-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
  expect(api.put.mock.calls).toEqual([["/admin/photography/galleries/g1", { expires_on: "2031-08-31" }]]);

  await click("photo-gallery-unpublish");
  await click("photo-gallery-remove");
  expect(mockConfirm).toHaveBeenCalledTimes(2);
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/unpublish"]]);
  expect(api.delete.mock.calls).toEqual([["/admin/photography/galleries/g1"]]);
});

// ---------------------------------------------------------------- the client

const mine = (over = {}) => ({ id: "g1", title: "Bella's photos", session_name: "Standard Studio Portrait", session_date: "2031-05-05",
  pets: ["Bella", "Arlo"], status: "ready", expires_on: "2031-06-30", cover_image: null, url: LINK, gallery_pin: "7731", ...over });

test("a client sees their galleries and opens one on Pixieset in a new tab", async () => {
  api.get.mockResolvedValue({ data: { galleries: [mine(), mine({ id: "g2", title: "Old proofs", status: "expired", url: null, gallery_pin: "" })] } });
  await mount(<MyPhotoGalleries />);
  expect(api.get.mock.calls).toEqual([["/portal/photography/galleries"]]);
  const ready = q("my-gallery-g1");
  const open = ready.querySelector('[data-testid="my-gallery-open"]');
  expect(open.getAttribute("href")).toBe(LINK);
  expect(open.getAttribute("target")).toBe("_blank");
  expect(open.getAttribute("rel")).toContain("noopener");
  expect(open.textContent).toMatch(/View Gallery & Shop/);
  expect(ready.textContent).toMatch(/Bella and Arlo/);
  expect(ready.textContent).toMatch(/Ready to view/);
  expect(ready.querySelector('[data-testid="my-gallery-pin"]').textContent).toMatch(/7731/);
  const closed = q("my-gallery-g2");
  expect(closed.querySelector("a")).toBeNull();
  expect(closed.textContent).toMatch(/Closed/);
  expect(closed.textContent).not.toMatch(/PIN/);
  expect(document.querySelector("iframe")).toBeNull();
});

test("a gallery's button says which gallery site it opens: ShootProof, or Pixieset for one delivered before the move", async () => {
  api.get.mockResolvedValue({ data: { galleries: [mine({ id: "new", provider_label: "ShootProof" }), mine({ id: "old", provider_label: "Pixieset" }), mine({ id: "bare" })] } });
  await mount(<MyPhotoGalleries />);
  expect(q("my-gallery-new").textContent).toMatch(/Opens ShootProof in a new tab/);
  expect(q("my-gallery-old").textContent).toMatch(/Opens Pixieset in a new tab/);
  expect(q("my-gallery-bare").textContent).toMatch(/Opens your gallery in a new tab/);   // an older answer that names no site
});

test("no galleries shows nothing; a failed load says so instead of looking empty", async () => {
  api.get.mockResolvedValue({ data: { galleries: [] } });
  await mount(<MyPhotoGalleries />);
  expect(host.textContent).toBe("");
  act(() => root.unmount()); host.remove();
  api.get.mockRejectedValue(new Error("offline"));
  await mount(<MyPhotoGalleries />);
  expect(q("my-galleries-error").textContent).toMatch(/couldn't load your photo galleries/);
  expect(petsInWords(["Bella"])).toBe("Bella");
  expect(petsInWords(["A", "B", "C"])).toBe("A, B and C");
});

/* ── A gallery the app makes in ShootProof (connected, and a studio chosen) ── */

const READY = { ready: true, for_sale: true, price_sheet_name: "Studio Portraits" };
const MADE = { status: "inactive", for_sale: true, price_sheet_name: "Studio Portraits", admin_url: "https://studio.shootproof.com/v2/500/gallery/9002" };
const made = (props = {}, galleries = []) => {
  const onReload = jest.fn(async () => {});
  return mount(<StudioGalleries session={{ ...sessionWith(galleries, props.clients), shootproof: props.shootproof === undefined ? READY : props.shootproof }}
                                bookingId="b-1" canEdit closed={false} onReload={onReload} />).then(() => onReload);
};

test("without ShootProof connected there is no Create button and adding is still by pasting a link", async () => {
  await made({ shootproof: { ready: false, for_sale: false, price_sheet_name: "" } });
  expect(q("photo-gallery-make")).toBeNull();
  expect(q("photo-gallery-add").textContent).toMatch(/Add a gallery/);
  expect(q("photo-session-galleries").textContent).toMatch(/add the gallery's link here/);
});

test("Create ShootProof gallery says what will happen, asks first, and is one request", async () => {
  api.post.mockResolvedValue({ data: { ...gallery({ shootproof: MADE }), made: { again: false, for_sale: true, price_sheet: "Studio Portraits" } } });
  const onReload = await made();
  expect(q("photo-gallery-make").textContent).toMatch(/Create ShootProof gallery/);
  expect(q("photo-gallery-add").textContent).toMatch(/Paste a link instead/);
  expect(q("photo-session-galleries").textContent).toMatch(/Create one in ShootProof, upload the photos there, then deliver it here/);

  mockConfirm.mockImplementationOnce(async () => false);          // "Cancel": nothing is made
  await click("photo-gallery-make");
  expect(api.post).not.toHaveBeenCalled();
  const asked = mockConfirm.mock.calls[0][0];
  expect(asked.title).toBe("Make a ShootProof gallery for Sarah Jones?");
  expect(asked.body).toMatch(/for sale with your "Studio Portraits" price sheet/);
  expect(asked.body).toMatch(/stays switched off, and Sarah Jones is told nothing, until you deliver it here/);

  await click("photo-gallery-make");
  expect(api.post.mock.calls).toEqual([["/admin/photography/sessions/b-1/galleries/shootproof", {}]]);
  expect(onReload).toHaveBeenCalledTimes(1);
  expect(toast.success).toHaveBeenCalledWith("Gallery made in ShootProof. Upload the photos there, then deliver it here.");
});

test("with no price sheet chosen it says the gallery will be for viewing only, and a repeat press says it was already made", async () => {
  api.post.mockResolvedValue({ data: { ...gallery({ shootproof: { ...MADE, for_sale: false } }), made: { again: true, for_sale: false } } });
  await made({ shootproof: { ready: true, for_sale: false, price_sheet_name: "" } });
  await click("photo-gallery-make");
  expect(mockConfirm.mock.calls[0][0].body).toMatch(/No price sheet is chosen in Settings, so it will be for viewing only/);
  expect(toast.success).toHaveBeenCalledWith("That gallery was already made. It is in the list below.");
});

test("on a shared session it asks whose gallery it is and sends that customer", async () => {
  api.post.mockResolvedValue({ data: { ...gallery({ shootproof: MADE, client_id: "c2" }), made: { again: false } } });
  await made({ clients: [{ client_id: "c1", client_name: "Sarah Jones" }, { client_id: "c2", client_name: "Tom Reed" }] });
  await click("photo-gallery-make");
  expect(mockConfirm).not.toHaveBeenCalled();                     // first: who is it for
  expect(q("photo-gallery-make")).toBeNull();
  const pick = q("photo-gallery-make-client");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(pick, "c2");
    pick.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("photo-gallery-make-go");
  expect(mockConfirm.mock.calls[0][0].title).toBe("Make a ShootProof gallery for Tom Reed?");
  expect(api.post.mock.calls).toEqual([["/admin/photography/sessions/b-1/galleries/shootproof", { client_id: "c2" }]]);
  expect(q("photo-gallery-make-for")).toBeNull();                 // the question closes once it is made
});

test("ShootProof's refusal is shown in its own words and nothing looks made", async () => {
  api.post.mockRejectedValue({ response: { data: { detail: "The gallery wasn't made. ShootProof answered with error 400." } } });
  await made();
  await click("photo-gallery-make");
  expect(toast.error).toHaveBeenCalledWith("The gallery wasn't made. ShootProof answered with error 400.");
  expect(toast.success).not.toHaveBeenCalled();
});

test("a gallery made in ShootProof says where it stands there and links to its upload page", async () => {
  await made({}, [gallery({ url: "https://sithappens.shootproof.com/gallery/9002/", shootproof: MADE })]);
  expect(q("photo-gallery-shootproof").textContent).toMatch(/Made in ShootProof · switched off there until you deliver it · for sale with "Studio Portraits"/);
  const upload = q("photo-gallery-upload");
  expect(upload.getAttribute("href")).toBe(MADE.admin_url);
  expect(upload.getAttribute("target")).toBe("_blank");
  expect(upload.getAttribute("rel")).toContain("noopener");
  expect(q("photo-gallery-deliver")).not.toBeNull();              // delivering is the same button as any gallery
  expect(q("photo-gallery-make").textContent).toMatch(/Create another ShootProof gallery/);   // still possible, no longer the loud button
  expect(q("photo-gallery-make").tagName).toBe("BUTTON");
});

test("a pasted gallery has no ShootProof line and no upload link", async () => {
  await made({}, [gallery({ shootproof: null })]);
  expect(q("photo-gallery-shootproof")).toBeNull();
  expect(q("photo-gallery-upload")).toBeNull();
});

test("a gallery made in ShootProof can take its cover picture from there; a pasted one can't", async () => {
  api.post.mockResolvedValue({ data: gallery({ shootproof: MADE, cover_image: "data:image/jpeg;base64,AAAA" }) });
  const onReload = await made({}, [gallery({ shootproof: MADE })]);
  expect(q("photo-gallery-cover-sync").textContent).toMatch(/Get cover from ShootProof/);
  await click("photo-gallery-cover-sync");
  expect(api.post.mock.calls).toEqual([["/admin/photography/galleries/g1/cover/shootproof"]]);
  expect(onReload).toHaveBeenCalledTimes(1);
  expect(toast.success).toHaveBeenCalledWith("Cover picture taken from ShootProof.");
  act(() => root.unmount()); host.remove();

  await made({}, [gallery({ shootproof: MADE, cover_image: "data:image/jpeg;base64,AAAA" })]);
  expect(q("photo-gallery-cover-sync").textContent).toMatch(/Update cover from ShootProof/);
  act(() => root.unmount()); host.remove();

  await made({}, [gallery({ shootproof: null })]);
  expect(q("photo-gallery-cover-sync")).toBeNull();
});

test("no photos in ShootProof yet: the cover button says so in the server's words", async () => {
  api.post.mockRejectedValue({ response: { data: { detail: "This gallery has no photos in ShootProof yet, so there is no cover picture to use." } } });
  await made({}, [gallery({ shootproof: MADE })]);
  await click("photo-gallery-cover-sync");
  expect(toast.error).toHaveBeenCalledWith("This gallery has no photos in ShootProof yet, so there is no cover picture to use.");
});
