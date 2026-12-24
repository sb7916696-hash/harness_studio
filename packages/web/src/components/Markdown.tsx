/**
 * Minimal, dependency-free Markdown renderer for replies in the chat, plan
 * approval cards and command output. Supports headings, fenced code, bulleted
 * and numbered lists, tables, blockquotes, links, inline code, bold and italics.
 * Never uses innerHTML (spec 16 §Edge cases: no half-rendered/injected HTML).
 */
import type { ReactNode } from "react";
import { CopyBox } from "./CopyBox";
import { commandBlockAt } from "../lib/text-commands";

/** Code, bold, a link (web addresses only) and italics, whichever comes first. */
const INLINE = /`([^`\n]+)`|\*\*(.+?)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(?<![\w*])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?![\w*])/g;

function inline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let index = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > index) out.push(text.slice(index, m.index));
    index = m.index + m[0].length;
    const id = keyPrefix + "-" + key++;
    if (m[1] !== undefined) out.push(<code key={id} className="rounded-sm border border-line bg-code-bg px-1 font-mono text-[11px] text-fg">{m[1]}</code>);
    else if (m[2] !== undefined) out.push(<strong key={id} className="font-semibold text-fg">{inline(m[2], id)}</strong>);
    else if (m[4] !== undefined) out.push(<a key={id} href={m[4]} target="_blank" rel="noopener noreferrer" title={m[4]} className="text-accent underline underline-offset-2">{inline(m[3] ?? m[4], id)}</a>);
    else out.push(<em key={id}>{inline(m[5] ?? "", id)}</em>);
  }
  if (index < text.length) out.push(text.slice(index));
  return out;
}

/** The cells of a table row; a bar inside code or written as \\| is part of its cell. */
function cells(row: string): string[] {
  const parts = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").match(/(?:`[^`]*`|\\\||[^|])+|(?<=\|)(?=\|)|^(?=\|)/g) ?? [];
  return parts.map((c) => c.replace(/\\\|/g, "|").trim());
}
/** The line under a table's headings: |---|:---:| */
const isDivider = (line: string | undefined): boolean => line !== undefined && line.includes("-") && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(line);
const isTable = (lines: string[], at: number): boolean => (lines[at] ?? "").includes("|") && isDivider(lines[at + 1]) && (lines[at + 1] ?? "").includes("|");

/** `chat`: a reply read as running text (larger, full colour) instead of a card's quieter print. */
export function Markdown({ text, testId, chat = false }: { text: string; testId?: string | undefined; chat?: boolean }) {
  const size = chat ? "text-[13px] leading-6" : "text-[12px] leading-5";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const command = chat ? commandBlockAt(lines, index) : null;
    if (command !== null) {
      index = command.next;
      blocks.push(
        <details key={"cmd" + key++} className="my-1 rounded-sm border border-line bg-code-bg" data-testid="text-command">
          <summary className="cursor-pointer truncate px-1.5 py-1 font-mono text-[11px] text-muted">Command written as text: {command.block.title}</summary>
          <CopyBox text={command.block.raw}>
            <pre className="hs-code hs-pre max-h-72 overflow-auto border-t border-line p-1.5 pr-10 text-[11px] text-fg/90">{command.block.raw}</pre>
          </CopyBox>
        </details>,
      );
      continue;
    }

    if (line.startsWith("```")) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      blocks.push(
        <CopyBox key={"pre" + key++} text={body.join("\n")}>
          <pre className="hs-code hs-pre my-1 max-h-72 overflow-auto rounded-sm border border-line bg-code-bg p-1.5 pr-10 text-[11px] text-fg/90">
            {body.join("\n")}
          </pre>
        </CopyBox>,
      );
      continue;
    }

    if (isTable(lines, index)) {
      const head = cells(line);
      const align = cells(lines[index + 1] ?? "").map((c) => (/^:.*:$/.test(c) ? "center" : /:$/.test(c) ? "right" : "left") as "center" | "right" | "left");
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim() !== "") rows.push(cells(lines[index++] ?? ""));
      const id = "t" + key++;
      blocks.push(
        <div key={id} className="hs-scroll my-1.5 overflow-x-auto rounded-sm border border-line" data-testid="markdown-table">
          <table className={"w-full border-collapse " + (chat ? "text-[12.5px] leading-5" : "text-[11px] leading-4")}>
            <thead className="bg-surface-2">
              <tr>{head.map((c, i) => <th key={i} style={{ textAlign: align[i] }} className="border-b border-line px-2 py-1 font-semibold text-fg">{inline(c, id + "h" + i)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, n) => <tr key={n} className="border-t border-line/60 align-top first:border-t-0">{head.map((_, i) => <td key={i} style={{ textAlign: align[i] }} className="break-words px-2 py-1">{inline(r[i] ?? "", id + "r" + n + "c" + i)}</td>)}</tr>)}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={"hr" + key++} className="my-2 border-line" />);
      index += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading !== null) {
      const level = heading[1]?.length ?? 1;
      const content = heading[2] ?? "";
      const headingSize = level === 1 ? "text-[14px]" : level === 2 ? "text-[13px]" : "text-[12px]";
      blocks.push(
        <div key={"h" + key++} className={"mt-1.5 mb-0.5 font-semibold text-fg " + headingSize}>
          {inline(content, "h" + key)}
        </div>,
      );
      index += 1;
      continue;
    }

    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      // A numbered list keeps its numbers; a change of kind starts another list.
      const numbered = /^\s*\d+\./.test(line);
      const start = numbered ? Number(/\d+/.exec(line)![0]) : 1;
      const same = numbered ? /^\s*\d+\.\s+/ : /^\s*[-*]\s+/;
      const items: Array<{ text: string; depth: number }> = [];
      while (index < lines.length && same.test(lines[index] ?? "")) {
        const at = lines[index] ?? "";
        items.push({ text: at.replace(same, ""), depth: Math.min(4, Math.floor((/^\s*/.exec(at)![0].length) / 2)) });
        index += 1;
      }
      const List = numbered ? "ol" : "ul";
      blocks.push(
        <List key={"ul" + key++} {...(numbered ? { start } : {})} className={"my-0.5 flex flex-col gap-0.5 " + (numbered ? "list-decimal pl-5 " : "list-disc pl-4 ") + size}>
          {items.map((item, itemIndex) => (
            <li key={itemIndex} style={item.depth > 0 ? { marginLeft: item.depth * 12 } : undefined}>{inline(item.text, "li" + key + "-" + itemIndex)}</li>
          ))}
        </List>,
      );
      continue;
    }

    if (line.startsWith(">")) {
      blocks.push(
        <blockquote
          key={"q" + key++}
          className={"my-1 border-l-2 border-line-strong pl-2 text-muted " + size}
        >
          {inline(line.replace(/^>\s?/, ""), "q" + key)}
        </blockquote>,
      );
      index += 1;
      continue;
    }

    const paragraph: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? "").trim() !== "" &&
      !(lines[index] ?? "").startsWith("```") &&
      !(chat && commandBlockAt(lines, index) !== null) &&
      !/^(#{1,4})\s+/.test(lines[index] ?? "") &&
      !/^\s*([-*]|\d+\.)\s+/.test(lines[index] ?? "") &&
      !(lines[index] ?? "").startsWith(">") &&
      !(paragraph.length > 0 && isTable(lines, index))
    ) {
      paragraph.push(lines[index] ?? "");
      index += 1;
    }
    blocks.push(
      <p key={"p" + key++} className={"my-0.5 whitespace-pre-wrap break-words " + size}>
        {inline(paragraph.join("\n"), "p" + key)}
      </p>,
    );
  }

  return (
    <div className={chat ? "text-fg" : "text-muted"} data-testid={testId}>
      {blocks}
    </div>
  );
}
