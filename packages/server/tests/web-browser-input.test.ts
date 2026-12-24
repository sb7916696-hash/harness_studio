/** Which keys pressed over the Browser panel go to the page (web/src/lib/browser-input.ts). */
import { expect, it } from "vitest";
import { keyAction, shownAddress } from "../../web/src/lib/browser-input.js";

const press = (key: string, held: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = {}) => keyAction({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...held });

it("types letters, and presses the other keys", () => {
  expect(press("a")).toEqual({ action: "type", text: "a" });
  expect(press("A", { shiftKey: true })).toEqual({ action: "type", text: "A" });
  expect(press("@", { ctrlKey: true, altKey: true })).toEqual({ action: "type", text: "@" });
  expect(press("Enter")).toEqual({ action: "press", key: "Enter" });
  expect(press("Tab", { shiftKey: true })).toEqual({ action: "press", key: "Shift+Tab" });
  expect(press("a", { ctrlKey: true })).toEqual({ action: "press", key: "Control+a" });
});

it("leaves the user's own keys alone", () => {
  for (const key of ["Shift", "Control", "AltGraph", "Dead", "Process", "Unidentified", "F5"]) expect(press(key), key).toBeNull();
  for (const key of ["c", "v", "l", "r"]) expect(press(key, { ctrlKey: true }), key).toBeNull();
});

it("shows the words for the results page, and any other address as it is", () => {
  expect(shownAddress("http://127.0.0.1:5123/search-0123456789abcdef01234567/?q=center%20a%20div")).toBe("center a div");
  expect(shownAddress("http://127.0.0.1:5123/")).toBe("http://127.0.0.1:5123/");
});
