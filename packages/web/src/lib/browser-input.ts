/** How keys pressed over the Browser panel reach the page, and how its address is shown. */
import type { BrowserActionBody } from "@harness-studio/shared";

/** What a key does on the page; null for one that is the user's own (a modifier, a dead key, Ctrl+C or Ctrl+V). */
export function keyAction(event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; nativeEvent?: { isComposing?: boolean } }): BrowserActionBody | null {
  const { key } = event;
  if (event.nativeEvent?.isComposing === true || /^(?:Dead|Process|Unidentified|Shift|Control|Alt|AltGraph|Meta|CapsLock|NumLock|ScrollLock|Compose|ContextMenu|PrintScreen|F\d+)$/.test(key)) return null;
  const command = event.ctrlKey || event.metaKey;
  // AltGr, which types @ or € on many keyboards, arrives as Ctrl+Alt.
  if (key.length === 1 && (!command || (event.ctrlKey && event.altKey))) return { action: "type", text: key };
  if (command) return /^[azy]$/i.test(key) || /^(?:Arrow\w+|Home|End|Backspace|Delete)$/.test(key) ? { action: "press", key: "Control+" + (event.shiftKey ? "Shift+" : "") + (key.length === 1 ? key.toLowerCase() : key) } : null;
  return { action: "press", key: (event.altKey ? "Alt+" : "") + (event.shiftKey ? "Shift+" : "") + key };
}

/** What the address bar shows: the words, for Harness-Studio's own results page. */
export function shownAddress(url: string): string {
  return /^http:\/\/127\.0\.0\.1:\d+\/search-[0-9a-f]{24}\//.test(url) ? (new URL(url).searchParams.get("q") ?? "") : url;
}
