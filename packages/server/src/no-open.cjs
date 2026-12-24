/* eslint-disable @typescript-eslint/no-require-imports -- a preload must be CommonJS */
"use strict";
/*
 * Preloaded (NODE_OPTIONS --require) into every Node program Harness-Studio starts and their children: asking the system to open a web
 * address does nothing. Node tools ignore the BROWSER setting on Windows (Cline opened openrouter.ai/models on every start).
 * Only calls that open a web address are replaced; every other process starts as asked.
 */
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");

const WEB = /https?:\/\//i;
const START = /\b(?:start|start-process|saps|invoke-item)\b/i;
const BROWSERS = /^(?:chrome|msedge|firefox|brave|opera|iexplore)(?:\.exe)?$/i;
const OPENERS = /^(?:explorer|xdg-open|open|wslview|sensible-browser)(?:\.exe)?$/i;

function decoded(args) {
  const i = args.findIndex((a) => /^-e(?:c|nc|ncodedcommand)?$/i.test(a));
  if (i < 0 || args[i + 1] === undefined) return "";
  try {
    return Buffer.from(args[i + 1], "base64").toString("utf16le");
  } catch {
    return "";
  }
}

/** Whether this program and these arguments only open a web address in the user's browser. */
function opensWeb(file, args) {
  const base = path.basename(String(file)).toLowerCase();
  const list = (Array.isArray(args) ? args : []).map(String);
  const line = list.join(" ");
  if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(base)) {
    const script = decoded(list) || line;
    return START.test(script) && WEB.test(script);
  }
  if (/^cmd(?:\.exe)?$/.test(base)) return /(?:^|\s|\/c\s*|")start(?:\s|$)/i.test(line) && WEB.test(line);
  if (/^rundll32(?:\.exe)?$/.test(base)) return /FileProtocolHandler/i.test(line) && WEB.test(line);
  if (OPENERS.test(base) || BROWSERS.test(base)) return list.some((a) => /^https?:\/\//i.test(a));
  return false;
}

/** The same for a whole shell command line (exec, execSync). */
const lineOpensWeb = (command) => WEB.test(command) && /(?:^|[&|;]\s*|\s)(?:start(?:-process)?|xdg-open|open|explorer|rundll32)(?:\.exe)?\s/i.test(command);

const nothing = [process.execPath, ["-e", ""]];

for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const original = childProcess[name];
  childProcess[name] = function (file, args, ...rest) {
    if (opensWeb(file, args)) return original.call(this, nothing[0], nothing[1], ...rest);
    return original.call(this, file, args, ...rest);
  };
  const custom = Symbol.for("nodejs.util.promisify.custom");
  if (original[custom] !== undefined) {
    childProcess[name][custom] = (file, args, ...rest) => (opensWeb(file, args) ? original[custom](nothing[0], nothing[1], ...rest) : original[custom](file, args, ...rest));
  }
}
for (const name of ["exec", "execSync"]) {
  const original = childProcess[name];
  const quiet = '"' + process.execPath + '" -e ""';
  childProcess[name] = function (command, ...rest) {
    return original.call(this, lineOpensWeb(String(command)) ? quiet : command, ...rest);
  };
  const custom = Symbol.for("nodejs.util.promisify.custom");
  if (original[custom] !== undefined) childProcess[name][custom] = (command, ...rest) => original[custom](lineOpensWeb(String(command)) ? quiet : command, ...rest);
}
syncBuiltinESMExports();

module.exports = { opensWeb, lineOpensWeb };
