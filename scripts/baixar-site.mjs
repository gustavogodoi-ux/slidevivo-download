/** Baixa do site a versão publicada do SlideVivo e confere cada arquivo pelo SHA-256 da lista. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const SITE = process.env.SITE || 'https://slidevivo.vercel.app';

async function get(path) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${SITE}/${path}`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (i === 3) throw new Error(`${path}: ${err.message}`);
      await new Promise((r) => setTimeout(r, i * 2000));
    }
  }
}

const latest = JSON.parse(await get('atualizacao/versao.json'));
const list = JSON.parse(await get('atualizacao/arquivos.json'));
if (!/^\d+\.\d+\.\d+$/.test(latest.version) || latest.version !== list.version) throw new Error('Site no meio de uma publicação. Tente de novo.');
for (const { path } of list.files) {
  if (!/^[\w@.-]+(\/[\w@.-]+)*$/.test(path) || path.split('/').some((p) => /^\.+$/.test(p))) throw new Error(`Caminho estranho: ${path}`);
  // Só a Bíblia Livre (CC BY 4.0) pode ir no instalador público.
  if (/biblia/i.test(path) && path !== 'biblia/blivre.json') throw new Error(`Não pode ir no instalador: ${path}`);
}

rmSync('dist', { recursive: true, force: true });
const pending = [...list.files];
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let f = pending.shift(); f; f = pending.shift()) {
      const buf = await get(f.path);
      if (createHash('sha256').update(buf).digest('hex') !== f.sha256) throw new Error(`Arquivo diferente da lista: ${f.path}`);
      const target = join('dist', f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
    }
  }),
);

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
writeFileSync('package.json', `${JSON.stringify({ ...pkg, version: latest.version }, null, 2)}\n`);
const { added = [], improved = [], fixed = [] } = latest.changes ?? {};
const part = (title, items) => (items.length ? `### ${title}\n${items.map((i) => `- ${i}`).join('\n')}\n\n` : '');
writeFileSync('notas.md', part('Novidades', added) + part('Melhorias', improved) + part('Correções', fixed));
writeFileSync('latest.json', JSON.stringify(latest, null, 2));
console.log(`SlideVivo ${latest.version}: ${list.files.length} arquivos conferidos`);
