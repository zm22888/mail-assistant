/**
 * 把 app 的 Web 产物（server/web）同步到 desktop/web，供 Electron 与打包使用。
 *
 * server/web 是生成物（已在 .gitignore 里），所以桌面端构建前必须先同步一次：
 *   cd app && npx expo export --platform web --output-dir ../server/web
 *   cd desktop && npm run sync:web
 */
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname;
const src = path.resolve(here, '..', '..', 'server', 'web');
const dest = path.resolve(here, '..', 'web');

if (!fs.existsSync(path.join(src, 'index.html'))) {
  console.error(`[sync-web] 找不到 Web 产物：${src}`);
  console.error('[sync-web] 先执行：cd app && npx expo export --platform web --output-dir ../server/web');
  process.exit(1);
}

fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, { recursive: true });

let files = 0;
let bytes = 0;
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else {
      files += 1;
      bytes += fs.statSync(p).size;
    }
  }
};
walk(dest);

console.log(`[sync-web] ${src} → ${dest}`);
console.log(`[sync-web] ${files} 个文件，共 ${(bytes / 1024 / 1024).toFixed(2)} MB`);
