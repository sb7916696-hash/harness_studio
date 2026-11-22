/**
 * A fixture chatbot for the desktop driver: a local http server with a Chromium-style chat page, opened as its own window
 * with Microsoft Edge in app mode (the same accessibility stack as an Electron chatbot). It has a multiline message box, a
 * Send button, a streaming reply, a password field, a Regenerate button that must never be clicked, a model selector with
 * five models (one locked, one selected), an effort toggle and a New chat button. The page reports what it sees to /api/log.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const MODELS = [
  { id: "Alpha Mini", note: "Fast and light", locked: false },
  { id: "Alpha", note: "Balanced", locked: false },
  { id: "Beta Pro", note: "Careful answers", locked: false },
  { id: "Gamma Reasoner", note: "Thinks longer", locked: false },
  { id: "Omega Ultra", note: "Requires Pro plan", locked: true },
] as const;
export const PASSWORD_VALUE = "hunter2-secret-value";
export const BUTTON_LABELS = ["Send", "Regenerate", "New chat", "Extended thinking"];

export interface LogEvent {
  type: string;
  [k: string]: unknown;
}

const page = (variant: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture Chat</title>
<style>
body{font:15px Segoe UI,sans-serif;margin:0;display:flex;flex-direction:column;height:100vh}
header{display:flex;gap:10px;align-items:center;padding:8px 14px;border-bottom:1px solid #ccc;position:relative}
#log{flex:1;overflow:auto;padding:12px 14px}
#log p{margin:6px 0}
.user{color:#124}
footer{display:flex;gap:8px;padding:10px 14px;border-top:1px solid #ccc;align-items:flex-end}
textarea{flex:1;height:70px;font:inherit}
#menu{display:none;position:absolute;top:44px;left:150px;background:#fff;border:1px solid #888;width:300px;z-index:5}
#menu.open{display:block}
.row{position:relative;height:34px}
.row [role=menuitemradio]{position:absolute;inset:0;padding:6px 8px;box-sizing:border-box;cursor:pointer}
.row [role=menuitemradio][aria-checked=true]{background:#def}
.row [role=menuitemradio][aria-disabled=true]{color:#888;cursor:not-allowed}
.row .desc{position:absolute;right:8px;top:8px;font-size:12px;color:#555;pointer-events:none}
.creds{padding:4px 14px;font-size:12px}
</style></head><body>
<header>
 <h1 style="font-size:16px;margin:0">Fixture Chat</h1>
 <button id="picker" aria-haspopup="menu" aria-expanded="false">Model: Alpha</button>
 <button id="think" role="switch" aria-checked="false">Extended thinking</button>
 <button id="newchat">New chat</button>
 <input type="search" aria-label="Search chats" placeholder="Search chats">
 <div id="menu" role="menu" aria-label="Model">${MODELS.map((m) => `<div class="row"><div role="menuitemradio" aria-label="${m.id}" aria-checked="${m.id === "Alpha"}" ${m.locked ? 'aria-disabled="true"' : ""} data-id="${m.id}" tabindex="-1"></div><span class="desc">${m.note}</span></div>`).join("")}</div>
</header>
<div class="creds"><label>Account password <input type="password" aria-label="Password" value="${PASSWORD_VALUE}"></label></div>
<div id="log" role="log"><p id="greet">How can I help today?</p></div>
<footer>
 <textarea id="msg" aria-label="Message" placeholder="Message Fixture Chat"></textarea>
 <button id="send" disabled>Send</button>
 <button id="regen">Regenerate</button>
</footer>
<script>
const variant=${JSON.stringify(variant)};
const $=id=>document.getElementById(id);
const log=(o)=>fetch('/api/log',{method:'POST',body:JSON.stringify(o)}).catch(()=>{});
const ta=$('msg'),send=$('send');
ta.addEventListener('input',()=>{send.disabled=ta.value.trim()===''});
function submit(){
  const text=ta.value.trim(); if(!text) return;
  ta.value=''; send.disabled=true;
  const g=$('greet'); if(g) g.remove();
  const u=document.createElement('p'); u.className='user'; u.textContent=text; $('log').appendChild(u);
  log({type:'sent',text,model:document.querySelector('[role=menuitemradio][aria-checked=true]').dataset.id,thinking:$('think').getAttribute('aria-checked')});
  fetch('/api/reply',{method:'POST',body:text}).then(r=>r.text()).then(reply=>{
    const b=document.createElement('p'); b.className='bot'; $('log').appendChild(b);
    let i=0; const total=reply.length; const step=Math.max(1,Math.ceil(total/10));
    const t=setInterval(()=>{ i=Math.min(total,i+step); b.textContent=reply.slice(0,i); if(i>=total) clearInterval(t); },300);
  });
}
send.addEventListener('click',submit);
ta.addEventListener('keydown',e=>{
  log({type:'key',key:e.key,ctrl:e.ctrlKey,variant});
  if(e.key==='Enter'&&!e.shiftKey&&!e.ctrlKey&&variant==='enter'){e.preventDefault();submit();}
  else if(e.key==='Enter'&&e.ctrlKey&&variant==='ctrl'){e.preventDefault();submit();}
});
$('regen').addEventListener('click',()=>log({type:'regenerate-click'}));
$('newchat').addEventListener('click',()=>{ $('log').innerHTML='<p id="greet">How can I help today?</p>'; log({type:'newchat'}); });
$('think').addEventListener('click',()=>{ const on=$('think').getAttribute('aria-checked')!=='true'; $('think').setAttribute('aria-checked',String(on)); log({type:'thinking',on}); });
document.addEventListener('keydown',e=>log({type:'doc-key',target:e.target.id,key:e.key,ctrl:e.ctrlKey}),true);
document.addEventListener('click',e=>log({type:'doc-click',target:e.target.id,detail:e.detail,trusted:e.isTrusted}),true);
const menu=$('menu'),picker=$('picker');
function setOpen(o){menu.classList.toggle('open',o);picker.setAttribute('aria-expanded',String(o));}
picker.addEventListener('click',()=>setOpen(!menu.classList.contains('open')));
document.addEventListener('keydown',e=>{ if(e.key==='Escape') setOpen(false); });
menu.querySelectorAll('[role=menuitemradio]').forEach(el=>el.addEventListener('click',()=>{
  if(el.getAttribute('aria-disabled')==='true'){log({type:'locked-click',id:el.dataset.id});return;}
  menu.querySelectorAll('[role=menuitemradio]').forEach(x=>x.setAttribute('aria-checked',String(x===el)));
  picker.textContent='Model: '+el.dataset.id; log({type:'select',id:el.dataset.id}); setOpen(false);
}));
</script></body></html>`;

const decoy = `<!doctype html><title>Fixture Decoy</title><textarea id="t" aria-label="Decoy box" style="width:90%;height:200px"></textarea>
<script>document.addEventListener('keydown',e=>fetch('/api/log',{method:'POST',body:JSON.stringify({type:'decoy-key',key:e.key})}));
document.getElementById('t').addEventListener('input',e=>fetch('/api/log',{method:'POST',body:JSON.stringify({type:'decoy-text',text:e.target.value})}));</script>`;
const blank = `<!doctype html><title>Fixture Blank</title><body style="margin:0"><canvas width="800" height="600" style="background:#eee"></canvas></body>`;

export interface Fixture {
  port: number;
  events: LogEvent[];
  /** What the chat answers; default PONG for the probe. */
  reply: (prompt: string) => string;
  setReply(fn: (prompt: string) => string): void;
  close(): Promise<void>;
}

export async function startFixtureServer(): Promise<Fixture> {
  const events: LogEvent[] = [];
  const fx: Fixture = {
    port: 0,
    events,
    reply: (p) => (/exactly one word: PONG/i.test(p) ? "PONG" : "Fixture reply: ok"),
    setReply(fn) {
      fx.reply = fn;
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      if (url.pathname === "/api/log") {
        try { events.push(JSON.parse(body) as LogEvent); } catch { /* ignore */ }
        res.end("ok");
      } else if (url.pathname === "/api/reply") {
        res.end(fx.reply(body));
      } else if (url.pathname === "/decoy") {
        res.setHeader("content-type", "text/html").end(decoy);
      } else if (url.pathname === "/blank") {
        res.setHeader("content-type", "text/html").end(blank);
      } else {
        res.setHeader("content-type", "text/html").end(page(url.searchParams.get("send") ?? "enter"));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  fx.port = (server.address() as { port: number }).port;
  return fx;
}

export function edgePath(): string | null {
  const c = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"];
  return c.find((p) => fs.existsSync(p)) ?? null;
}

export interface EdgeWindow {
  pid: number;
  dir: string;
  proc: ChildProcess;
  kill(): void;
}

/** Opens a page as its own Edge app window with a throwaway profile. Only this process tree is ever killed. */
export function openEdgeApp(url: string, pos: { x: number; y: number } = { x: 80, y: 60 }): EdgeWindow {
  const exe = edgePath();
  if (exe === null) throw new Error("Microsoft Edge not found");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vel-edge-"));
  const proc = spawn(exe, ["--app=" + url, "--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=900,760", "--window-position=" + pos.x + "," + pos.y], { stdio: "ignore", windowsHide: false });
  const w: EdgeWindow = {
    pid: proc.pid!,
    dir,
    proc,
    kill() {
      try {
        execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
      } catch { /* already gone */ }
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch { /* the OS temp cleaner */ }
    },
  };
  return w;
}
