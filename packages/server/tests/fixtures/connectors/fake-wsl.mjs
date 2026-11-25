// A fake wsl.exe for tests (local fixture, no real WSL). Behaviour comes from FAKE_WSL_MODE:
//   ok (default)  distros "Ubuntu" and "Debian" (UTF-16LE list, like the real wsl.exe) plus "docker-desktop"; `which mytool` is found in Debian only
//   nodistro      `wsl -l -q` fails: "Windows Subsystem for Linux has no installed distributions."
//   notenabled    `wsl -l -q` fails: the optional component is not enabled
// `wsl -d <distro> --exec <path> <args>` runs a stand-in program: --version / --help print fixed text, everything else is logged.
import fs from "node:fs";

const a = process.argv.slice(2);
const mode = process.env.FAKE_WSL_MODE ?? "ok";
const log = (s) => {
  if (process.env.FAKE_WSL_LOG) fs.appendFileSync(process.env.FAKE_WSL_LOG, s + "\n");
};
log(a.join(" "));
const utf16 = (s) => process.stdout.write(Buffer.from("﻿" + s, "utf16le"));

if (a[0] === "-l" && a[1] === "-q") {
  if (mode === "nodistro") {
    process.stdout.write(Buffer.from("Windows Subsystem for Linux has no installed distributions.\r\n", "utf16le"));
    process.exit(1);
  }
  if (mode === "notenabled") {
    process.stdout.write(Buffer.from("The Windows Subsystem for Linux optional component is not enabled.\r\n", "utf16le"));
    process.exit(1);
  }
  utf16("Ubuntu\r\nDebian\r\ndocker-desktop\r\n");
  process.exit(0);
}

if (a[0] === "-d" && a[2] === "--exec") {
  const distro = a[1];
  const [prog, ...rest] = a.slice(3);
  if (prog === "which") {
    if (rest[0] === "mytool" && distro === "Debian") {
      process.stdout.write("/home/u/.local/bin/mytool\n");
      process.exit(0);
    }
    process.exit(1);
  }
  if (prog === "/home/u/.local/bin/mytool") {
    if (rest.includes("--version")) {
      process.stdout.write("mytool 4.5.6\n");
      process.exit(0);
    }
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write("mytool wsl-only cli\n\nUsage: mytool [options]\n\nOptions:\n  -p, --print <prompt>   Run one prompt and print the answer\n  --version              Print version\n");
      process.exit(0);
    }
    const i = rest.indexOf("-p") >= 0 ? rest.indexOf("-p") : rest.indexOf("--print");
    if (i >= 0) {
      process.stdout.write("WSL-ANSWER: " + rest[i + 1] + "\n");
      process.exit(0);
    }
  }
}
process.stderr.write("fake wsl: unsupported call: " + a.join(" ") + "\n");
process.exit(2);
