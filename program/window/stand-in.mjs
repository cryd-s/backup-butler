// The stand-in for program.mjs in the TRY build of program/window/try.ts (never in a ZIP). It behaves towards the window
// as the program does with --window: one line `UB-ADRESSE <address>?k=<key>`, the key traded once for a cookie
// (HttpOnly, SameSite=Strict, then 303 to /), a session folder `ub-wiederherstellen-<pid>-sitzung` in the temp folder,
// and the end of its input as the request to end (the folder removed, code 0).
//
// Its page has what the window must handle: two downloads in a new window (only with the cookie, as the program's),
// one with the answer 409, a foreign link in a new window, a navigation to a foreign address in the same window, a
// button that says zurueckholen:an, and a counter that shows the page is still running. The foreign addresses use the
// reserved name example.invalid: nothing can ever answer there.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

/** The two downloads and their sizes in bytes (try.ts expects the same). */
const DOWNLOADS = { 'datei.txt': 4096, 'ordner.zip': 300_000 };

const session = path.join(os.tmpdir(), `ub-wiederherstellen-${process.pid}-sitzung`);
fs.mkdirSync(session, { mode: 0o700 });
fs.writeFileSync(path.join(session, 'pid'), `${process.pid}\n`);
const key = crypto.randomBytes(32).toString('base64url');
const cookie = crypto.randomBytes(32).toString('base64url');
let keyUsed = false;

const page = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><title>Ersatz</title>
<style>
body { background: #0f1b2a; color: #eef3f8; font: 17px "Segoe UI", system-ui, sans-serif; margin: 32px; }
h1 { font-size: 30px; margin: 0 0 20px; }
a, button { display: block; margin: 10px 0; color: #ffb877; font: inherit; }
button { background: #1b3048; color: #eef3f8; border: 1px solid #3a5878; border-radius: 6px; padding: 10px 16px; }
</style></head><body>
<h1>Wo liegen deine Backups?</h1>
<p>Ersatz für das Programm, nur für den Probelauf des Fensters.</p>
<a id="dl" href="/download/datei.txt" target="_blank" rel="noopener noreferrer">Herunterladen (Datei)</a>
<a id="dl2" href="/download/ordner.zip" target="_blank" rel="noopener noreferrer">Herunterladen (ZIP)</a>
<a id="bad" href="/download/fehler" target="_blank" rel="noopener noreferrer">Herunterladen mit Fehler</a>
<a id="ext" href="https://example.invalid/anmelden" target="_blank" rel="noopener noreferrer">Anmeldeseite öffnen</a>
<a id="nav" href="https://example.invalid/weg">Fremde Seite im selben Fenster</a>
<button id="restore" type="button">Zurückholen beginnen</button>
<p id="state">Zähler 0</p>
<script>
window.counter = 0;
setInterval(() => { window.counter++; document.getElementById('state').textContent = 'Zähler ' + window.counter; }, 100);
document.getElementById('restore').addEventListener('click', () => {
  if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage('zurueckholen:an');
});
</script></body></html>`;

function cookieOf(request) {
  const header = request.headers.cookie ?? '';
  return header.split(';').map((part) => part.trim()).find((part) => part.startsWith('ub_ersatz='))?.slice('ub_ersatz='.length) ?? null;
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1/');
  if (url.pathname === '/' && url.searchParams.has('k')) {
    if (!keyUsed && url.searchParams.get('k') === key) {
      keyUsed = true;
      response.writeHead(303, { location: '/', 'set-cookie': `ub_ersatz=${cookie}; HttpOnly; SameSite=Strict; Path=/` });
    } else {
      response.writeHead(303, { location: '/' });
    }
    response.end();
    return;
  }
  if (url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(page);
    return;
  }
  if (url.pathname.startsWith('/download/')) {
    if (cookieOf(request) !== cookie) {
      response.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: { code: 'unauthorized' } }));
      return;
    }
    const name = url.pathname.slice('/download/'.length);
    if (name === 'fehler') {
      response.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: { code: 'target_busy' } }));
      return;
    }
    const size = Object.hasOwn(DOWNLOADS, name) ? DOWNLOADS[name] : undefined;
    if (size !== undefined) {
      const line = Buffer.from(`Inhalt von ${name}\n`);
      const body = Buffer.alloc(size);
      for (let at = 0; at < size; at += line.length) line.copy(body, at, 0, Math.min(line.length, size - at));
      response.writeHead(200, {
        'content-type': 'application/octet-stream', 'content-length': size, 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store',
      });
      response.end(body);
      return;
    }
  }
  response.writeHead(404);
  response.end();
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write('Ersatz bereit\n');
  process.stdout.write(`UB-ADRESSE http://127.0.0.1:${server.address().port}/?k=${key}\n`);
});

let ending = false;
function end() {
  if (ending) return;
  ending = true;
  fs.rmSync(session, { recursive: true, force: true });
  server.closeAllConnections();
  server.close();
  process.stdout.write('Ersatz beendet\n');
  process.exit(0);
}
process.stdin.on('end', end);
process.stdin.on('close', end);
process.stdin.resume();
