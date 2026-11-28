/**
 * A local page for element selection and redaction tests: ordinary DOM, open and closed shadow DOM (one nested), a same-origin
 * iframe, a REAL cross-origin iframe (a second server on another port), a cross-origin style sheet, and planted secrets in every
 * place a page can hide one (typed field values, hidden inputs, attributes, visible text, URLs, meta, cookies, storage).
 *
 * All geometry is absolute so tests can click known points in the 1280x800 viewport.
 */
import http from "node:http";

export const SECRETS = {
  password: "hunter2-PASSWORD-VALUE",
  hidden: "csrf-HIDDEN-9f8e7d6c",
  card: "4111 1111 1111 1111",
  typed: "tok-typed-secret-value",
  inText: "sk-PLANTEDSECRETKEY1234567890",
  assignment: "hunter2xyz",
  cardText: "4242 4242 4242 4242",
  dataAttr: "DATA-TOKEN-VALUE-77",
  urlToken: "URLTOKEN123456",
  meta: "META-CSRF-SECRET-55",
  cookie: "COOKIE-SECRET-123",
  local: "LOCALSTORAGE-SECRET-456",
  session: "SESSIONSTORAGE-SECRET-789",
  frameSecret: "ghp_FRAMESECRETabcdefghijklmnopqrstuv",
  crossSecret: "CROSS-ORIGIN-FRAME-SECRET-31",
};

/** Points (viewport coordinates) inside each interesting element. */
export const POINTS = {
  plain: { x: 140, y: 80 },
  shadowButton: { x: 100, y: 135 },
  deepChip: { x: 80, y: 175 },
  closedHost: { x: 560, y: 60 },
  frameButton: { x: 100, y: 260 },
  crossFrame: { x: 700, y: 260 },
  password: { x: 150, y: 390 },
  typed: { x: 150, y: 440 },
  card: { x: 150, y: 490 },
  leak: { x: 150, y: 550 },
  tokenDiv: { x: 150, y: 620 },
  link: { x: 665, y: 398 },
};

export function mainHtml(crossUrl) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Browser context fixture</title>
<meta name="csrf-token" content="${SECRETS.meta}">
<link rel="stylesheet" href="${crossUrl}x.css">
<style>
  html, body { margin: 0; font: 16px Arial, sans-serif; background: #fafafa; }
  body { min-height: 1500px; }
  .btn { position: absolute; left: 40px; top: 40px; width: 200px; height: 40px; padding: 6px 12px; background: #2563eb; color: #fff; border: 0; border-radius: 6px; }
  @media (min-width: 400px) { .btn { letter-spacing: 1px; } }
  @media (max-width: 100px) { .btn { display: none; } }
  #toolbar { position: absolute; left: 20px; top: 20px; width: 700px; height: 80px; display: flex; gap: 10px; overflow: hidden; }
  fancy-card { position: absolute; left: 40px; top: 110px; width: 300px; height: 90px; display: block; }
  closed-card { position: absolute; left: 500px; top: 40px; width: 200px; height: 40px; display: block; }
  iframe { position: absolute; border: 1px solid #888; }
  #same { left: 40px; top: 220px; width: 400px; height: 120px; }
  #cross { left: 500px; top: 220px; width: 400px; height: 120px; }
  form { position: absolute; left: 40px; top: 370px; width: 420px; }
  form input { display: block; width: 300px; height: 40px; font-size: 20px; border: 1px solid #333; background: #fff; margin: 0 0 10px; padding: 0 4px; box-sizing: border-box; }
  #leak { position: absolute; left: 40px; top: 540px; width: 600px; margin: 0; }
  #tokdiv { position: absolute; left: 40px; top: 600px; width: 400px; height: 40px; }
  #lnk { position: absolute; left: 650px; top: 390px; }
</style></head>
<body>
<div id="toolbar"><button class="btn" id="plain" aria-label="Plain action">Plain button</button></div>
<fancy-card id="fancy"></fancy-card>
<closed-card id="closed"></closed-card>
<iframe id="same" title="Same origin" src="/frame.html"></iframe>
<iframe id="cross" title="Other origin" src="${crossUrl}cross.html"></iframe>
<form id="login" autocomplete="off">
  <input type="password" id="pw" name="password" aria-label="Password" value="${SECRETS.password}">
  <input type="hidden" name="csrf" value="${SECRETS.hidden}">
  <input type="text" id="tok" name="apitoken" aria-label="Typed token" value="${SECRETS.typed}">
  <input type="text" id="cc" name="cardnumber" autocomplete="cc-number" aria-label="Card number" value="${SECRETS.card}">
</form>
<p id="leak">key ${SECRETS.inText} and password=${SECRETS.assignment} and ${SECRETS.cardText} end</p>
<div id="tokdiv" data-token="${SECRETS.dataAttr}" title="ok">visible holder text</div>
<a id="lnk" href="/x?token=${SECRETS.urlToken}&amp;page=2">a link</a>
<script>
  document.cookie = "session=${SECRETS.cookie}; path=/";
  localStorage.setItem("authToken", "${SECRETS.local}");
  sessionStorage.setItem("sessionKey", "${SECRETS.session}");
  customElements.define("deep-chip", class extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: "open" }); r.innerHTML = '<style>span{display:inline-block;padding:4px 10px;background:#fde68a;border-radius:10px;font-size:14px}</style><span id="chip">Deep chip</span>'; }
  });
  customElements.define("fancy-card", class extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: "open" }); r.innerHTML = '<style>.wrap{padding:10px;background:#e0f2fe;height:70px}button.inner{padding:8px 16px;font-size:15px;color:#0c4a6e}</style><div class="wrap"><button class="inner" id="inner-btn">Shadow button</button><br><deep-chip></deep-chip></div>'; }
  });
  customElements.define("closed-card", class extends HTMLElement {
    constructor() { super(); const r = this.attachShadow({ mode: "closed" }); r.innerHTML = '<button style="width:200px;height:40px">Closed shadow button</button>'; }
  });
</script>
</body></html>`;
}

export const FRAME_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>frame</title>
<style>body{margin:0;background:#ecfccb;font:14px Arial} .fb{position:absolute;left:10px;top:20px;width:150px;height:36px;background:#16a34a;color:#fff;border:0} p{position:absolute;left:10px;top:70px;margin:0}</style></head>
<body><button class="fb" id="frame-btn">Frame button</button><p id="frame-note">inside ${SECRETS.frameSecret}</p></body></html>`;

export const CROSS_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>cross</title></head>
<body style="margin:0;background:#fecaca"><button id="cross-btn" style="margin:20px">Cross frame button</button><p id="cross-secret">${SECRETS.crossSecret}</p></body></html>`;

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

/** Starts the main server and the second-origin server. */
export async function startContextFixture() {
  let crossUrl = "";
  const cross = http.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    if (path === "/x.css") {
      response.writeHead(200, { "content-type": "text/css" });
      response.end(".btn { outline: 0; }");
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(CROSS_HTML);
    }
  });
  await listen(cross);
  crossUrl = "http://127.0.0.1:" + cross.address().port + "/";
  const main = http.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(path === "/frame.html" ? FRAME_HTML : mainHtml(crossUrl));
  });
  await listen(main);
  const url = "http://127.0.0.1:" + main.address().port + "/";
  return {
    url,
    crossUrl,
    close: () =>
      // A browser keeps its connections open: they are dropped, or closing would wait for them.
      Promise.all([main, cross].map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }))).then(() => undefined),
  };
}
