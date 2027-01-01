'use strict';
/**
 * 离线交付端到端测试（TO 独立验证，CDP 零依赖实现）。
 *
 * 用真实 Chromium 经 CDP 驱动 `dist/` 静态产物，网络层由 Fetch 域全量接管：
 *   TC1 断网渲染 —— 全部外联请求直接中止，字帖仍按笔顺完整渲染；
 *   TC2 断网导出 —— 断网状态下导出 PDF，验证 A4 版面与 288 dpi 位图（打印不变形）；
 *   TC3 CDN 兜底 —— 本地数据人为 404 时回退 CDN（mock），其余字仍走本地；
 *   TC4 优雅降级 —— 字库外字符在断网下给出失败提示而不崩溃。
 *
 * 与 `tests/offline-data.test.cjs`（构建产物契约）互补：本测试验证运行时行为。
 *
 * 运行前置：
 *   1. `npm run build:web` 生成 dist/；
 *   2. 可用 Chromium（CHROME_BIN 环境变量，或 Playwright 缓存，或系统 Chrome）；
 *   3. 可选 poppler-utils（pdfinfo/pdfimages）用于 PDF 元数据断言，缺失时仅校验 %PDF 魔数。
 *
 * 运行：`npm run test:e2e`
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DATA_DIR = path.join(DIST, 'hanzi-writer-data');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.TXT': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function hasCmd(cmd) {
  try { execFileSync('which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; }
}

function findChromium() {
  const candidates = [];
  if (process.env.CHROME_BIN) candidates.push(process.env.CHROME_BIN);
  const pw = path.join(os.homedir(), '.cache/ms-playwright');
  if (fs.existsSync(pw)) {
    for (const d of fs.readdirSync(pw).sort().reverse()) {
      candidates.push(
        path.join(pw, d, 'chrome-headless-shell-linux64/chrome-headless-shell'),
        path.join(pw, d, 'chrome-linux64/chrome'),
        path.join(pw, d, 'chrome-linux/chrome'),
      );
    }
  }
  candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

const CHROME = findChromium();
const HAS_POPPLER = hasCmd('pdfinfo') && hasCmd('pdfimages');
const CAN_RUN = Boolean(CHROME) && fs.existsSync(path.join(DIST, 'index.html'));

// ---------- 静态服务器（服务 dist/，记录 404） ----------
function createStaticServer() {
  const log = { missing: [] };
  const server = http.createServer((req, res) => {
    let pathname = decodeURIComponent((req.url || '/').split('?')[0]);
    if (pathname === '/') pathname = '/index.html';
    const file = path.join(DIST, pathname);
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      log.missing.push(pathname);
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return { server, log };
}

// ---------- 极简 CDP 客户端（Node 内置 WebSocket） ----------
class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.handlers = []; }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error('CDP WebSocket connect failed'));
      this.ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id);
          if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
        } else {
          for (const h of this.handlers) h(msg);
        }
      };
    });
  }
  on(fn) { this.handlers.push(fn); return () => { this.handlers = this.handlers.filter((h) => h !== fn); }; }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
}

async function evalJs(cdp, sid, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid);
  if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r.result.value;
}
async function waitFor(cdp, sid, expr, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    const v = await evalJs(cdp, sid, expr).catch(() => false);
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting: ${label || expr}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 与 NameStrokeSheet 模型一致推导期望值：每个汉字 token 生成 N 个 stage 格
 * （N = strokes.length），第 i 格渲染 i 条 path，故 path 总数 = ΣN(N+1)/2。
 */
function expectedStrokeStats(content) {
  const tokens = [...content.replace(/\s/g, '')];
  let glyphCount = 0, pathTotal = 0;
  const perChar = {};
  for (const ch of tokens) {
    const f = path.join(DATA_DIR, `${ch}.json`);
    const n = JSON.parse(fs.readFileSync(f, 'utf8')).strokes.length;
    perChar[ch] = n;
    glyphCount += n;
    pathTotal += (n * (n + 1)) / 2;
  }
  return { glyphCount, pathTotal, perChar };
}

const STROKE_DOM_EXPR = `(() => {
  const svgs = [...document.querySelectorAll('.stroke-glyph')];
  const totalPaths = svgs.reduce((a, s) => a + s.querySelectorAll('path').length, 0);
  const chips = [...document.querySelectorAll('.meta-chip')].map(c => c.textContent.trim());
  const pages = document.querySelectorAll('.sheet-page').length;
  return { glyphs: svgs.length, totalPaths, chips, pages };
})()`;

/** 新建页面：Fetch 域全量接管网络，router(url) 决定 continue/fail/fulfill。 */
async function newRoutedPage(cdp, url, seedState, router) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sid);
  await cdp.send('Runtime.enable', {}, sid);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sid);
  const external = [];
  const off = cdp.on((msg) => {
    if (msg.method !== 'Fetch.requestPaused' || msg.sessionId !== sid) return;
    const p = msg.params;
    const route = router(p.request.url);
    (async () => {
      try {
        if (route.action === 'continue') {
          await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sid);
        } else if (route.action === 'fail') {
          external.push(p.request.url);
          await cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' }, sid);
        } else if (route.action === 'fulfill') {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: route.code,
            responseHeaders: [
              { name: 'content-type', value: route.type || 'application/json' },
              { name: 'access-control-allow-origin', value: '*' },
            ],
            body: Buffer.from(route.body).toString('base64'),
          }, sid);
        }
      } catch { /* 页面跳转后请求可能已失效 */ }
    })();
  });
  if (seedState) {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('copycraft', ${JSON.stringify(JSON.stringify(seedState))});`,
    }, sid);
  }
  await cdp.send('Page.navigate', { url }, sid);
  const close = async () => { off(); await cdp.send('Target.closeTarget', { targetId }).catch(() => {}); };
  return { sid, external, close };
}

test('CopyCraft 离线交付 E2E（断网渲染 / 断网导出 / CDN 兜底 / 降级）', { timeout: 300_000, skip: !CAN_RUN && '需要 dist 产物与 Chromium（见文件头说明）' }, async (t) => {
  const { server, log: serverLog } = createStaticServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copycraft-e2e-dl-'));
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copycraft-e2e-chrome-'));
  const proc = spawn(CHROME, [
    '--headless', '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', `--user-data-dir=${userDir}`, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
    proc.on('exit', () => reject(new Error('chromium exited early')));
    setTimeout(() => reject(new Error('chromium DevTools ws timeout')), 15_000);
  });
  const cdp = new CDP(wsUrl);
  await cdp.connect();

  try {
    // ---------------- TC1/TC2 断网 ----------------
    const offlineRouter = (url) => (url.startsWith(origin) ? { action: 'continue' } : { action: 'fail' });
    const content = '王羲之\n書龍'; // 刻意与开发自测样例（倪希米…）不同
    const exp = expectedStrokeStats(content);
    const seed = { state: { activeType: 'name', language: 'zh-CN', contents: { name: content } }, version: 3 };
    const pg = await newRoutedPage(cdp, `${origin}/index.html`, seed, offlineRouter);
    await waitFor(cdp, pg.sid, `!!document.querySelector('.meta-chip.is-green')`, 20_000, '笔顺就绪 chip');
    const dom = await evalJs(cdp, pg.sid, STROKE_DOM_EXPR);

    await t.test('TC1 断网渲染：按笔顺完整渲染且零外联数据请求', () => {
      assert.ok(dom.chips.some((c) => c.includes('按笔顺')), `chips=${JSON.stringify(dom.chips)}`);
      assert.equal(dom.glyphs, exp.glyphCount, `stroke-glyph 格数 perChar=${JSON.stringify(exp.perChar)}`);
      assert.equal(dom.totalPaths, exp.pathTotal, '逐笔 path 总数应等于 ΣN(N+1)/2');
      const cdnTried = pg.external.filter((u) => /jsdelivr|unpkg/.test(u));
      assert.deepEqual(cdnTried, [], '断网下不应尝试任何 CDN 数据请求');
      const nonAnalytics = pg.external.filter((u) => !/aptabase/.test(u));
      assert.deepEqual(nonAnalytics, [], '除埋点外不应有任何外联请求');
      assert.deepEqual(serverLog.missing, [], `本地资源 404: ${serverLog.missing.join(',')}`);
    });

    let pdfFile = null;
    await t.test('TC2 断网导出：PDF 为 A4 版面', async () => {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });
      await evalJs(cdp, pg.sid, `document.querySelector('.export-caret').click()`);
      await waitFor(cdp, pg.sid, `!!document.querySelector('.export-menu [role=menuitem]')`, 5_000, '导出菜单');
      await evalJs(cdp, pg.sid, `[...document.querySelectorAll('.export-menu [role=menuitem]')].find(b => b.textContent.includes('PDF')).click()`);
      // headless 下中文文件名可能被改为 'download'，按 %PDF 魔数判定
      for (let i = 0; i < 360 && !pdfFile; i++) {
        await sleep(500);
        const done = fs.readdirSync(downloadDir).filter((f) => !f.endsWith('.crdownload')).find((f) => {
          const fp = path.join(downloadDir, f);
          try { return fs.statSync(fp).size > 10_000 && fs.readFileSync(fp).subarray(0, 5).toString() === '%PDF-'; } catch { return false; }
        });
        if (done) pdfFile = path.join(downloadDir, done);
      }
      assert.ok(pdfFile, '断网导出 180s 内未产生 PDF 下载');
      if (HAS_POPPLER) {
        const info = execFileSync('pdfinfo', [pdfFile], { encoding: 'utf8' });
        const m = /Page size:\s*([\d.]+) x ([\d.]+) pts/.exec(info);
        assert.ok(m && Math.abs(+m[1] - 595.28) < 1 && Math.abs(+m[2] - 841.89) < 1, `应为 A4 版面: ${m && m[0]}`);
      }
    });

    await t.test('TC2 断网导出：位图 288 dpi（打印不变形）', { skip: !HAS_POPPLER && '需要 poppler-utils' }, () => {
      assert.ok(pdfFile, '依赖 TC2 导出成功');
      const imgs = execFileSync('pdfimages', ['-list', pdfFile], { encoding: 'utf8' });
      const line = imgs.trim().split('\n').find((l) => /^\s*\d+\s+\d+\s+image/.test(l)) || '';
      const cols = line.trim().split(/\s+/);
      const [xppi, yppi] = [+cols[cols.length - 4], +cols[cols.length - 3]];
      assert.equal(xppi, 288, `x-ppi=${xppi}`);
      assert.equal(yppi, 288, `y-ppi=${yppi}`);
    });
    await pg.close();

    // ---------------- TC3 本地缺失 → CDN 兜底 ----------------
    await t.test('TC3 本地数据缺失时回退 CDN，其余字仍走本地', async () => {
      const content3 = '羲龍\n龍';
      const exp3 = expectedStrokeStats(content3);
      const xiJson = fs.readFileSync(path.join(DATA_DIR, '羲.json'), 'utf8');
      const cdnHits = [];
      const router = (url) => {
        if (url.startsWith(origin)) {
          if (url.includes('hanzi-writer-data/') && url.endsWith(`${encodeURIComponent('羲')}.json`)) {
            return { action: 'fulfill', code: 404, body: 'not found' }; // 人为制造本地缺失
          }
          return { action: 'continue' };
        }
        if (/cdn\.jsdelivr\.net/.test(url)) { cdnHits.push(url); return { action: 'fulfill', code: 200, body: xiJson }; }
        return { action: 'fail' };
      };
      const seed3 = { state: { activeType: 'name', language: 'zh-CN', contents: { name: content3 } }, version: 3 };
      const pg3 = await newRoutedPage(cdp, `${origin}/index.html`, seed3, router);
      await waitFor(cdp, pg3.sid, `!!document.querySelector('.meta-chip.is-green')`, 20_000, '兜底后笔顺就绪');
      const dom3 = await evalJs(cdp, pg3.sid, STROKE_DOM_EXPR);
      assert.equal(dom3.glyphs, exp3.glyphCount);
      assert.equal(dom3.totalPaths, exp3.pathTotal);
      assert.equal(cdnHits.length, 1, `应只回退一次 CDN: ${cdnHits.join(',')}`);
      assert.ok(cdnHits[0].includes(encodeURIComponent('羲')), 'CDN 请求应针对缺失的「羲」');
      await pg3.close();
    });

    // ---------------- TC4 字库外字符断网降级 ----------------
    await t.test('TC4 字库外字符断网：提示加载失败且不崩溃', async () => {
      const seed4 = { state: { activeType: 'name', language: 'zh-CN', contents: { name: '龘\n龘' } }, version: 3 };
      const pg4 = await newRoutedPage(cdp, `${origin}/index.html`, seed4, offlineRouter);
      await waitFor(cdp, pg4.sid, `document.querySelectorAll('.sheet-page').length > 0`, 15_000, '页面渲染');
      await waitFor(cdp, pg4.sid, `[...document.querySelectorAll('.meta-chip')].some(c => c.textContent.includes('笔顺加载失败'))`, 20_000, '笔顺失败提示');
      const dom4 = await evalJs(cdp, pg4.sid, STROKE_DOM_EXPR);
      const bodyText = await evalJs(cdp, pg4.sid, `document.querySelector('.sheet-page').textContent`);
      assert.equal(dom4.glyphs, 0, '无笔顺数据时不渲染 stroke-glyph');
      assert.ok(bodyText.includes('龘'), '字符本体仍应渲染');
      await pg4.close();
    });
  } finally {
    proc.kill('SIGKILL');
    server.close();
  }
});
