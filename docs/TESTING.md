# 测试说明（离线交付）

本文档是 DO-900 三个补丁（288 dpi 导出、内嵌楷体 webfont、笔顺数据内联）的测试口径，
与 `tests/license.test.cjs`（许可契约）并列，由测试侧独立维护。

## 验收标准映射

| 验收标准 | 覆盖用例 | 判定方式 |
| --- | --- | --- |
| A4 字帖 PDF 含笔顺、288 dpi 打印不变形 | TC1 / TC2 | DOM 逐笔计数 == 数据推导；`pdfimages` 位图 288×288 ppi、A4 版面 |
| 断网可用 | TC1 / TC2 / TC4 | 网络层全量接管、外联一律中止，功能仍完整 |

## 用例

- `tests/offline-data.test.cjs`（`npm run test:offline`，CI 门禁）：构建产物契约 ——
  `dist/hanzi-writer-data/` 全量内联、Arphic/OFL 许可随产物分发、LXGW WenKai woff2 子集入 `dist/assets`。
- `tests/e2e-offline.test.cjs`（`npm run test:e2e`，本地/验收运行）：真实 Chromium 经 CDP 驱动 `dist/`，
  Fetch 域接管全部网络请求：
  - **TC1 断网渲染**：外联请求全部中止，字帖（`王羲之\n書龍`，刻意区别于开发自测样例）按笔顺完整渲染；
    stroke-glyph 格数与逐笔 path 总数均与 `hanzi-writer-data` 数据推导一致（ΣN(N+1)/2）；零 CDN 请求、除埋点外零外联、本地零 404。
  - **TC2 断网导出**：断网状态导出 PDF，A4（595.28×841.89 pt）、位图 288×288 ppi。
  - **TC3 CDN 兜底**：人为将「羲」本地数据 404，运行时回退首个 CDN（mock 应答）一次且仅一次，
    其余字仍走本地；渲染结果与数据推导一致。
  - **TC4 优雅降级**：字库外字符（如「龘」）断网下显示「笔顺加载失败」提示，页面不崩溃、字符本体仍渲染。

## 运行

```bash
npm run build:web        # 先生成 dist/
npm run test:license     # 许可契约（CI）
npm run test:offline     # 离线交付契约（CI）
npm run test:e2e         # 端到端（需 Chromium，可选 poppler-utils）
```

`test:e2e` 依赖：Chromium（`CHROME_BIN` 环境变量 / Playwright 缓存 / 系统 Chrome 任一）；
poppler-utils（`pdfinfo`/`pdfimages`）用于 PDF 元数据断言，缺失时仅校验 `%PDF` 魔数。
该用例不进 CI（需要浏览器二进制），验收或回归时本地运行。
