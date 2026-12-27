import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
const EXPECTED = {
  dark: { banner: '/assets/banner-dark.png', snake: '/assets/github-snake-dark.svg', themeColor: '#161616' },
  light: { banner: '/assets/banner-light.png', snake: '/assets/github-snake.svg', themeColor: '#F4F3EF' },
};

function startServer() {
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const file = path.resolve(ROOT, `.${reqPath === '/' ? '/index.html' : reqPath}`);
    if (!file.startsWith(ROOT + path.sep) || !MIME[path.extname(file)] || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function launchBrowser(profileDir) {
  const bin = process.env.CHROME_BIN || 'chromium';
  const proc = spawn(bin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Timed out starting ${bin}: ${stderr}`)), 10_000);
    proc.once('error', (err) => { clearTimeout(timer); reject(err); });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`${bin} exited (${code}): ${stderr}`)); });
  });
  return { proc, wsUrl };
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  const waiters = new Map();
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      msg.error ? entry.reject(new Error(msg.error.message)) : entry.resolve(msg.result);
    } else if (msg.method) {
      for (const fn of waiters.get(msg.method) || []) fn(msg.params);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  const on = (method, fn) => {
    const list = waiters.get(method) || [];
    list.push(fn);
    waiters.set(method, list);
    return () => waiters.set(method, (waiters.get(method) || []).filter((item) => item !== fn));
  };
  return { send, on };
}

// Invariant: preview theme matches #theme-banner/#theme-snake img src, resolved currentSrc,
// and any active <picture><source> srcset under both OS color schemes (guards PR #130).
test('preview theme toggle switches banner and snake without stale OS mismatch', async () => {
  const server = await startServer();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'justcarlson-theme-test-'));
  const { proc, wsUrl } = launchBrowser(profileDir);
  let ws;
  try {
    const url = `http://127.0.0.1:${server.address().port}/index.html`;
    ws = new WebSocket(await wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const cdp = createCdp(ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] }, sessionId);
    cdp.on('Fetch.requestPaused', ({ requestId }) => {
      cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {});
    });

    for (const osScheme of ['dark', 'light']) {
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: osScheme }],
      }, sessionId);
      const loaded = new Promise((resolve) => {
        const off = cdp.on('Page.loadEventFired', (params) => { off(); resolve(params); });
      });
      await cdp.send('Page.navigate', { url }, sessionId);
      await loaded;

      for (const [label, clickTheme, expectedTheme] of [
        ['initial', null, 'dark'],
        ['light', 'light', 'light'],
        ['dark', 'dark', 'dark'],
        ['light-again', 'light', 'light'],
      ]) {
        const evalRes = await cdp.send('Runtime.evaluate', {
          awaitPromise: true,
          returnByValue: true,
          expression: `(async () => {
            const clickTheme = ${JSON.stringify(clickTheme)};
            if (clickTheme) {
              const btn = document.querySelector('[data-theme-set="' + clickTheme + '"]');
              if (!btn) throw new Error('missing theme button: ' + clickTheme);
              btn.click();
            }
            const imgs = [document.getElementById('theme-banner'), document.getElementById('theme-snake')];
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const deadline = Date.now() + 5000;
            while (imgs.some((img) => !img || !img.complete) && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 15));
            }
            await Promise.all(imgs.filter(Boolean).map((img) => img.decode().catch(() => {})));
            await new Promise((r) => requestAnimationFrame(r));
            const toPath = (value) => (value ? new URL(value, location.href).pathname : '');
            return {
              dataTheme: document.documentElement.getAttribute('data-theme'),
              themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
              pressed: [...document.querySelectorAll('[data-theme-set]')].map((b) => [b.getAttribute('data-theme-set'), b.getAttribute('aria-pressed')]),
              assets: [['banner', imgs[0]], ['snake', imgs[1]]].map(([name, img]) => ({
                name,
                srcPath: toPath(img?.getAttribute('src')),
                currentPath: toPath(img?.currentSrc),
                loaded: Boolean(img && img.complete && img.naturalWidth > 0),
                activeSources: [...(img?.closest('picture')?.querySelectorAll('source') || [])]
                  .filter((s) => !s.media || matchMedia(s.media).matches)
                  .map((s) => toPath((s.getAttribute('srcset') || '').trim().split(/\\s+/)[0])),
              })),
            };
          })()`,
        }, sessionId);
        assert.equal(evalRes.exceptionDetails, undefined, evalRes.exceptionDetails?.text);
        const snap = evalRes.result.value;
        const exp = EXPECTED[expectedTheme];
        const ctx = `${osScheme} OS / ${label}`;
        assert.equal(snap.dataTheme, expectedTheme, `${ctx}: data-theme`);
        assert.equal(snap.themeColor, exp.themeColor, `${ctx}: meta theme-color`);
        for (const [btnTheme, pressed] of snap.pressed) {
          assert.equal(pressed, String(btnTheme === expectedTheme), `${ctx}: button ${btnTheme} aria-pressed`);
        }
        for (const asset of snap.assets) {
          const expectedPath = exp[asset.name];
          assert.equal(asset.srcPath, expectedPath, `${ctx}: ${asset.name} src`);
          assert.equal(asset.loaded, true, `${ctx}: ${asset.name} loaded`);
          assert.equal(asset.currentPath, expectedPath, `${ctx}: ${asset.name} currentSrc`);
          for (const sourcePath of asset.activeSources) {
            assert.equal(sourcePath, expectedPath, `${ctx}: ${asset.name} active <source> srcset`);
          }
        }
      }
    }
  } finally {
    ws?.close();
    if (proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => proc.once('exit', resolve));
    }
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
