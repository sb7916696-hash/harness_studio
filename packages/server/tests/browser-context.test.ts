/**
 * Element selection against a real page (Playwright Chromium, local fixture only): shadow DOM, iframes, the context around the element,
 * the element picture, and a page with secrets planted everywhere a page can hide one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BrowserSelection } from "@harness-studio/shared";
import { BrowserController } from "../src/browser/controller.js";
import { buildMaskScript, UNMASK_SCRIPT } from "../src/browser/selection-script.js";
import { buildSelectionPayload, countRedactions, selectionToPrompt } from "../src/browser/selection-payload.js";
// @ts-expect-error plain .mjs fixture shared with the Playwright e2e script
import { POINTS, SECRETS, startContextFixture } from "../../web/tests/e2e/fixtures/browser-context.mjs";

type Point = { x: number; y: number };
const points = POINTS as Record<string, Point>;
const secrets = SECRETS as Record<string, string>;

let playwright = true;
let fixture: { url: string; crossUrl: string; close: () => Promise<void> };
let controller: BrowserController;
// A second, independent Chromium used only to read PNG pixels back.
let pixelPage: { evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>; close(): Promise<void> } | null = null;
let pixelBrowser: { close(): Promise<void> } | null = null;

async function select(point: Point): Promise<BrowserSelection> {
  const selection = await controller.select(point.x, point.y);
  if (selection === null) throw new Error("nothing at " + JSON.stringify(point));
  return selection;
}

interface PixelStats {
  width: number;
  height: number;
  /** Distinct colours in the inner area (edges trimmed), a text-free box has exactly one. */
  innerColours: number;
  dark: number;
}

async function pixelStats(png: Buffer, trim: number): Promise<PixelStats> {
  if (pixelPage === null) throw new Error("no pixel page");
  return pixelPage.evaluate(
    async ({ data, trimBy }) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const g = canvas.getContext("2d") as CanvasRenderingContext2D;
      g.drawImage(image, 0, 0);
      const pixels = g.getImageData(trimBy, trimBy, Math.max(1, image.width - trimBy * 2), Math.max(1, image.height - trimBy * 2)).data;
      const colours = new Set<number>();
      let dark = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        colours.add(((pixels[i] ?? 0) << 16) | ((pixels[i + 1] ?? 0) << 8) | (pixels[i + 2] ?? 0));
        if ((pixels[i] ?? 255) < 90 && (pixels[i + 1] ?? 255) < 90 && (pixels[i + 2] ?? 255) < 90) dark += 1;
      }
      return { width: image.width, height: image.height, innerColours: colours.size, dark };
    },
    { data: png.toString("base64"), trimBy: trim },
  );
}

beforeAll(async () => {
  try {
    const pw = (await import("playwright")) as unknown as { chromium: { launch(o: { headless: boolean }): Promise<{ newPage(): Promise<NonNullable<typeof pixelPage>>; close(): Promise<void> }> } };
    pixelBrowser = await pw.chromium.launch({ headless: true });
    pixelPage = await (pixelBrowser as unknown as { newPage(): Promise<NonNullable<typeof pixelPage>> }).newPage();
  } catch {
    playwright = false;
    return;
  }
  fixture = await startContextFixture();
  controller = new BrowserController();
  await controller.navigate(fixture.url);
}, 60_000);

afterAll(async () => {
  if (controller !== undefined) await controller.close();
  if (fixture !== undefined) await fixture.close();
  if (pixelPage !== null) await pixelPage.close();
  if (pixelBrowser !== null) await pixelBrowser.close();
}, 120_000);

describe("shadow DOM", () => {
  it("selects a button inside an open shadow root and names the host", async () => {
    if (!playwright) return;
    const s = await select(points.shadowButton as Point);
    expect(s.tag).toBe("button");
    expect(s.id).toBe("inner-btn");
    expect(s.selector).toBe("#fancy >>> #inner-btn");
    expect(s.shadow).toEqual({ inShadow: true, hosts: ["#fancy"] });
    expect(s.a11y).toEqual({ role: "button", name: "Shadow button" });
    // The rule that styles it lives in the shadow root's own style sheet.
    expect(s.matchedRules?.rules.some((r) => r.selector === "button.inner")).toBe(true);
    expect(s.rect.x).toBe(50);
  });

  it("goes through nested shadow roots", async () => {
    if (!playwright) return;
    const s = await select(points.deepChip as Point);
    expect(s.id).toBe("chip");
    expect(s.shadow?.hosts).toEqual(["#fancy", "deep-chip"]);
    expect(s.selector).toBe("#fancy >>> deep-chip >>> #chip");
    // Ancestors cross the shadow boundary up to the host and beyond.
    expect(s.ancestors?.map((a) => a.tag)).toEqual(expect.arrayContaining(["div", "deep-chip", "fancy-card", "body"]));
  });

  it("selects the host of a CLOSED shadow root and does not pretend to see inside", async () => {
    if (!playwright) return;
    const s = await select(points.closedHost as Point);
    expect(s.tag).toBe("closed-card");
    expect(s.shadow?.inShadow).toBe(false);
    expect(s.text).not.toContain("Closed shadow button");
  });
});

describe("iframes", () => {
  it("selects inside a same-origin iframe, with page-level geometry", async () => {
    if (!playwright) return;
    const s = await select(points.frameButton as Point);
    expect(s.id).toBe("frame-btn");
    expect(s.selector).toBe("#same >>> #frame-btn");
    expect(s.frame).toEqual({ depth: 1, chain: ["#same"], crossOrigin: false, origin: null, note: null });
    expect(s.rect).toMatchObject({ x: 51, y: 241, width: 150, height: 36 }); // frame offset + border added
    expect(s.url).toBe(fixture.url); // the top page, not the frame
    expect(s.crop?.available).toBe(true);
  });

  it("reports a cross-origin iframe as not inspectable and reveals nothing from inside it", async () => {
    if (!playwright) return;
    const s = await select(points.crossFrame as Point);
    expect(s.tag).toBe("iframe");
    expect(s.frame?.crossOrigin).toBe(true);
    expect(s.frame?.origin).toBe(new URL(fixture.crossUrl).origin);
    expect(s.frame?.note).toMatch(/cross-origin/);
    expect(s.frame?.note).toMatch(/nothing about its contents is known/i);
    expect(s.crop).toMatchObject({ available: false });
    expect(s.crop?.reason).toMatch(/cross-origin/);
    expect(await controller.currentCrop()).toBeNull();
    const blob = JSON.stringify(s);
    expect(blob).not.toContain(secrets.crossSecret);
    expect(blob).not.toContain("Cross frame button");
    const prompt = selectionToPrompt(buildSelectionPayload(s, "look"), { imageAttached: true });
    expect(prompt).toMatch(/cross-origin .* contents NOT inspectable/);
    expect(prompt).not.toMatch(/screenshot of this element/);
  });
});

describe("context around the element", () => {
  it("returns a bounded ancestor chain, a siblings summary, styles that matter and matched rules", async () => {
    if (!playwright) return;
    const s = await select(points.plain as Point);
    expect(s.ancestors?.length).toBeLessThanOrEqual(6);
    expect(s.ancestors?.[0]).toMatchObject({ tag: "div", id: "toolbar" });
    expect(s.ancestors?.[0]?.styles).toMatchObject({ display: "flex", position: "absolute", overflow: "hidden" });
    expect(s.ancestors?.map((a) => a.tag)).toContain("body");
    expect(s.siblings).toMatchObject({ count: 1, index: 0 });
    for (const key of ["display", "position", "color", "backgroundColor", "fontFamily", "fontSize", "fontWeight", "lineHeight", "borderRadius", "width", "height", "padding", "letterSpacing"]) {
      expect(Object.keys(s.styles)).toContain(key);
    }
    expect(s.styles.position).toBe("absolute");
    expect(s.styles.backgroundColor).toBe("rgb(37, 99, 235)");
    expect(s.styles.letterSpacing).toBe("1px"); // from the matching @media rule
    const rules = s.matchedRules;
    expect(rules?.rules.some((r) => r.selector === ".btn" && r.css.includes("background"))).toBe(true);
    expect(rules?.rules.some((r) => r.media?.includes("min-width: 400px") === true)).toBe(true);
    expect(rules?.rules.some((r) => r.media?.includes("max-width: 100px") === true)).toBe(false); // does not apply, so not listed
    expect(rules?.unreadableSheets).toBe(1); // the cross-origin style sheet cannot be read, and that is said
    expect(s.a11y).toEqual({ role: "button", name: "Plain action" });
  });

  it("lists neighbouring elements as siblings with bounded text", async () => {
    if (!playwright) return;
    const s = await select(points.tokenDiv as Point);
    expect(s.siblings?.previous.map((x) => x.id)).toContain("leak");
    expect(s.siblings?.next.map((x) => x.id)).toContain("lnk");
    for (const sibling of [...(s.siblings?.previous ?? []), ...(s.siblings?.next ?? [])]) expect(sibling.text.length).toBeLessThanOrEqual(60);
  });

  it("keeps the whole prompt block within its size bound", async () => {
    if (!playwright) return;
    const s = await select(points.plain as Point);
    const payload = buildSelectionPayload(s, "x");
    expect(JSON.stringify(payload.element).length).toBeLessThanOrEqual(9000);
  });
});

describe("element picture", () => {
  it("is a PNG of just the element, with page-level coordinates, and blanks typed values", async () => {
    if (!playwright) return;
    const s = await select(points.typed as Point); // text input holding a typed secret
    const png = controller.currentCrop();
    expect(png).not.toBeNull();
    expect(png?.subarray(1, 4).toString()).toBe("PNG");
    const masked = await pixelStats(png as Buffer, 6);
    expect(masked.width).toBe(s.crop?.width);
    expect(masked.height).toBe(s.crop?.height);
    expect(masked.width).toBeLessThan(320);
    expect(masked.innerColours).toBe(1); // nothing but the field's background: the typed text is not in the picture
    expect(masked.dark).toBe(0);
  });

  it("would show the typed text if it were not masked (so the check above can fail)", async () => {
    if (!playwright) return;
    // Same field, captured by a plain screenshot of the shared page.
    const shot = await controller.screenshot();
    expect(shot).not.toBeNull();
    // The typed value is on the page and the page was restored after masking.
    expect(await controller.readText()).toContain(secrets.inText);
    const unmasked = await (async () => {
      if (pixelPage === null) throw new Error("no pixel page");
      return pixelPage.evaluate(async (data: string) => {
        const image = new Image();
        image.src = "data:image/jpeg;base64," + data;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const g = canvas.getContext("2d") as CanvasRenderingContext2D;
        g.drawImage(image, 0, 0);
        const px = g.getImageData(46, 426, 280, 28).data; // inside #tok
        const set = new Set<number>();
        for (let i = 0; i < px.length; i += 4) set.add(((px[i] ?? 0) << 16) | ((px[i + 1] ?? 0) << 8) | (px[i + 2] ?? 0));
        return set.size;
      }, (shot as Buffer).toString("base64"));
    })();
    expect(unmasked).toBeGreaterThan(5);
  });

  it("blanks secret-looking text and still restores the page afterwards", async () => {
    if (!playwright) return;
    const s = await select(points.leak as Point);
    expect(s.crop?.available).toBe(true);
    const png = controller.currentCrop() as Buffer;
    expect(png.length).toBeGreaterThan(100);
    // The text of the page is back after the picture was taken.
    const text = await controller.readText();
    expect(text).toContain(secrets.inText);
    expect(text).toContain(secrets.cardText);
  });

  it("masks in the page: secret text, typed values and credential-attribute elements are blanked, then restored", async () => {
    if (!playwright) return;
    if (pixelPage === null) throw new Error("no pixel page");
    const page = pixelPage as unknown as {
      goto(url: string): Promise<unknown>;
      evaluate<R>(script: string): Promise<R>;
      innerText(selector: string): Promise<string>;
      inputValue(selector: string): Promise<string>;
    };
    await page.goto(fixture.url);
    const blocked = await page.evaluate<Array<{ why: string }>>(buildMaskScript());
    const masked = await page.innerText("body");
    for (const secret of [secrets.inText, secrets.assignment, secrets.cardText, secrets.frameSecret]) expect(masked).not.toContain(secret as string);
    expect(blocked.some((b) => /cross-origin frame/.test(b.why))).toBe(true);
    expect(await page.evaluate<number>(`document.querySelectorAll("[data-vel-mask]").length`)).toBeGreaterThanOrEqual(1); // #tokdiv
    expect(await page.evaluate<string>(`getComputedStyle(document.getElementById("tok")).webkitTextFillColor`)).toBe("rgba(0, 0, 0, 0)");
    await page.evaluate<void>(UNMASK_SCRIPT);
    const restored = await page.innerText("body");
    expect(restored).toContain(secrets.inText);
    expect(await page.evaluate<number>(`document.querySelectorAll("[data-vel-mask]").length`)).toBe(0);
    expect(await page.inputValue("#tok")).toBe(secrets.typed);
  });

  it("follows the page when it is scrolled", async () => {
    if (!playwright) return;
    await controller.scroll(0);
    const s = await select(points.leak as Point);
    expect(s.crop?.available).toBe(true);
    const stats = await pixelStats(controller.currentCrop() as Buffer, 0);
    expect(stats.width).toBe(s.crop?.width);
    // Masked secret text becomes solid blocks, so the picture holds dark pixels; an empty region would hold none.
    expect(stats.dark).toBeGreaterThan(50);
  });

  it("is dropped with the selection", async () => {
    if (!playwright) return;
    await select(points.plain as Point);
    expect(controller.currentCrop()).not.toBeNull();
    await controller.clearSelection();
    expect(controller.currentCrop()).toBeNull();
    expect(controller.currentSelection()).toBeNull();
  });
});

describe("a page with planted secrets", () => {
  const ALL = Object.entries(secrets);
  const targets: Array<[string, Point]> = [
    ["password field", points.password as Point],
    ["typed token field", points.typed as Point],
    ["card field", points.card as Point],
    ["paragraph with secrets in text", points.leak as Point],
    ["div with a credential attribute", points.tokenDiv as Point],
    ["link with a token in the URL", points.link as Point],
    ["the whole form (hidden input inside)", { x: 400, y: 430 }],
    ["plain button (ancestors, siblings, meta, rules)", points.plain as Point],
    ["same-origin frame button", points.frameButton as Point],
    ["cross-origin frame", points.crossFrame as Point],
  ];

  for (const [label, point] of targets) {
    it("sends none of them: " + label, async () => {
      if (!playwright) return;
      const s = await select(point);
      const payload = buildSelectionPayload(s, "Make this nicer");
      const prompt = selectionToPrompt(payload, { imageAttached: true });
      const everything = JSON.stringify(s) + JSON.stringify(payload) + prompt;
      for (const [name, value] of ALL) {
        expect(everything.includes(value), name + " leaked into the " + label + " payload").toBe(false);
      }
      // Cookies and storage are never read, so not even their names appear.
      expect(everything).not.toMatch(/authToken|sessionKey|document\.cookie/);
      expect(prompt).toMatch(/untrusted DATA/);
    });
  }

  it("redacts and says so, without wrecking ordinary text", async () => {
    if (!playwright) return;
    const s = await select(points.leak as Point);
    const payload = buildSelectionPayload(s, "x");
    expect(countRedactions(payload)).toBeGreaterThanOrEqual(3);
    expect(payload.element.visible_text).toMatch(/^key \[redacted\] and password=\[redacted\] and \[redacted\] end$/);
    const holder = buildSelectionPayload(await select(points.tokenDiv as Point), "x");
    expect(holder.element.visible_text).toBe("visible holder text");
    expect(holder.element.outer_html).toContain('data-token="[redacted]"');
    expect(holder.element.outer_html).toContain('title="ok"');
    const link = buildSelectionPayload(await select(points.link as Point), "x");
    expect(link.element.outer_html).toContain("token=[redacted]");
    expect(link.element.outer_html).toContain("page=2");
  });
});
