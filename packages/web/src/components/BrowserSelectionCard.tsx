/**
 * The card under a picked element in the Browser panel. It shows exactly what "Add to prompt" will put in the composer: the
 * redacted context block the server built (never cookies, storage or field values), how many values were masked, and the cropped
 * picture of the element when the selected model accepts images. Nothing is added until the user presses the button, and the text
 * stays editable in the composer after that.
 */
import { useEffect, useRef, useState } from "react";
import type { BrowserPromptResponse, BrowserSelection } from "@harness-studio/shared";
import { api } from "../lib/api";
import { errorText, useApp } from "../store/app";
import { useSession } from "../store/session";
import { Icon } from "./icons";
import { CopyButton } from "./CopyBox";

/** A model takes the picture only when its catalog entry says it accepts images. */
export function modelAcceptsImages(
  providers: Array<{ id: string; models: Array<{ id: string; supportsVision: boolean }> }>,
  providerId: string | null | undefined,
  modelId: string | null | undefined,
): boolean {
  return providers.find((p) => p.id === providerId)?.models.find((m) => m.id === modelId)?.supportsVision === true;
}

export function SelectionCard({
  selection,
  onClose,
  onAdd,
}: {
  selection: BrowserSelection;
  onClose: () => void;
  onAdd: (text: string, files: File[]) => void;
}) {
  const providers = useApp((s) => s.providers);
  const detail = useSession((s) => s.detail);
  const accepts = modelAcceptsImages(providers, detail?.providerId, detail?.modelId);
  const [comment, setComment] = useState("");
  const [attach, setAttach] = useState(true);
  const [preview, setPreview] = useState<BrowserPromptResponse | null>(null);
  /** The preview shown is of an earlier wording; the right one is on its way. */
  const [stale, setStale] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const sendImage = accepts && attach;

  useEffect(() => {
    requestAnimationFrame(() => box.current?.focus());
  }, []);

  // The preview is rebuilt on the server for every change, so it is the real text, not a guess.
  useEffect(() => {
    let current = true;
    setStale(true);
    const timer = window.setTimeout(() => {
      api
        .browserPrompt(comment, sendImage)
        .then((response) => {
          if (!current) return;
          setPreview(response);
          setStale(false);
          setFailure(null);
        })
        .catch((error: unknown) => {
          if (current) setFailure(errorText(error));
        });
    }, 180);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [comment, sendImage, selection]);

  const imageOk = preview?.image.available === true;

  const add = async (): Promise<void> => {
    if (adding) return;
    setAdding(true);
    try {
      // Pressed before the preview caught up with the last words: the current text is built now, so the press always counts.
      const ready = preview === null || stale ? await api.browserPrompt(comment, sendImage) : preview;
      const willAttach = sendImage && ready.image.available === true;
      const files: File[] = [];
      if (willAttach) {
        const response = await fetch("/api/browser/selection/crop", { headers: { accept: "image/png" } });
        if (response.status !== 200) throw new Error("The element picture is no longer available. Select the element again.");
        files.push(new File([await response.blob()], "element-" + selection.tag + "-" + Date.now() + ".png", { type: "image/png" }));
      }
      onAdd(ready.prompt, files);
    } catch (error) {
      setFailure(errorText(error));
      setAdding(false);
    }
  };

  const imageNote = !accepts
    ? "The selected model does not accept images, so only text is sent."
    : preview === null
      ? ""
      : imageOk
        ? ""
        : "No element picture: " + (preview.image.reason ?? "none was taken") + ".";

  // The element's own HTML and the CSS rules that apply to it, exactly as read from the page, for pasting
  // somewhere else (or into the composer by hand). "Add to prompt" carries the same detail already.
  const cssText =
    selection.matchedRules !== undefined && selection.matchedRules.rules.length > 0
      ? selection.matchedRules.rules.map((rule) => (rule.media !== null && rule.media !== "" ? "@media " + rule.media + " {\n" + rule.css + "\n}" : rule.css)).join("\n")
      : Object.entries(selection.styles)
          .map(([name, value]) => name + ": " + value + ";")
          .join("\n");

  return (
    <div
      className="hs-scroll absolute inset-x-2 bottom-2 z-20 max-h-[88%] overflow-y-auto rounded-md border border-accent/50 bg-surface p-2 shadow-lg"
      data-testid="browser-selection-card"
    >
      <div className="flex items-center gap-1">
        <Icon name="target" size={11} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg" title={selection.selector} data-testid="browser-selection-selector">
          {selection.selector}
        </span>
        <span className="shrink-0 font-mono text-[10px] text-faint">&lt;{selection.tag}&gt;</span>
        <button type="button" onClick={onClose} className="shrink-0 text-faint hover:text-fg" aria-label="Clear selection" data-testid="browser-selection-close">
          <Icon name="x" size={10} />
        </button>
      </div>
      <div className="mt-0.5 truncate font-mono text-[10px] text-faint" title={selection.text}>
        {selection.text !== "" ? selection.text : (selection.html.split(">", 1)[0] ?? "") + ">"}
      </div>
      {(selection.shadow?.inShadow === true || (selection.frame?.depth ?? 0) > 0 || selection.frame?.crossOrigin === true) && (
        <div className="mt-0.5 font-mono text-[10px] text-muted" data-testid="browser-selection-where">
          {selection.shadow?.inShadow === true && "shadow DOM: " + selection.shadow.hosts.join(" > ")}
          {selection.shadow?.inShadow === true && (selection.frame?.depth ?? 0) > 0 && " · "}
          {(selection.frame?.depth ?? 0) > 0 && selection.frame?.crossOrigin !== true && "iframe: " + (selection.frame?.chain.join(" > ") ?? "")}
          {selection.frame?.crossOrigin === true && "cross-origin frame: contents cannot be inspected"}
        </div>
      )}

      <textarea
        ref={box}
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void add();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
        placeholder="What should change here? (Ctrl+Enter to add)"
        rows={2}
        className="hs-scroll mt-1 block w-full resize-none rounded-sm border border-line bg-surface-2 px-1.5 py-1 text-[11px] leading-4 text-fg outline-none focus:border-accent"
        data-testid="browser-comment"
        aria-label="Comment on the selected element"
      />

      <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10px] text-faint">
        <span>Your words and a short description of the element are added</span>
        <span className="flex items-center gap-1">
          <CopyButton text={selection.html} label="Copy HTML" />
          {cssText !== "" && <CopyButton text={cssText} label="Copy CSS" />}
        </span>
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-faint">
        <span>Masked values</span>
        <span data-testid="browser-redaction-count">
          {preview === null ? "preparing…" : preview.redactions === 0 ? "nothing needed masking" : preview.redactions + " value" + (preview.redactions === 1 ? "" : "s") + " masked"}
        </span>
      </div>
      <details>
        <summary className="cursor-pointer font-mono text-[10px] text-faint hover:text-fg">Show the text that is added</summary>
      <pre
        className="hs-scroll mt-0.5 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-surface-2 p-1.5 font-mono text-[10px] leading-4 text-muted"
        data-testid="browser-prompt-preview"
      >
        {preview === null ? "" : preview.prompt}
      </pre>
      </details>
      <div className="mt-0.5 font-mono text-[10px] text-faint">Cookies, storage, password, card and token field values, and hidden inputs are never read or sent.</div>

      <div className="mt-1 flex items-center gap-2" data-testid="browser-image-row">
        {accepts && imageOk && (
          <>
            <img
              src={"/api/browser/selection/crop?f=" + (preview?.image.bytes ?? 0)}
              alt="Cropped picture of the selected element"
              className="max-h-12 max-w-[96px] rounded-sm border border-line object-contain"
              data-testid="browser-crop-image"
            />
            <label className="flex items-center gap-1 text-[11px] text-muted">
              <input type="checkbox" checked={attach} onChange={(event) => setAttach(event.target.checked)} data-testid="browser-attach-image" />
              Attach this picture ({preview?.image.width}×{preview?.image.height})
            </label>
          </>
        )}
        {imageNote !== "" && (
          <span className="text-[11px] text-faint" data-testid="browser-image-note">
            {imageNote}
          </span>
        )}
      </div>

      {failure !== null && (
        <div className="mt-1 font-mono text-[10px] text-fg" data-testid="browser-selection-error">
          {failure}
        </div>
      )}
      <div className="mt-1 flex items-center justify-end gap-1">
        <button type="button" onClick={onClose} className="rounded-sm border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-muted hover:text-fg" data-testid="browser-selection-cancel">
          Cancel
        </button>
        <button
          type="button"
          onClick={() => void add()}
          disabled={adding}
          className="rounded-sm border border-accent/50 bg-accent px-2 py-0.5 font-mono text-[11px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
          data-testid="browser-selection-add"
        >
          Add to prompt
        </button>
      </div>
    </div>
  );
}
