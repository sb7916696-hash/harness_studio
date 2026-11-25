import { createRequire } from "node:module";

export interface StructuredPattern {
  id: string;
  flag: string;
  values: string[];
  parser: "ndjson" | "json";
  extraArgs: string[];
}
export interface ApprovalPattern {
  flag: string;
  value?: string;
  risk: "low" | "medium" | "high";
  note: string;
}
export interface DesktopSignature {
  framework: string;
  anyFiles: string[];
  weights?: Record<string, number>;
  note: string;
}
export interface Cookbook {
  version: number;
  subcommands: Record<"acp" | "mcp" | "serve" | "headless", { names: string[]; serveWords?: string[]; portFlags?: string[] }>;
  flags: { acp: { names: string[] }; mcp: { names: string[] }; prompt: { names: string[] } };
  structured: StructuredPattern[];
  approval: ApprovalPattern[];
  readOnlyFlags: Array<{ flag: string; value: string }>;
  cwdFlags: string[];
  sessionFlags: string[];
  ephemeralFlags: string[];
  loginSubcommands: string[];
  patterns: { login: string; payment: string; approval: string; ttyRequired: string; rateLimit: string };
  repl: { promptRegexes: string[]; bracketedPasteOn: string; altScreen: string; exitSequences: string[]; idleMs: number };
  endpoint: {
    baseUrlFlags: string[];
    baseUrlEnvRegex: string;
    apiKeyEnvRegex: string;
    modelFlags: string[];
    configFlags: string[];
    configEnvRegex: string;
    configPathRegex: string;
    baseUrlKeyRegex: string;
    conventionalEnv: string[];
  };
  http: { urlRegex: string; identify: Array<{ id: string; path: string; bodyRegex: string }> };
  desktopSignatures: DesktopSignature[];
  windowClasses: Array<{ regex: string; framework: string }>;
  cdpPorts: number[];
}

const require = createRequire(import.meta.url);
export const COOKBOOK: Cookbook = require("./cookbook.json") as Cookbook;
