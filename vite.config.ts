import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pkg from './package.json';

/**
 * 把 `hanzi-writer-data`（Arphic Public License，只约束数据、不传染代码）随构建
 * 内联进 `dist/hanzi-writer-data/`，让姓名字帖与笔顺查询断网可用；同时把 Arphic
 * 与 LXGW WenKai（OFL）的许可文本一并带进产物，满足再分发时的许可证保留要求。
 */
function copyLocalAssets() {
  let outDir = 'dist';
  return {
    name: 'copy-local-assets',
    apply: 'build' as const,
    configResolved(config: { root: string; build: { outDir: string } }) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const dataSrc = resolve('node_modules/hanzi-writer-data');
      const dataDest = join(outDir, 'hanzi-writer-data');
      mkdirSync(dataDest, { recursive: true });
      for (const entry of readdirSync(dataSrc)) {
        if (!entry.endsWith('.json')) continue;
        cpSync(join(dataSrc, entry), join(dataDest, entry));
      }
      // Arphic 许可随数据一同分发
      cpSync(join(dataSrc, 'ARPHICPL.TXT'), join(dataDest, 'ARPHICPL.TXT'));
      cpSync(join(dataSrc, 'APL'), join(dataDest, 'APL'), { recursive: true });

      // LXGW WenKai（OFL）许可随 webfont 一同分发
      mkdirSync(join(outDir, 'fonts'), { recursive: true });
      cpSync(
        resolve('node_modules/lxgw-wenkai-webfont/OFL.txt'),
        join(outDir, 'fonts', 'OFL-LXGW-WenKai.txt'),
      );
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), copyLocalAssets()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    port: 5178,
    open: false,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          pinyin: ['pinyin-pro'],
          icons: ['lucide-react'],
          docx: ['docx'],
          capture: ['html2canvas'],
        },
      },
    },
  },
});
