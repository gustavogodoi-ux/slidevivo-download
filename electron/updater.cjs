/**
 * Atualização do programa instalado, sem reinstalar.
 *
 * O site publica, a cada versão, /atualizacao/versao.json (número e novidades)
 * e /atualizacao/arquivos.json (lista com tamanho e SHA-256). Nenhum dos dois pede login.
 * Baixamos só o que mudou para <dados do usuário>/updates/<versão> e o programa
 * passa a servir de lá; o que não mudou continua vindo do instalador.
 * Os dados (músicas, cultos, vídeos) não são tocados.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Aumente quando electron/*.cjs mudar de um jeito que exija instalador novo. */
const SHELL = 2;
const VERSION = /^\d+\.\d+\.\d+$/;

/** a > b → positivo. */
function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Caminho simples dentro da pasta da atualização: nada de "..", raiz ou letra de unidade. */
function safePath(p) {
  return typeof p === 'string' && /^[\w@.-]+(\/[\w@.-]+)*$/.test(p) && !p.split('/').some((s) => s === '..' || s === '.');
}

function parseVersion(json) {
  if (!json || !VERSION.test(json.version) || !Number.isInteger(json.shell)) throw new Error('versao.json inválido');
  const notes = Array.isArray(json.notes) ? json.notes.filter((n) => typeof n === 'string').slice(0, 12).map((n) => n.slice(0, 200)) : [];
  return { version: json.version, shell: json.shell, notes };
}

function parseFiles(json, version) {
  if (!json || json.version !== version || !Array.isArray(json.files)) throw new Error('arquivos.json inválido');
  for (const f of json.files) {
    if (!safePath(f.path) || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error('arquivos.json inválido');
  }
  if (!json.files.some((f) => f.path === 'index.html')) throw new Error('arquivos.json sem index.html');
  return json.files;
}

function sameFile(file, hash) {
  try {
    return sha256(fs.readFileSync(file)) === hash;
  } catch {
    return false;
  }
}

/**
 * Baixa e confere uma versão; só aparece em updates/<versão> quando está completa.
 * `get(path)` devolve o conteúdo do arquivo no site (Buffer).
 */
async function download({ version, files, updatesDir, packagedDir, currentDir, get, onProgress, signal }) {
  const tmp = path.join(updatesDir, `${version}.tmp`);
  const final = path.join(updatesDir, version);
  // O que já chegou inteiro numa tentativa anterior é aproveitado.
  fs.mkdirSync(tmp, { recursive: true });
  const write = (rel, buf) => {
    const target = path.join(tmp, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buf);
  };

  const pending = [];
  for (const f of files) {
    const rel = f.path.split('/');
    // index.html sempre vai junto: é ele que decide qual versão abre.
    if (f.path !== 'index.html' && sameFile(path.join(packagedDir, ...rel), f.sha256)) continue;
    if (sameFile(path.join(tmp, ...rel), f.sha256)) continue;
    const current = currentDir ? path.join(currentDir, ...rel) : null;
    if (current && sameFile(current, f.sha256)) write(f.path, fs.readFileSync(current));
    else pending.push(f);
  }

  let done = 0;
  let bytes = 0;
  const totalBytes = pending.reduce((n, f) => n + (Number.isFinite(f.size) ? f.size : 0), 0);
  const worker = async () => {
    for (let f = pending.shift(); f; f = pending.shift()) {
      signal?.throwIfAborted();
      const buf = await get(f.path);
      signal?.throwIfAborted();
      if (sha256(buf) !== f.sha256) throw new Error(`Arquivo chegou diferente: ${f.path}`);
      write(f.path, buf);
      bytes += buf.length;
      onProgress?.(++done, total, bytes, totalBytes);
    }
  };
  const total = pending.length;
  onProgress?.(0, total, 0, totalBytes);
  await Promise.all(Array.from({ length: 6 }, worker));

  // Sobras de uma tentativa de outra lista não entram na versão final.
  const wanted = new Set(files.map((f) => f.path));
  for (const e of fs.readdirSync(tmp, { recursive: true, withFileTypes: true })) {
    const rel = path.relative(tmp, path.join(e.parentPath, e.name)).split(path.sep).join('/');
    if (e.isFile() && !wanted.has(rel)) fs.rmSync(path.join(tmp, rel), { force: true });
  }
  fs.rmSync(final, { recursive: true, force: true });
  fs.renameSync(tmp, final);
  return { dir: final, downloaded: total };
}

/**
 * Qual versão abrir. A atualização só vale se for mais nova que o instalador e
 * se já abriu bem uma vez; depois de 2 aberturas sem sucesso volta ao instalador.
 */
function chooseContent(content, packagedVersion, updatesDir) {
  if (!content || !VERSION.test(content.version ?? '')) return { dir: null, content: null };
  const dir = path.join(updatesDir, content.version);
  const usable = compareVersions(content.version, packagedVersion) > 0 && fs.existsSync(path.join(dir, 'index.html'));
  if (!usable) return { dir: null, content: null };
  if (content.ok) return { dir, content };
  const tries = (content.tries ?? 0) + 1;
  if (tries > 2) return { dir: null, content: { ...content, failed: true } };
  return { dir, content: { ...content, tries } };
}

module.exports = { SHELL, compareVersions, parseVersion, parseFiles, safePath, download, chooseContent };
