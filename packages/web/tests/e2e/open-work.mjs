/**
 * Work (tool calls, thinking, notices) folds into one line per step. These tests check the
 * cards inside, so they open each line the first time it shows closed, as a user would by
 * clicking it. A line is known by its first step's lasting id, so one a test closes on
 * purpose stays closed.
 */
export async function openWorkAsItAppears(page) {
  await page.addInitScript(() => {
    const opened = new Set();
    const open = () => {
      for (const group of document.querySelectorAll('[data-testid="work-group"][data-open="false"]')) {
        const anchor = group.dataset.anchor ?? "";
        if (opened.has(anchor)) continue;
        opened.add(anchor);
        group.querySelector('[data-testid="work-group-toggle"]')?.click();
      }
    };
    new MutationObserver(open).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-open"] });
  });
}
