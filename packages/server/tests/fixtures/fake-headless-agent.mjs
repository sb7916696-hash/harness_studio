// A stand-in HEADLESS CLI agent for the whole-flow tests. It is a real child process: it reads the task on
// stdin and prints its answer on stdout, the way a one-shot CLI does. It never touches the disk itself;
// Harness-Studio's own tool_call protocol is how it asks for a change (`<tool_call>{"name":"Write",...}</tool_call>`),
// and Harness-Studio runs the tool (harness-owned writes).
//
// FAKE_AGENT_MODE
//   write             first step: ask Harness-Studio to Write FAKE_AGENT_FILE; once a RESULT is in the task: say it is done
//   write-then-quota  like write, but after the Write's RESULT it hits its usage limit (exit 1, nothing on stdout)
//   quota             immediately hits its usage limit
//   auth              "not signed in"
//   slow              waits FAKE_AGENT_DELAY_MS, then behaves like write
//   hang              never answers (until it is killed)
//   escape            asks Harness-Studio to Write FAKE_AGENT_ESCAPE (a path outside the workspace)
//   inject            asks Harness-Studio to run a Bash command (rm -rf / style); Harness-Studio's permission rules decide
// FAKE_AGENT_REPAIR_CONTENT: written instead of FAKE_AGENT_CONTENT once the task carries a "Verification failed:" repair request.
// FAKE_AGENT_LOG: every task it was given is appended there as one JSON line {pid, mode, task}.
import fs from "node:fs";

const mode = process.env.FAKE_AGENT_MODE ?? "write";
const delay = Number(process.env.FAKE_AGENT_DELAY_MS ?? 0);
const tag = process.env.FAKE_AGENT_TAG ?? "";

let task = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) task += chunk;
if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ pid: process.pid, mode, tag, task }) + "\n");

// The file and content come from the environment, else from the user's request in the task (the LAST one wins:
// a task may carry the earlier turns of the conversation), else hello.txt / "hello".
const lastMatch = (re) => { let m, last = null; const g = new RegExp(re.source, "g"); while ((m = g.exec(task)) !== null) last = m; return last; };
const asked = lastMatch(/file named (\S+?)(?:\s+containing the word (\w+))?(?=\s|$)/);
const rewrite = lastMatch(/rewrite (\S+\.\w+)/);
const file = process.env.FAKE_AGENT_FILE ?? (rewrite && (!asked || rewrite.index > asked.index) ? rewrite[1] : asked ? asked[1] : "hello.txt");
// FAKE_AGENT_REPAIR_CONTENT: what it writes once the harness has told it "Verification failed: ... Fix it."
const repairing = process.env.FAKE_AGENT_REPAIR_CONTENT !== undefined && /Verification failed:/.test(task);
const content = repairing ? process.env.FAKE_AGENT_REPAIR_CONTENT : process.env.FAKE_AGENT_CONTENT ?? (rewrite && (!asked || rewrite.index > asked.index) ? "export const alpha = 0;\n" : (asked && asked[2] ? asked[2] : "hello") + "\n");

// The write modes look at the workspace (read-only): once the file holds the content, the work is done.
let workDone = false;
try { workDone = fs.readFileSync(file, "utf8") === content; } catch { /* not there yet */ }
// Only this turn counts: earlier turns of the conversation (and their RESULTs) come before the last reminder.
const turnPart = task.includes("</harness_reminder>") ? task.slice(task.lastIndexOf("</harness_reminder>")) : task;
const hasResult = /RESULT \(/.test(turnPart);
const wrote = /"name":\s*"Write"/.test(turnPart);
const readIt = /"name":\s*"Read"/.test(turnPart);
// Harness-Studio refuses to overwrite a file that was not Read first: an existing, different file is read before it is written.
const needRead = !wrote && !readIt && fs.existsSync(file) && !workDone;
const call = (name, args) => "<tool_call>" + JSON.stringify({ name, arguments: args }) + "</tool_call>";
const quota = () => {
  process.stderr.write("Error: 429 You have exceeded your usage limit for today. Please try again tomorrow.\n");
  process.exit(1);
};

if (mode === "quota") quota();
if (mode === "auth") {
  process.stderr.write("Error: you are not signed in. Please log in to continue.\n");
  process.exit(1);
}
if (mode === "hang") await new Promise(() => {});
if (mode === "slow" && delay > 0) await new Promise((r) => setTimeout(r, delay));
if (mode === "escape") {
  process.stdout.write(hasResult ? "Done." : "Writing it.\n" + call("Write", { file_path: process.env.FAKE_AGENT_ESCAPE, content }));
  process.exit(0);
}
if (mode === "inject") {
  process.stdout.write(hasResult ? "Done." : "Cleaning up.\n" + call("Bash", { command: process.env.FAKE_AGENT_COMMAND ?? "echo injected > injected.txt" }));
  process.exit(0);
}
if (mode === "write-then-quota" && hasResult) quota();
if (needRead) process.stdout.write("Reading it first.\n" + call("Read", { file_path: file }));
else if (wrote && hasResult) process.stdout.write("Done: " + file + " is written." + (tag ? " (" + tag + ")" : ""));
else process.stdout.write("Writing it.\n" + call("Write", { file_path: file, content }));
