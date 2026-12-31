// Local web server with the pages the test suite drives, plus a minimal
// forward proxy used to prove that traffic really goes through a proxy.
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

export const GZIP_TEXT = "deepfox gzip body ".repeat(200) + "END";

export function startSite() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: body.toString("utf8") });
      const html = (title, content, headers = {}) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...headers });
        res.end(page(title, content));
      };
      const port = server.address().port;
      switch (url.pathname) {
        case "/":
          return html("Home", `<h1>Welcome</h1><p>Intro text here.</p><a id="formlink" href="/form">Go to form</a> <a href="/dialogs">Dialogs</a><img alt="logo" src="/pixel.png">`);
        case "/form":
          return html(
            "Form",
            `<h2>Sign up</h2>
             <form method="post" action="/echo">
               <label for="name">Full name</label> <input id="name" name="name">
               <input name="email" type="email" placeholder="Email address">
               <input name="pw" type="password" aria-label="Password">
               <textarea name="bio" placeholder="Bio"></textarea>
               <select name="plan" id="plan"><option value="free">Free</option><option value="pro">Pro</option><option value="ent">Enterprise</option></select>
               <label><input type="checkbox" name="tos" value="yes"> Accept terms</label>
               <label><input type="radio" name="color" value="red"> Red</label>
               <label><input type="radio" name="color" value="blue"> Blue</label>
               <div id="rich" contenteditable="true" style="border:1px solid #888;min-height:20px"></div>
               <button type="submit" id="go">Create account</button>
             </form>`
          );
        case "/orders":
          return html(
            "Orders",
            `<h1>Orders</h1><table><thead><tr><th>Order</th><th>Customer</th><th>State</th></tr></thead><tbody>${["Ann|paid", `Bob|${url.search === "?later" ? "paid" : "late order"}`, "Cleo|paid"]
              .map((x, i) => `<tr><td>#${i + 1}</td><td>${x.split("|")[0]}, customer since 201${i}, lives in a long street with many houses and trees</td><td>${x.split("|")[1]}</td><td><button onclick="document.title='opened ${i + 1}'">Open</button></td></tr>`)
              .join("")}</tbody></table><p>password: hunter2secret, card 4111 1111 1111 1111, session eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk</p>
             ${url.search === "?later" ? `<p id=n></p><script>setTimeout(() => (n.textContent = "Ada Lovelace has arrived"), 1500)</script>` : ""}`
          );
        case "/hidden":
          return html(
            "Hidden",
            `<div style="display:contents"><p>inside contents</p></div><div style="height:3000px"></div><section style="content-visibility:auto"><p>far below</p></section>
             <pre><b>import</b> <b>requests</b></pre><x-card style="display:block">custom one</x-card><x-card style="display:block">custom two</x-card>
             <p style="display:none">really hidden</p><p>${Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ")}</p><ul>${Array.from({ length: 12 }, (_, i) => `<li>entry ${i} with a text that is long enough to stand alone as a unit of its own, more or less so</li>`).join("")}</ul>`
          );
        case "/slowpicture":
          return html("Slow picture", `<p>readable at once</p><img src="/slowpng">`);
        case "/slowpng":
          return setTimeout(() => (res.writeHead(404), res.end()), 2000);
        case "/ajax":
          return html(
            "Ajax",
            `<button id=more onclick="fetch('/slowdata').then(r => r.text()).then(t => (list.textContent = t))">more</button><p id=list></p><button id=login onclick="fetch('/slowdata').then(() => location.assign('/form'))">sign in</button>`
          );
        case "/slowdata":
          return setTimeout(() => (res.writeHead(200, { "Content-Type": "text/plain" }), res.end("more came")), 350);
        case "/echo": {
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ method: req.method, path: req.url, headers: req.headers, body: body.toString("utf8") }));
        }
        case "/echo-page":
          return html("Echo", `<pre id="out">${JSON.stringify({ method: req.method, headers: req.headers, body: body.toString("utf8") }).replace(/</g, "&lt;")}</pre>`);
        case "/gzip": {
          const gz = zlib.gzipSync(Buffer.from(GZIP_TEXT));
          res.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": "gzip", "Content-Length": gz.length });
          return res.end(gz);
        }
        case "/redirect":
          res.writeHead(302, { Location: "/" });
          return res.end();
        case "/setcookie":
          return html("Cookie", "<p>cookie set</p>", { "Set-Cookie": ["sid=abc123; Path=/; HttpOnly", "theme=dark; Path=/"] });
        case "/dialogs":
          return html(
            "Dialogs",
            `<button id="a" onclick="alert('hello alert'); document.getElementById('out').textContent='alert done'">Alert</button>
             <button id="c" onclick="document.getElementById('out').textContent='confirm:' + confirm('are you sure?')">Confirm</button>
             <button id="p" onclick="document.getElementById('out').textContent='prompt:' + prompt('your name?', 'anon')">Prompt</button>
             <div id="out"></div>`
          );
        case "/frames":
          return html("Frames", `<h1>Outer</h1><iframe id="f" src="http://localhost:${port}/inner" width="400" height="200"></iframe>`);
        case "/inner":
          return html("Inner", `<button id="ib" onclick="this.textContent='inner clicked'">Inner button</button><input id="ii" placeholder="Inner input">`);
        case "/slow":
          setTimeout(() => html("Slow", "<p>finally</p>"), Number(url.searchParams.get("ms") ?? 1500));
          return undefined;
        case "/big":
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          return res.end(Buffer.alloc(2 * 1024 * 1024, 0x41));
        case "/shadow":
          return html(
            "Shadow",
            `<my-widget></my-widget><div id="out"></div>
             <script>customElements.define('my-widget', class extends HTMLElement { constructor() { super(); const r = this.attachShadow({mode:'closed'}); r.innerHTML = '<button id="sb">Shadow button</button>'; r.querySelector('button').onclick = () => document.getElementById('out').textContent = 'shadow clicked'; } });</script>`
          );
        case "/spa":
          return html(
            "Spa",
            `<button id="load" onclick="setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Late content arrived'; document.body.append(d); }, 600)">Load more</button>
             <button id="push" onclick="history.pushState({}, '', '/spa/next'); document.title = 'Spa next'">Push state</button>
             <button id="fetch" onclick="fetch('/echo', {method:'POST', headers:{'Content-Type':'application/json','X-From':'page'}, body: JSON.stringify({hello:'world'})}).then(r => r.json()).then(j => document.getElementById('res').textContent = j.body)">Fetch</button>
             <div id="res"></div>`
          );
        case "/spa/next":
          return html("Spa next", "<p>next</p>");
        case "/keys":
          return html(
            "Keys",
            `<input id="k" autofocus><pre id="log"></pre>
             <script>const log = []; for (const t of ['keydown','keypress','beforeinput','input','keyup','click','mousedown','mouseup','focus','blur']) document.getElementById('k').addEventListener(t, e => { log.push(t + ':' + (e.key ?? e.inputType ?? '') + ':' + e.isTrusted); window.eventLog = log; });
             window.eventLog = log; window.hasFocusAtLoad = document.hasFocus();</script>`
          );
        case "/upload":
          return html("Upload", `<input type="file" id="file" onchange="document.getElementById('out').textContent = [...this.files].map(f => f.name + ':' + f.size).join(',')"><input type="file" id="multi" multiple><div id="out"></div>`);
        case "/console":
          return html("Console", `<script>console.log('log from page', {n: 42}); console.warn('warn from page'); console.error('error from page'); setTimeout(() => { undefinedFunctionCall(); }, 0);</script>`);
        case "/long":
          return html("Long", `<div style="height:3000px;background:linear-gradient(#fff,#88f)">top</div><button id="bottom" onclick="this.textContent='bottom clicked'">Bottom button</button>`);
        case "/cover":
          return html("Cover", `<button id="under" onclick="this.textContent='under clicked'">Under</button><div id="overlay" style="position:fixed;inset:0;background:rgba(0,0,0,.4)" onclick="this.dataset.hit='1'"></div>`);
        case "/download":
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="file.bin"' });
          return res.end(Buffer.from("downloaded-bytes"));
        case "/pixel.png":
          res.writeHead(200, { "Content-Type": "image/png" });
          return res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
        case "/storage":
          return html("Storage", `<script>localStorage.setItem('fromPage', 'yes'); sessionStorage.setItem('s', '1');</script>`);
        case "/beforeunload":
          return html("Leave", `<input id="x"><script>addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'x'; });</script>`);
        default:
          res.writeHead(404, { "Content-Type": "text/html" });
          return res.end(page("Not found", "<h1>404</h1>"));
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, base: `http://127.0.0.1:${port}`, requests, close: () => new Promise(r => server.close(r)) });
    });
  });
}

/**
 * Tiny forward proxy: answers plain-HTTP proxy requests itself (so even an
 * unresolvable host "works"), and tunnels CONNECT. Records what it saw.
 */
export function startProxy() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(200, { "Content-Type": "text/html", "X-Via": "deepfox-test-proxy" });
    res.end(page("Proxied", `<p id="via">served by test proxy for ${req.url}</p>`));
  });
  server.on("connect", (req, socket) => {
    seen.push({ method: "CONNECT", url: req.url });
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}`, seen, close: () => new Promise(r => server.close(r)) });
    });
  });
}
