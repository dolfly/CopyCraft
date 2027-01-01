'use strict';
/**
 * 离线交付契约测试：验证 `dist/` 内联的笔顺数据与字体/许可资源齐全、结构合法。
 * 依赖 `npm run build:web` 先生成 dist（本地自测与 CI 均在建后运行）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dist = path.join(__dirname, '..', 'dist');
const dataDir = path.join(dist, 'hanzi-writer-data');

function strokeFile(char) {
  // 磁盘上文件名是原始 UTF-8 字符（如 `你.json`）；运行时 fetch 用的是
  // encodeURIComponent(char)，由静态服务器把 `%E4%BD%A0` 解回 `你` 后命中同文件。
  return path.join(dataDir, `${char}.json`);
}

test('dist bundles hanzi-writer-data locally (offline usable)', () => {
  assert.ok(
    fs.existsSync(dataDir),
    'dist/hanzi-writer-data/ missing — run `npm run build:web` first',
  );
  const samples = ['倪', '希', '米', '永', '龙', '龍', '你', '好', '国'];
  const missing = [];
  const invalid = [];
  for (const ch of samples) {
    const file = strokeFile(ch);
    if (!fs.existsSync(file)) {
      missing.push(ch);
      continue;
    }
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data.strokes) || data.strokes.length === 0) invalid.push(ch);
  }
  assert.deepStrictEqual(missing, [], `missing bundled stroke data for: ${missing.join(' ')}`);
  assert.deepStrictEqual(invalid, [], `invalid stroke data for: ${invalid.join(' ')}`);
});

test('licenses are bundled for redistribution', () => {
  assert.ok(
    fs.existsSync(path.join(dataDir, 'ARPHICPL.TXT')),
    'Arphic license (hanzi-writer-data) must be bundled',
  );
  assert.ok(
    fs.existsSync(path.join(dist, 'fonts', 'OFL-LXGW-WenKai.txt')),
    'OFL license (LXGW WenKai) must be bundled',
  );
});

test('LXGW WenKai webfont subsets are bundled under dist/assets', () => {
  const assets = path.join(dist, 'assets');
  assert.ok(fs.existsSync(assets), 'dist/assets/ missing');
  const woff2 = fs.readdirSync(assets).filter((f) => /lxgwwenkai.*\.woff2$/i.test(f));
  assert.ok(woff2.length > 0, 'LXGW WenKai woff2 subsets must be bundled');
});
