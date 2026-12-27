#!/usr/bin/env node
// 一鍵匯出獨立版 bank-agent 到指定資料夾，可直接推進自己的 Private GitHub Repo（不需帶 js/sync-config.js）。
// 用法：node tools/export-bank-agent.js [目標資料夾]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSyncConfig } from '../bank-agent/lib/supa.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export function exportBankAgent(targetDir) {
  const out = path.resolve(ROOT, targetDir || '../moze-bank-agent');
  const srcAgent = path.join(ROOT, 'bank-agent');
  const cfg = readSyncConfig(ROOT);

  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(srcAgent, out, {
    recursive: true,
    filter: p => {
      const rel = path.relative(srcAgent, p).replace(/\\/g, '/');
      // any node_modules (also worker/node_modules), local output, the Worker's local secrets and wrangler state
      return !/(^|\/)node_modules(\/|$)/.test(rel) && !rel.startsWith('output') && !rel.endsWith('.tmp') && !/^worker\/(\.dev\.vars|\.wrangler)(\/|$)/.test(rel);
    },
  });

  // Standalone Supabase config (so js/sync-config.js is not required)
  fs.writeFileSync(path.join(out, 'sync-config.json'), JSON.stringify({ url: cfg.url, key: cfg.key }, null, 2) + '\n');
  fs.writeFileSync(path.join(out, '.gitignore'), 'node_modules/\noutput/\n*.tmp\nworker/.dev.vars\nworker/.wrangler/\n');

  // Adapt .github/workflows/*.yml to run from repo root
  for (const name of ['baozhang-sync.yml']) {
    const wfSrc = path.join(ROOT, '.github', 'workflows', name);
    if (fs.existsSync(wfSrc)) {
      const wfOutDir = path.join(out, '.github', 'workflows');
      fs.mkdirSync(wfOutDir, { recursive: true });
      const wf = fs.readFileSync(wfSrc, 'utf8').replace(/^\s*working-directory:\s*bank-agent\r?\n/gm, '');
      fs.writeFileSync(path.join(wfOutDir, name), wf);
    }
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = exportBankAgent(process.argv[2]);
  console.log(`已匯出獨立版 bank-agent 到：${out}`);
  console.log('\n接下來只要：');
  console.log(`  cd "${out}"`);
  console.log('  git init && git add . && git commit -m "init bank-agent"');
  console.log('  # 推送到你的 Private GitHub Repo，並在 Settings → Secrets 設定 ZXB_EMAIL / ZXB_PASSWORD 與 GSHEET_WEBAPP_URL / GSHEET_WEBAPP_TOKEN，即可每日同步報帳紀錄');
}
