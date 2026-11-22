/** Tiny parsers for the two text shapes the sources publish. No dependency; each is limited to the real shape and says so. */

/** CSV with a header row; quoted fields (with "" escapes, commas and newlines) are handled. Returns one object per data row. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === "\"") {
        if (src[i + 1] === "\"") {
          field += "\"";
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === "\"") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  const head = rows.shift();
  if (head === undefined) return [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

function scalar(raw: string): string | number | boolean | null {
  const v = raw.trim();
  if (v === "" || v === "null" || v === "~") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if ((v.startsWith("\"") && v.endsWith("\"") && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) return v.slice(1, -1);
  return v;
}

/**
 * YAML limited to the shape of aider's leaderboard files: a top-level list of flat maps
 * ("- key: value" opens an item, "  key: value" continues it; blank lines and # comments are ignored).
 * Anything nested or multi-line throws, so a changed format fails loudly instead of misreading.
 */
export function parseYamlRecords(text: string): Array<Record<string, string | number | boolean | null>> {
  const out: Array<Record<string, string | number | boolean | null>> = [];
  let cur: Record<string, string | number | boolean | null> | null = null;
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const open = /^- ([A-Za-z_][\w-]*):(?: (.*))?$/.exec(line);
    const more = /^  ([A-Za-z_][\w-]*):(?: (.*))?$/.exec(line);
    if (open !== null) {
      cur = {};
      out.push(cur);
      cur[open[1]!] = scalar(open[2] ?? "");
    } else if (more !== null && cur !== null) {
      const v = more[2] ?? "";
      if (v.startsWith("|") || v.startsWith(">") || v.startsWith("[") || v.startsWith("{")) throw new Error("unsupported YAML value at line " + (n + 1));
      cur[more[1]!] = scalar(v);
    } else throw new Error("unsupported YAML shape at line " + (n + 1));
  }
  return out;
}
