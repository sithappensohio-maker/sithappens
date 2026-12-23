/**
 * Theme Studio focus picker: clicking a spot on a cropped slot's picture
 * stores that spot (in percent), the app turns it into the image layer's
 * background-position, and only the slots the app crops get a picker.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import ThemeAssetSlot from "./ThemeAssetSlot";
import { THEME_ASSET_SLOT_CONFIG, themeAssetFocusPosition } from "../../lib/theme";

jest.mock("../../lib/api", () => ({ api: { post: jest.fn(), delete: jest.fn() }, API_BASE: "/api" }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

global.IS_REACT_ACT_ENVIRONMENT = true;
let container; let root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const render = (el) => act(() => { root.render(el); });
const byTestId = (id) => container.querySelector(`[data-testid="${id}"]`);
const click = (el, init = {}) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, ...init })); });
const key = (el, k) => act(() => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });

const baseProps = {
  slotKey: "heroBackground", label: "Hero Background Image", hint: "2400 × 500px",
  accept: "image/jpeg,image/png", previewSize: "pdp", assetId: "asset-1", onChange: () => {},
};

test("exactly the slots the app shows with background-size: cover are focusable", () => {
  const focusable = Object.entries(THEME_ASSET_SLOT_CONFIG).filter(([, c]) => c.focus).map(([k]) => k).sort();
  expect(focusable).toEqual(
    ["dashboardCardOverlay", "eventBanner", "heroBackground", "loginBackground", "sectionHeaderBackground"],
  );
});

test("themeAssetFocusPosition rounds, clamps and rejects junk", () => {
  expect(themeAssetFocusPosition({ x: 40, y: 65 })).toBe("40% 65%");
  expect(themeAssetFocusPosition({ x: 120.4, y: -3 })).toBe("100% 0%");
  expect(themeAssetFocusPosition(null)).toBeNull();
  expect(themeAssetFocusPosition({ x: "a", y: 2 })).toBeNull();
});

test("clicking the picture sets the focus point where it was clicked", () => {
  const onFocusChange = jest.fn();
  render(<ThemeAssetSlot {...baseProps} focusable focus={null} onFocusChange={onFocusChange} />);
  const picker = byTestId("theme-asset-slot-heroBackground-focus");
  picker.getBoundingClientRect = () => ({ left: 100, top: 50, width: 400, height: 100 });
  click(picker, { clientX: 200, clientY: 120 });
  expect(onFocusChange).toHaveBeenCalledWith({ x: 25, y: 70 });
});

test("arrow keys nudge the point and Reset focus clears it", () => {
  const onFocusChange = jest.fn();
  render(<ThemeAssetSlot {...baseProps} focusable focus={{ x: 50, y: 98 }} onFocusChange={onFocusChange} />);
  const picker = byTestId("theme-asset-slot-heroBackground-focus");
  key(picker, "ArrowLeft");
  expect(onFocusChange).toHaveBeenLastCalledWith({ x: 45, y: 98 });
  key(picker, "ArrowDown");
  expect(onFocusChange).toHaveBeenLastCalledWith({ x: 50, y: 100 });
  click(byTestId("theme-asset-slot-heroBackground-focus-reset"));
  expect(onFocusChange).toHaveBeenLastCalledWith(null);
});

test("no picker on slots that are shown whole, or before a picture is uploaded", () => {
  render(<ThemeAssetSlot {...baseProps} slotKey="cornerSticker" focusable={false} onFocusChange={() => {}} />);
  expect(byTestId("theme-asset-slot-cornerSticker-focus")).toBeNull();
  expect(byTestId("theme-asset-slot-cornerSticker")).not.toBeNull();
  render(<ThemeAssetSlot {...baseProps} assetId={null} focusable onFocusChange={() => {}} />);
  expect(byTestId("theme-asset-slot-heroBackground-focus")).toBeNull();
});
