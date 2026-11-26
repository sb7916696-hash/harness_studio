/**
 * Generic endpoint injection: from a CLI's help text (and nothing else), work out how to point it at OUR
 * local OpenAI-compatible endpoint, so any CLI that accepts a custom base URL can use the free local models.
 * Pure functions: no fs, no process. The caller writes `files` (inside a harness-owned sandbox dir) and
 * applies `env` and `args` when it starts the CLI.
 *
 * Preference: a documented flag > a documented env var > a config file (given by a flag, or a documented env
 * var, or a sandbox HOME) > conventional env vars (low confidence).
 */
import { COOKBOOK } from "./cookbook.js";
import { stripAnsi } from "./text.js";

export interface InjectionInput {
  /** All help text of the CLI (top level and subcommands), concatenated. */
  help: string;
  /** Our endpoint, e.g. http://127.0.0.1:4977/v1 */
  baseUrl: string;
  apiKey?: string;
  model?: string;
  /** A harness-owned folder the generated config lives in (never the user's real config). */
  sandboxDir: string;
}

export interface InjectionPlan {
  via: "flag" | "env" | "config" | "conventional-env" | "none";
  confidence: "documented" | "conventional" | "none";
  env: Record<string, string>;
  /** Arguments to add to the command line (after the prompt flags). */
  args: string[];
  files: Array<{ path: string; content: string }>;
  notes: string[];
}

const join = (...p: string[]) => p.join("/").replace(/[\\/]+/g, "/");
const hasFlag = (help: string, flag: string) => new RegExp("(^|[\\s,|(\\[])" + flag.replace(/[-]/g, "\\-") + "(?![\\w-])", "m").test(help);

export function renderConfig(format: "json" | "toml" | "yaml", entries: Record<string, string>): string {
  if (format === "json") return JSON.stringify(entries, null, 2) + "\n";
  if (format === "toml") return Object.entries(entries).map(([k, v]) => k + " = " + JSON.stringify(v)).join("\n") + "\n";
  return Object.entries(entries).map(([k, v]) => k + ": " + JSON.stringify(v)).join("\n") + "\n";
}

export function deriveEndpointInjection(input: InjectionInput): InjectionPlan {
  const help = stripAnsi(input.help);
  const E = COOKBOOK.endpoint;
  const apiKey = input.apiKey ?? "local-harness-key";
  const notes: string[] = [];
  const env: Record<string, string> = {};
  const args: string[] = [];
  const files: InjectionPlan["files"] = [];

  // API key variables the help documents are set to a dummy: our local endpoint ignores it.
  const keyVars = [...new Set(help.match(new RegExp(E.apiKeyEnvRegex, "g")) ?? [])];
  for (const k of keyVars) env[k] = apiKey;
  // A flag whose help says it takes PROVIDER=KEY (Aider: `--api-key PROVIDER=KEY [env var: AIDER_API_KEY]`) gets that shape from its own environment
  // variable too; a bare dummy there makes the CLI stop with "Invalid --api-key format ... Format should be: provider=key".
  const providerKeyVar = /--api-key\s+PROVIDER=KEY[\s\S]{0,400}?\[env var:\s*([A-Z][A-Z0-9_]*)\]/.exec(help)?.[1];
  if (providerKeyVar !== undefined) env[providerKeyVar] = "openai=" + apiKey;
  const modelFlag = input.model !== undefined ? E.modelFlags.find((f) => hasFlag(help, f)) : undefined;
  const withModel = () => {
    if (modelFlag !== undefined && input.model !== undefined) args.push(modelFlag, input.model);
  };

  // 1. a documented flag
  const flag = E.baseUrlFlags.find((f) => hasFlag(help, f));
  if (flag !== undefined) {
    args.push(flag, input.baseUrl);
    // LiteLLM-based CLIs (Aider's `--openai-api-base`) only send a model to the OpenAI-compatible base when it is written `openai/<name>`.
    if (flag === "--openai-api-base" && input.model !== undefined && !input.model.includes("/")) {
      const mf = E.modelFlags.find((f) => hasFlag(help, f));
      if (mf !== undefined) args.push(mf, "openai/" + input.model);
    } else withModel();
    // A model name the CLI does not know makes Aider open its warnings page in the browser on every run; update checks and analytics are network noise.
    for (const quiet of ["--no-show-model-warnings", "--no-check-update", "--no-analytics"]) if (hasFlag(help, quiet)) args.push(quiet);
    return { via: "flag", confidence: "documented", env, args, files, notes: ["flag " + flag + " documented in help"] };
  }

  // 2. a documented env var
  const baseVars = [...new Set(help.match(new RegExp(E.baseUrlEnvRegex, "g")) ?? [])].filter((v) => !new RegExp(E.configEnvRegex).test(v) || /BASE_URL|API_BASE|API_URL|ENDPOINT/.test(v));
  if (baseVars.length > 0) {
    for (const v of baseVars) env[v] = input.baseUrl;
    withModel();
    return { via: "env", confidence: "documented", env, args, files, notes: ["env " + baseVars.join(", ") + " documented in help"] };
  }

  // 3. a config file
  // Several words can look like the key ("endpoint" in a title); a snake/kebab-case key naming a base (api_base, base-url) is the most specific.
  const keyHits = [...help.matchAll(new RegExp(E.baseUrlKeyRegex, "ig"))];
  const keyMatch = keyHits.find((m) => /base/i.test(m[0])) ?? keyHits.find((m) => /[_-]/.test(m[0])) ?? keyHits[0] ?? null;
  const pathMatch = new RegExp(E.configPathRegex, "i").exec(help);
  const fmtWord = (/\.(json|toml|ya?ml)\b/i.exec(help)?.[1] ?? /\b(json|toml|ya?ml)\b[^\n]{0,20}\bconfig/i.exec(help)?.[1])?.toLowerCase();
  const format: "json" | "toml" | "yaml" = fmtWord === "json" ? "json" : fmtWord === "toml" ? "toml" : "yaml";
  if (keyMatch !== null && (pathMatch !== null || fmtWord !== undefined)) {
    const key = keyMatch[0];
    const entries: Record<string, string> = { [key]: input.baseUrl };
    if (input.model !== undefined && /\bmodel\b/i.test(help)) entries["model"] = input.model;
    const file = join(input.sandboxDir, "config." + (format === "yaml" ? "yaml" : format));
    // A flag documented as `<key=value>` (Codex's `-c, --config <key=value>`) takes one override, not a file: never given the generated file.
    const takesFile = (f: string) => !new RegExp(f.replace(/-/g, "\\-") + "[^\\n]{0,40}<\\s*key\\s*=", "i").test(help) && !/(?:-c,?\s*)?--config\s*<\s*key\s*=/i.test(help);
    const kvFlag = (hasFlag(help, "-c") && /-c,?\s*--config\s*<\s*key\s*=/i.test(help)) ? "-c" : (hasFlag(help, "--config") && /--config\s*<\s*key\s*=/i.test(help)) ? "--config" : undefined;
    if (kvFlag !== undefined && keyMatch !== null) {
      args.push(kvFlag, `${keyMatch[0]}=${input.baseUrl}`);
      if (input.model !== undefined && /\bmodel\b/i.test(help)) args.push(kvFlag, `model=${input.model}`);
      return { via: "flag", confidence: "documented", env, args, files, notes: ["config override " + kvFlag + " passed with " + keyMatch[0]] };
    }
    const configFlag = E.configFlags.find((f) => hasFlag(help, f) && !/^-c$/.test(f) && takesFile(f)) ?? (hasFlag(help, "-c") && /-c,?\s*--config/.test(help) && takesFile("-c") ? "-c" : undefined);
    const configEnv = [...new Set(help.match(new RegExp(E.configEnvRegex, "g")) ?? [])].find((v) => /CONFIG(_FILE)?$/.test(v));
    if (configFlag !== undefined) {
      files.push({ path: file, content: renderConfig(format, entries) });
      args.push(configFlag, file);
      return { via: "config", confidence: "documented", env, args, files, notes: ["config file " + file + " passed with " + configFlag + ", key " + key] };
    }
    if (configEnv !== undefined) {
      files.push({ path: file, content: renderConfig(format, entries) });
      env[configEnv] = file;
      return { via: "config", confidence: "documented", env, args, files, notes: ["config file " + file + " named by env " + configEnv + ", key " + key] };
    }
    if (pathMatch !== null) {
      // The config sits at a fixed place under the home folder: give the CLI a sandbox home instead of touching the real one.
      const rel = pathMatch[0].replace(/^(~|\$HOME|%USERPROFILE%)?[/\\]?/, "");
      const home = join(input.sandboxDir, "home");
      files.push({ path: join(home, rel), content: renderConfig(format, entries) });
      env["HOME"] = home;
      env["USERPROFILE"] = home;
      env["XDG_CONFIG_HOME"] = join(home, ".config");
      notes.push("config at ~/" + rel + " written into a sandbox HOME; the user's real config is untouched");
      return { via: "config", confidence: "documented", env, args, files, notes };
    }
  }

  // 4. conventional variables, low confidence: set only the conventional names (a CLI that ignores them just ignores them)
  for (const v of E.conventionalEnv) env[v] = v === "OLLAMA_HOST" ? input.baseUrl.replace(/\/v1\/?$/, "") : input.baseUrl;
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]) env[k] ??= apiKey;
  notes.push("help documents no base-URL flag, variable or config key: conventional variables set, effect unverified");
  return { via: "conventional-env", confidence: "conventional", env, args, files, notes };
}
