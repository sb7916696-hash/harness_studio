/**
 * The scripts that run INSIDE the page for element selection.
 *
 * `buildSelectionScript(x, y)` finds the element under a viewport point, and looks through what ordinary DOM walking cannot:
 *   - open shadow roots (`el.shadowRoot`), repeatedly, so a button inside a component inside a component is found;
 *   - same-origin iframes (`iframe.contentDocument`), with the point translated into the frame's own coordinates.
 * It does NOT cheat past the browser's own rules:
 *   - closed shadow roots are invisible to page script, so the host element is what gets selected;
 *   - a cross-origin (or sandboxed, opaque-origin) iframe has no readable document: the iframe element itself is selected and the
 *     result says `frame.crossOrigin = true` with a note. Nothing about the frame's contents is invented.
 *
 * Alongside the element it reads (all bounded, all read-only): the ancestor chain, a siblings summary, the computed styles that matter,
 * the CSS rules that match (from readable style sheets; unreadable ones are counted), and the role and accessible name. It never reads
 * cookies, storage or field values. The server redacts the result again (selection-payload.ts) before anything leaves the process.
 *
 * `buildMaskScript` / `UNMASK_SCRIPT` temporarily blank typed values and secret-looking text so the element picture cannot show them.
 */
import { PAGE_MASK_SOURCE, PAGE_SENSITIVE_ATTR_SOURCE } from "./selection-payload.js";

export const OUTLINE_ID = "__vel_selection_outline__";
export const MAX_ANCESTORS = 6;

/**
 * The page-side code uses String.raw so regex backslashes are written once. It contains no template placeholders except the
 * two JSON values spliced in below.
 */
export function buildSelectionScript(x: number, y: number): string {
  return String.raw`(() => {
  const x = ${JSON.stringify(x)};
  const y = ${JSON.stringify(y)};
  const MAX_ANCESTORS = ${JSON.stringify(MAX_ANCESTORS)};
  const element0 = document.elementFromPoint(x, y);
  if (element0 === null) return null;
  const SENSITIVE = new RegExp(${JSON.stringify(PAGE_SENSITIVE_ATTR_SOURCE)}, "i");
  const cap = (value, max) => String(value).length > max ? String(value).slice(0, max) : String(value);
  const escapeIdent = (value) => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => "\\" + character);
  };
  const escapeValue = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  /* ---- find the element: through open shadow roots and same-origin iframes ---- */
  const chain = [];
  const hosts = [];
  const frames = [];
  let root = document;
  let offX = 0;
  let offY = 0;
  let lx = x;
  let ly = y;
  let element = element0;
  let crossOrigin = null;
  let depth = 0;

  const selectorFor = (scope, node) => {
    const unique = (selector) => {
      try { return scope.querySelectorAll(selector).length === 1; } catch (e) { return false; }
    };
    const id = node.getAttribute("id");
    if (id !== null && id.trim() !== "") {
      const candidate = "#" + escapeIdent(id);
      if (unique(candidate)) return candidate;
    }
    for (const attribute of ["data-testid", "data-test", "name", "aria-label"]) {
      const value = node.getAttribute(attribute);
      if (value !== null && value.trim() !== "") {
        const candidate = node.tagName.toLowerCase() + "[" + attribute + '="' + escapeValue(value) + '"]';
        if (unique(candidate)) return candidate;
      }
    }
    const parts = [];
    let current = node;
    while (current !== null && current.nodeType === 1 && current.tagName !== "HTML") {
      let part = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (parent !== null) {
        const same = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(current) + 1) + ")";
      }
      parts.unshift(part);
      const candidate = parts.join(" > ");
      if (unique(candidate)) return candidate;
      current = parent;
    }
    return parts.length > 0 ? parts.join(" > ") : node.tagName.toLowerCase();
  };

  const originOf = (frame) => {
    try {
      const src = frame.getAttribute("src");
      if (src !== null && src !== "") return new URL(src, location.href).origin;
    } catch (e) { /* fall through */ }
    return null;
  };

  for (let guard = 0; guard < 16; guard++) {
    if (element.shadowRoot) {
      const inner = element.shadowRoot.elementFromPoint(lx, ly);
      if (inner !== null && inner !== element) {
        chain.push(selectorFor(root, element));
        hosts.push(chain[chain.length - 1]);
        root = element.shadowRoot;
        element = inner;
        continue;
      }
    }
    if (element.tagName === "IFRAME" || element.tagName === "FRAME") {
      let childDoc = null;
      try { childDoc = element.contentDocument; } catch (e) { childDoc = null; }
      if (childDoc === null || childDoc === undefined) {
        const origin = originOf(element);
        crossOrigin = {
          origin: origin,
          note: "This frame is cross-origin" + (origin === null ? " or sandboxed" : " (" + origin + ")") + ", so the browser does not let the page or this tool read inside it. Only the iframe element itself is described; nothing about its contents is known.",
        };
        break;
      }
      const box = element.getBoundingClientRect();
      const nx = lx - box.left - element.clientLeft;
      const ny = ly - box.top - element.clientTop;
      const inner = childDoc.elementFromPoint(nx, ny);
      if (inner === null) break;
      const frameSelector = selectorFor(root, element);
      chain.push(frameSelector);
      frames.push(frameSelector);
      offX += box.left + element.clientLeft;
      offY += box.top + element.clientTop;
      root = childDoc;
      lx = nx;
      ly = ny;
      element = inner;
      depth++;
      continue;
    }
    break;
  }
  const ownRoot = root;
  chain.push(selectorFor(ownRoot, element));
  const selector = cap(chain.join(" >>> "), 500);
  const ownerDoc = element.ownerDocument;
  const view = ownerDoc.defaultView;

  /* ---- geometry in the top page's viewport, then the outline the next screenshot shows ---- */
  const box = element.getBoundingClientRect();
  const rect = { x: box.left + offX, y: box.top + offY, width: box.width, height: box.height };
  const previous = document.getElementById("${OUTLINE_ID}");
  if (previous !== null) previous.remove();
  const outline = document.createElement("div");
  outline.id = "${OUTLINE_ID}";
  outline.style.position = "absolute";
  outline.style.left = (rect.x + window.scrollX) + "px";
  outline.style.top = (rect.y + window.scrollY) + "px";
  outline.style.width = rect.width + "px";
  outline.style.height = rect.height + "px";
  outline.style.border = "2px solid #f59e0b";
  outline.style.background = "rgba(245, 158, 11, 0.14)";
  outline.style.boxShadow = "0 0 0 1px rgba(0, 0, 0, 0.35)";
  outline.style.boxSizing = "border-box";
  outline.style.pointerEvents = "none";
  outline.style.zIndex = "2147483647";
  document.documentElement.appendChild(outline);

  /* ---- styles that matter ---- */
  const style = view.getComputedStyle(element);
  const ALWAYS = ["display", "position", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "lineHeight", "borderRadius"];
  const SOMETIMES = [
    "top", "right", "bottom", "left", "zIndex", "float", "overflow", "overflowX", "overflowY", "visibility", "opacity",
    "flexDirection", "flexWrap", "justifyContent", "alignItems", "gap", "gridTemplateColumns", "gridTemplateRows",
    "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight",
    "margin", "padding", "border", "borderColor", "boxShadow",
    "letterSpacing", "textAlign", "textDecorationLine", "textTransform", "whiteSpace", "cursor", "transform",
  ];
  const DEFAULTISH = new Set(["none", "normal", "auto", "0px", "visible", "static", "start", "stretch", "0", "1", "baseline", "default", "row", "nowrap", "left", "rgba(0, 0, 0, 0)"]);
  const pick = (computed, always, sometimes, max) => {
    const out = {};
    for (const name of always) out[name] = cap(computed[name], 200);
    for (const name of sometimes) {
      if (Object.keys(out).length >= max) break;
      const value = computed[name];
      if (value === undefined || value === "" || DEFAULTISH.has(value)) continue;
      out[name] = cap(value, 200);
    }
    return out;
  };
  const styles = pick(style, ALWAYS, SOMETIMES, 36);

  /* ---- role and accessible name (an approximation of the accessibility tree: no field values are ever used) ---- */
  const implicitRole = (node) => {
    const tag = node.tagName.toLowerCase();
    if (tag === "a" || tag === "area") return node.hasAttribute("href") ? "link" : null;
    if (tag === "button") return "button";
    if (tag === "input") {
      const type = (node.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return "searchbox";
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      if (type === "hidden") return null;
      return "textbox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "select") return node.multiple || node.size > 1 ? "listbox" : "combobox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return node.getAttribute("alt") === "" ? "presentation" : "img";
    const map = { nav: "navigation", main: "main", form: "form", ul: "list", ol: "list", li: "listitem", table: "table", dialog: "dialog", summary: "button", aside: "complementary", footer: "contentinfo", header: "banner", section: "region", article: "article", progress: "progressbar", output: "status" };
    return map[tag] || null;
  };
  const textFrom = (node) => cap((node.innerText || node.textContent || "").replace(/\s+/g, " ").trim(), 150);
  const nameOf = (node) => {
    const labelledby = node.getAttribute("aria-labelledby");
    if (labelledby) {
      const scope = node.getRootNode();
      const parts = labelledby.split(/\s+/).map((id) => { const target = scope.getElementById ? scope.getElementById(id) : null; return target ? textFrom(target) : ""; }).filter(Boolean);
      if (parts.length > 0) return cap(parts.join(" "), 300);
    }
    const aria = node.getAttribute("aria-label");
    if (aria && aria.trim() !== "") return cap(aria.trim(), 300);
    const tag = node.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const type = (node.getAttribute("type") || "text").toLowerCase();
      if (node.labels && node.labels.length > 0) return cap(Array.from(node.labels).map(textFrom).join(" "), 300);
      if (type === "submit" || type === "button" || type === "reset") return cap(node.getAttribute("value") || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : ""), 300) || null;
      const placeholder = node.getAttribute("placeholder");
      if (placeholder) return cap(placeholder, 300);
    }
    if (tag === "img" || (tag === "input" && node.getAttribute("type") === "image")) {
      const alt = node.getAttribute("alt");
      if (alt) return cap(alt, 300);
    }
    const fromContent = ["a", "button", "summary", "label", "legend", "caption", "td", "th", "li", "option"].includes(tag) || /^h[1-6]$/.test(tag) || ["button", "link", "heading", "tab", "menuitem", "option", "checkbox", "radio", "switch"].includes(node.getAttribute("role") || "");
    if (fromContent) { const text = textFrom(node); if (text !== "") return text; }
    const title = node.getAttribute("title");
    if (title) return cap(title, 300);
    return null;
  };
  const explicitRole = element.getAttribute("role");
  const a11y = { role: explicitRole ? cap(explicitRole.split(/\s+/)[0], 60) : implicitRole(element), name: nameOf(element) };

  /* ---- ancestors: a bounded chain, crossing shadow and frame boundaries ---- */
  const parentOf = (node) => {
    if (node.parentElement) return node.parentElement;
    const rootNode = node.getRootNode();
    if (rootNode && rootNode.host) return rootNode.host;
    const win = node.ownerDocument.defaultView;
    try { if (win && win.frameElement) return win.frameElement; } catch (e) { /* cross-origin parent */ }
    return null;
  };
  const ANCESTOR_STYLES = ["display", "position", "overflow", "flexDirection", "justifyContent", "alignItems", "gap", "gridTemplateColumns", "width", "height", "margin", "padding", "backgroundColor"];
  const ancestors = [];
  for (let node = parentOf(element); node !== null && ancestors.length < MAX_ANCESTORS; node = parentOf(node)) {
    const computed = node.ownerDocument.defaultView.getComputedStyle(node);
    const id = node.getAttribute("id");
    ancestors.push({
      tag: node.tagName.toLowerCase(),
      id: id === null || id.trim() === "" ? null : cap(id, 200),
      classes: Array.from(node.classList).slice(0, 6),
      role: node.getAttribute("role"),
      styles: pick(computed, ["display", "position"], ANCESTOR_STYLES, 10),
    });
  }

  /* ---- siblings ---- */
  let siblings;
  {
    const container = element.parentNode;
    const list = container && container.children ? Array.from(container.children) : [element];
    const index = list.indexOf(element);
    const summary = (node) => {
      const tag = node.tagName.toLowerCase();
      const id = node.getAttribute("id");
      const text = /^(input|textarea|select|script|style)$/.test(tag) ? "" : cap((node.innerText || node.textContent || "").replace(/\s+/g, " ").trim(), 60);
      return { tag: tag, id: id === null || id.trim() === "" ? null : cap(id, 200), classes: Array.from(node.classList).slice(0, 4), text: text };
    };
    siblings = { count: list.length, index: index, previous: list.slice(Math.max(0, index - 3), Math.max(0, index)).map(summary), next: list.slice(index + 1, index + 4).map(summary) };
  }

  /* ---- matched CSS rules, where the browser lets us read the style sheets ---- */
  const matched = [];
  let unreadable = 0;
  let visited = 0;
  const sheetName = (sheet) => {
    if (sheet.href) { try { const u = new URL(sheet.href); return u.origin + u.pathname; } catch (e) { return "stylesheet"; } }
    const owner = sheet.ownerNode;
    return owner && owner.tagName === "STYLE" ? "inline <style>" : "constructed stylesheet";
  };
  const walk = (rules, source, media) => {
    for (const rule of Array.from(rules)) {
      if (visited++ > 6000) return;
      if (typeof rule.selectorText === "string") {
        let hit = false;
        try { hit = element.matches(rule.selectorText); } catch (e) { hit = false; }
        if (hit) matched.push({ selector: cap(rule.selectorText, 200), css: cap(rule.style.cssText, 300), source: source, media: media });
      } else if (rule.cssRules) {
        if (rule.media && !view.matchMedia(rule.media.mediaText).matches) continue;
        if (rule.conditionText !== undefined && !rule.media && typeof CSS !== "undefined" && CSS.supports && !CSS.supports(rule.conditionText)) continue;
        walk(rule.cssRules, source, rule.media ? cap(rule.media.mediaText, 200) : media);
      }
    }
  };
  const sheets = [];
  if (ownRoot === ownerDoc) { for (const s of Array.from(ownerDoc.styleSheets)) sheets.push(s); }
  else if (ownRoot.styleSheets) { for (const s of Array.from(ownRoot.styleSheets)) sheets.push(s); }
  for (const s of (ownRoot.adoptedStyleSheets || [])) sheets.push(s);
  for (const sheet of sheets) {
    let rules = null;
    try { rules = sheet.cssRules; } catch (e) { rules = null; }
    if (rules === null) { unreadable++; continue; }
    walk(rules, sheetName(sheet), null);
  }
  const matchedRules = { rules: matched.slice(-14), unreadableSheets: unreadable, truncated: matched.length > 14 };

  const id = element.getAttribute("id");
  const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300);
  return {
    url: location.href,
    title: document.title,
    selector,
    tag: element.tagName.toLowerCase(),
    id: id === null || id.trim() === "" ? null : id,
    classes: Array.from(element.classList).slice(0, 12),
    role: explicitRole,
    name: a11y.name || element.getAttribute("name"),
    text,
    html: element.outerHTML.slice(0, 1200),
    rect,
    styles,
    shadow: { inShadow: hosts.length > 0, hosts },
    frame: crossOrigin === null
      ? { depth, chain: frames, crossOrigin: false, origin: null, note: null }
      : { depth, chain: frames.concat([chain[chain.length - 1]]), crossOrigin: true, origin: crossOrigin.origin, note: crossOrigin.note },
    ancestors,
    siblings,
    matchedRules,
    a11y,
  };
})()`;
}

export const CLEAR_SELECTION_SCRIPT = `(() => {
  const outline = document.getElementById("${OUTLINE_ID}");
  if (outline !== null) outline.remove();
})()`;

export const HIDE_OUTLINE_SCRIPT = `(() => {
  const outline = document.getElementById("${OUTLINE_ID}");
  if (outline !== null) outline.style.display = "none";
})()`;
export const SHOW_OUTLINE_SCRIPT = `(() => {
  const outline = document.getElementById("${OUTLINE_ID}");
  if (outline !== null) outline.style.display = "";
})()`;

/**
 * Blanks typed values (every text-like input, textarea, select, contenteditable), anything carrying a credential-named attribute, and
 * text that looks like a secret, in the page, open shadow roots and same-origin frames. Returns the areas it could NOT blank
 * (cross-origin frames, canvas, video, embeds), in viewport coordinates, so the caller can refuse a picture that overlaps them.
 * `UNMASK_SCRIPT` puts everything back.
 */
export function buildMaskScript(): string {
  return String.raw`(() => {
  if (window.__vel_unmask) { try { window.__vel_unmask(); } catch (e) { /* ignore */ } }
  const SECRET = new RegExp(${JSON.stringify(PAGE_MASK_SOURCE)}, "gi");
  const SENSITIVE = new RegExp(${JSON.stringify(PAGE_SENSITIVE_ATTR_SOURCE)}, "i");
  const undo = [];
  const blocked = [];
  const CSS_TEXT = "input:not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([type=file]):not([type=range]):not([type=color]), textarea, select, [contenteditable]:not([contenteditable=false]), [data-vel-mask] { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }";
  const visit = (scope, doc, offX, offY, depth) => {
    if (depth > 6) return;
    const style = doc.createElement("style");
    style.textContent = CSS_TEXT;
    (scope === doc ? (doc.head || doc.documentElement) : scope).appendChild(style);
    undo.push(() => style.remove());
    const all = Array.from(scope.querySelectorAll("*")).slice(0, 8000);
    for (const node of all) {
      for (const attribute of Array.from(node.attributes)) {
        if (SENSITIVE.test(attribute.name) && attribute.value !== "") {
          node.setAttribute("data-vel-mask", "");
          undo.push(() => node.removeAttribute("data-vel-mask"));
          break;
        }
      }
      const tag = node.tagName;
      if (tag === "CANVAS" || tag === "VIDEO" || tag === "EMBED" || tag === "OBJECT") {
        const r = node.getBoundingClientRect();
        blocked.push({ x: r.left + offX, y: r.top + offY, width: r.width, height: r.height, why: tag.toLowerCase() + " content cannot be redacted" });
      }
      if (node.shadowRoot) visit(node.shadowRoot, doc, offX, offY, depth + 1);
      if (tag === "IFRAME" || tag === "FRAME") {
        const r = node.getBoundingClientRect();
        let child = null;
        try { child = node.contentDocument; } catch (e) { child = null; }
        if (child) visit(child, child, offX + r.left + node.clientLeft, offY + r.top + node.clientTop, depth + 1);
        else blocked.push({ x: r.left + offX, y: r.top + offY, width: r.width, height: r.height, why: "a cross-origin frame cannot be redacted" });
      }
    }
    const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let textNode = walker.nextNode();
    let count = 0;
    while (textNode !== null && count++ < 20000) {
      const parent = textNode.parentElement;
      if (parent === null || !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(parent.tagName)) {
        const original = textNode.nodeValue || "";
        const masked = original.replace(SECRET, (match) => "█".repeat(match.length));
        if (masked !== original) {
          const target = textNode;
          target.nodeValue = masked;
          undo.push(() => { target.nodeValue = original; });
        }
      }
      textNode = walker.nextNode();
    }
  };
  visit(document, document, 0, 0, 0);
  window.__vel_unmask = () => { while (undo.length > 0) { const fn = undo.pop(); try { fn(); } catch (e) { /* ignore */ } } window.__vel_unmask = undefined; };
  return blocked;
})()`;
}

export const UNMASK_SCRIPT = `(() => { if (window.__vel_unmask) window.__vel_unmask(); })()`;
