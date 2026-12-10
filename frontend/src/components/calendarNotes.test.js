/* Calendar notes: the cards for closed days, events, Photo Specials, bills, pay days and reminders,
 * the Day Roster list, and the reminders form. Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { DayNotes, RemindersModal, noteEvents, repeatText } from "./CalendarNotes";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
  formatErr: (e) => e?.response?.data?.detail || String(e || ""),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
const mockConfirm = jest.fn(async () => true);
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => mockConfirm }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const CINTAS = { id: "r1", title: "Cintas delivery", date: "2027-01-12", repeat: "monthly_weekday", until: null, notes: "back door" };
const NOTES = [
  { id: "closed:2027-01-01", kind: "closed", date: "2027-01-01", title: "Closed" },
  { id: "event:e1:2027-01-01", kind: "event", date: "2027-01-01", title: "Howl-o-ween (draft)", event_id: "e1", when: "Starts 7:00 PM", location: "The Barn" },
  { id: "photo_special:p1:2027-01-01", kind: "photo_special", date: "2027-01-01", title: "Santa Paws", photo_special_id: "p1", when: "4:00 PM – 7:00 PM", location: "Studio" },
  { id: "bill:b1:2027-01-01", kind: "bill", date: "2027-01-01", title: "Bill: Rent", amount: 450, payee: "Keith", overdue: false },
  { id: "payday:2027-01-08", kind: "payday", date: "2027-01-08", title: "Pay day" },
  { id: "reminder:r1:2027-01-12", kind: "reminder", date: "2027-01-12", title: "Cintas delivery", notes: "back door", reminder_id: "r1", repeat: "monthly_weekday" },
];

let container; let root; let rows;
beforeEach(() => {
  jest.clearAllMocks();
  rows = [CINTAS];
  api.get.mockImplementation(async () => ({ data: { reminders: rows } }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const byTestId = (id) => container.querySelector(`[data-testid="${id}"]`);
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const click = async (el) => { await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); }); await flush(); };
const setValue = async (el, value) => {
  const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  await act(async () => { el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); });
};
const changed = jest.fn();
const mount = async (open) => {
  await act(async () => { root.render(<RemindersModal open={open} onClose={() => {}} onChanged={changed} />); });
  await flush();
};

test("notes become all-day cards that can't be dragged and carry the note", () => {
  const cards = noteEvents(NOTES);
  expect(cards.map((c) => c.title)).toEqual(["Closed", "Howl-o-ween (draft)", "Santa Paws", "Bill: Rent $450.00", "Pay day", "Cintas delivery"]);
  expect(cards.every((c) => c.allDay === true && c.editable === false && c.id.startsWith("note:"))).toBe(true);
  expect(cards[3].extendedProps.note.kind).toBe("bill");
  expect(new Set(cards.map((c) => c.borderColor)).size).toBe(6);   // each kind has its own colour
  expect(noteEvents(undefined)).toEqual([]);
});

test("a repeat is described from its first date", () => {
  expect(repeatText("monthly_weekday", "2027-01-12")).toBe("Every month on the 2nd Tuesday");
  expect(repeatText("monthly_weekday", "2027-01-29")).toBe("Every month on the last Friday");
  expect(repeatText("every_4_weeks", "2027-01-12")).toBe("Every 4 weeks on Tuesday");
  expect(repeatText("monthly", "2027-01-12")).toBe("Every month on day 12");
  expect(repeatText("none", "2027-01-12")).toBe("Just this once");
  expect(repeatText("weekly", "")).toBe("Every week");
});

test("the day roster lists the day's notes and only a reminder can be edited", async () => {
  const edit = jest.fn();
  await act(async () => { root.render(<DayNotes items={NOTES} onEditReminder={edit} />); });
  expect(byTestId("day-note-closed").textContent).toContain("Settings → Hours");
  expect(byTestId("day-note-photo_special").textContent).toContain("Santa Paws4:00 PM – 7:00 PM · Studio · Manage it in Schedule → Photo Specials.");
  expect(byTestId("day-note-event").textContent).toContain("Howl-o-ween (draft)Starts 7:00 PM · The Barn · Manage it in Schedule → Events.");
  expect(byTestId("day-note-bill").textContent).toContain("Bill: Rent $450.00");
  expect(byTestId("day-note-bill").textContent).toContain("Paid to Keith");
  expect(byTestId("day-note-reminder").textContent).toContain("Every month on the 2nd Tuesday · back door");
  expect(container.querySelectorAll("button").length).toBe(1);
  await click(byTestId("day-note-edit-r1"));
  expect(edit).toHaveBeenCalledWith("r1");
});

test("no notes on a day draws nothing", async () => {
  await act(async () => { root.render(<DayNotes items={[]} onEditReminder={() => {}} />); });
  expect(container.innerHTML).toBe("");
});

test("adding a reminder from a day starts on that day and posts what was typed", async () => {
  api.post.mockResolvedValue({ data: {} });
  await mount({ date: "2027-02-09" });
  expect(byTestId("reminder-date").value).toBe("2027-02-09");
  expect(byTestId("reminder-save").disabled).toBe(true);          // it needs a name
  expect(byTestId("reminder-until")).toBeNull();                   // a one-time reminder has no end date
  await setValue(byTestId("reminder-title"), "Fire inspection");
  await setValue(byTestId("reminder-repeat"), "yearly");
  expect(byTestId("reminder-repeat-text").textContent).toBe("Every year on this date");
  await click(byTestId("reminder-save"));
  expect(api.post).toHaveBeenCalledWith("/admin/calendar/reminders", {
    title: "Fire inspection", date: "2027-02-09", repeat: "yearly", until: null, notes: "",
  });
  expect(byTestId("reminder-form")).toBeNull();
  expect(changed).toHaveBeenCalledTimes(1);                        // the calendar re-reads its notes
});

test("an end date before the first date can't be saved", async () => {
  await mount({ date: "2027-02-09" });
  await setValue(byTestId("reminder-title"), "Cintas");
  await setValue(byTestId("reminder-repeat"), "weekly");
  await setValue(byTestId("reminder-until"), "2027-02-01");
  expect(byTestId("reminder-save").disabled).toBe(true);
  await setValue(byTestId("reminder-until"), "2027-06-01");
  expect(byTestId("reminder-save").disabled).toBe(false);
});

test("opening a reminder from the calendar edits that one", async () => {
  api.put.mockResolvedValue({ data: {} });
  await mount({ reminderId: "r1" });
  expect(byTestId("reminder-title").value).toBe("Cintas delivery");
  expect(byTestId("reminder-repeat-text").textContent).toBe("Every month on the 2nd Tuesday");
  await setValue(byTestId("reminder-notes"), "front door now");
  await click(byTestId("reminder-save"));
  expect(api.put).toHaveBeenCalledWith("/admin/calendar/reminders/r1", {
    title: "Cintas delivery", date: "2027-01-12", repeat: "monthly_weekday", until: null, notes: "front door now",
  });
});

test("deleting asks first and says a repeating one comes off every day", async () => {
  api.delete.mockResolvedValue({ data: { ok: true } });
  await mount({});
  expect(byTestId("reminder-form")).toBeNull();                    // just the list
  await click(byTestId("reminder-delete-r1"));
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("every day it repeats on") }));
  expect(api.delete).toHaveBeenCalledWith("/admin/calendar/reminders/r1");
  expect(changed).toHaveBeenCalledTimes(1);
});

test("a refused save keeps the form open and says why", async () => {
  api.post.mockRejectedValue({ response: { status: 422, data: { detail: "Give the reminder a name." } } });
  await mount({ date: "2027-02-09" });
  await setValue(byTestId("reminder-title"), "x");
  await click(byTestId("reminder-save"));
  expect(byTestId("reminders-error").textContent).toContain("Give the reminder a name.");
  expect(byTestId("reminder-form")).not.toBeNull();
  expect(changed).not.toHaveBeenCalled();
});
