/**
 * The environment a CLI agent (or a program the connector layer probes) is started with: a small allowlist of what any program
 * needs plus the variables the vendor itself documents, never the whole environment with every other provider's keys
 * (security plan F10). Pure: no imports, so both agents.ts and connectors/deps.ts can use it.
 */

/** Names any program needs to run (matched whole, case-insensitive: Windows names are not case-sensitive). */
const BASE = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|USERNAME|USER|LOGNAME|USERDOMAIN|COMPUTERNAME|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|COMMONPROGRAMW6432|PUBLIC|ALLUSERSPROFILE|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_[A-Z]+|TZ|SHELL|OS|PROCESSOR_[A-Z]+|NUMBER_OF_PROCESSORS|SESSIONNAME|DRIVERDATA|XDG_[A-Z_]+|NO_COLOR|FORCE_COLOR|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|PYTHONUTF8|PYTHONIOENCODING|DISPLAY|WAYLAND_DISPLAY)$/i;

/** A terminal type: kept off Windows (a TERM inherited from Git Bash made Aider stop: "expecting a Windows console"). */
const TERMS = /^(?:TERM|COLORTERM|TERM_PROGRAM)$/i;

/** Each vendor's own variables (documented in its docs), by agent id and by program name. Unknown agents get BASE only. */
const VENDORS: Array<{ ids: string[]; commands: string[]; vars: RegExp; /** Set by the vendor's own app when Harness-Studio itself was started inside it. */ insideMark?: RegExp }> = [
  { ids: ["claude-code", "claude-code-acp"], commands: ["claude", "claude-code-acp"], vars: /^(?:ANTHROPIC_|CLAUDE_)/i, insideMark: /^CLAUDECODE$/i },
  { ids: ["codex", "codex-acp"], commands: ["codex", "codex-acp"], vars: /^(?:OPENAI_|CODEX_)/i },
  { ids: ["gemini-cli"], commands: ["gemini"], vars: /^(?:GEMINI_|GOOGLE_)/i },
  { ids: ["cursor-agent"], commands: ["cursor-agent"], vars: /^CURSOR_/i },
  { ids: ["copilot-cli"], commands: ["copilot"], vars: /^(?:COPILOT_|GITHUB_COPILOT_|GH_TOKEN$|GITHUB_TOKEN$)/i },
  // Aider and Crush are multi-provider by design: their docs list one key variable per provider.
  { ids: ["aider"], commands: ["aider"], vars: /^(?:AIDER_|OPENAI_|ANTHROPIC_|OPENROUTER_|GEMINI_|GOOGLE_API_KEY$|DEEPSEEK_|GROQ_|MISTRAL_|XAI_|COHERE_|AZURE_|OLLAMA_)/i },
  { ids: ["opencode"], commands: ["opencode"], vars: /^OPENCODE_/i },
  { ids: ["goose"], commands: ["goose"], vars: /^GOOSE_/i },
  { ids: ["amp"], commands: ["amp"], vars: /^AMP_/i },
  { ids: ["droid"], commands: ["droid"], vars: /^FACTORY_/i },
  { ids: ["antigravity-cli"], commands: ["agy"], vars: /^(?:GEMINI_|GOOGLE_|ANTIGRAVITY_|AGY_)/i },
  { ids: ["freebuff"], commands: ["freebuff", "codebuff"], vars: /^(?:FREEBUFF_|CODEBUFF_)/i },
  { ids: ["crush"], commands: ["crush"], vars: /^(?:CRUSH_|OPENAI_|ANTHROPIC_|GEMINI_|OPENROUTER_|GROQ_)/i },
];

/** `C:\x\npm\Claude.CMD` -> `claude`. */
function commandName(command: string): string {
  const base = command.replace(/\\/g, "/").split("/").pop() ?? command;
  return base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, "").toLowerCase();
}

/** The variables a program (an agent id or a program name) may receive from `source`. Unknown names: the base set only. */
export function filteredEnv(source: NodeJS.ProcessEnv, who?: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const key = who === undefined ? "" : who.toLowerCase();
  const name = who === undefined ? "" : commandName(who);
  const vendor = VENDORS.find((v) => v.ids.includes(key) || v.commands.includes(name));
  // Started from a terminal inside the vendor's own app: its variables there belong to that session (its address, its key), not to
  // the user's installed program, which then signed in as the wrong thing. They are left out, so it uses its own settings.
  const inside = vendor?.insideMark !== undefined && Object.keys(source).some((k) => vendor.insideMark!.test(k));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (BASE.test(k) || (platform !== "win32" && TERMS.test(k)) || (vendor !== undefined && !inside && vendor.vars.test(k))) out[k] = v;
  }
  return out;
}
