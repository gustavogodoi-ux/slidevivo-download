/**
 * SlideVivo instalado (Windows). Tudo roda e fica guardado neste computador:
 * os arquivos do sistema vêm do instalador (app://slidevivo) e os dados
 * (músicas, cultos, vídeos, Bíblias) ficam na pasta do usuário.
 */
const { app, BrowserWindow, Menu, dialog, ipcMain, net, powerSaveBlocker, protocol, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const updater = require('./updater.cjs');

const ORIGIN = 'app://slidevivo';
const DIST = path.join(__dirname, '..', 'dist');
const configFile = () => path.join(app.getPath('userData'), 'desktop.json');

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch {
    return {};
  }
}
function writeConfig(patch) {
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify({ ...readConfig(), ...patch }));
  } catch (err) {
    console.error('[config]', err);
  }
}

const compatMode = readConfig().compatMode === true;
if (compatMode) app.disableHardwareAcceleration();
// Vídeo com som no telão sem precisar clicar nele.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// O Windows não pode "adormecer" o telão quando o operador usa outra janela.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
]);

// ---- Versão em uso: a do instalador ou a última atualização baixada ----
const SITE = (!app.isPackaged && process.env.SLIDEVIVO_SITE) || 'https://slidevivo.vercel.app';
const updatesDir = () => path.join(app.getPath('userData'), 'updates');
let contentDir = null;
let contentVersion = app.getVersion();

function selectContent() {
  const saved = readConfig().content;
  const chosen = updater.chooseContent(saved, app.getVersion(), updatesDir());
  contentDir = chosen.dir;
  contentVersion = chosen.dir ? chosen.content.version : app.getVersion();
  if (saved) writeConfig({ content: chosen.content });
}

/** Serve os arquivos de dist/; rotas do app (/telao, /palco…) caem no index.html. */
function serve(request) {
  const url = new URL(request.url);
  if (url.host !== 'slidevivo') return new Response('', { status: 404 });
  const roots = contentDir ? [contentDir, DIST] : [DIST];
  for (const root of roots) {
    const wanted = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
    if (wanted !== root && !wanted.startsWith(root + path.sep)) return new Response('', { status: 403 });
    if (fs.existsSync(wanted) && fs.statSync(wanted).isFile()) return net.fetch(pathToFileURL(wanted).toString());
  }
  if (path.extname(url.pathname)) return new Response('', { status: 404 });
  return net.fetch(pathToFileURL(path.join(roots[0], 'index.html')).toString());
}

const isOwn = (url) => url === ORIGIN || url.startsWith(`${ORIGIN}/`);

const webPreferences = {
  preload: path.join(__dirname, 'preload.cjs'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  backgroundThrottling: false,
};

let operator = null;

/** Monitor do projetor: o primeiro que não é o do painel. */
function outputDisplay() {
  const here = operator ? screen.getDisplayMatching(operator.getBounds()) : screen.getPrimaryDisplay();
  return screen.getAllDisplays().find((d) => d.id !== here.id) ?? null;
}

function outputOptions(url) {
  const { pathname } = new URL(url);
  const title = pathname === '/palco' ? 'SlideVivo — Palco' : 'SlideVivo — Telão';
  const base = { title, backgroundColor: '#000000', autoHideMenuBar: true, webPreferences };
  const display = pathname === '/telao' ? outputDisplay() : null;
  if (!display) return { ...base, width: 1280, height: 720 };
  return { ...base, ...display.bounds, frame: false, fullscreen: true };
}

let loginWindow = null;
let openingLogin = false;

function secure(contents) {
  if (openingLogin) return secureLogin(contents);
  contents.setWindowOpenHandler(({ url }) => {
    if (isOwn(url)) return { action: 'allow', overrideBrowserWindowOptions: outputOptions(url) };
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isOwn(url)) event.preventDefault();
  });
}

function createOperator() {
  operator = new BrowserWindow({
    title: 'SlideVivo',
    width: 1440,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: '#0b0d12',
    webPreferences,
  });
  operator.once('ready-to-show', () => {
    operator.maximize();
    operator.show();
  });
  // Fechar o painel durante o culto apaga o telão: confirma antes.
  operator.on('close', (event) => {
    if (BrowserWindow.getAllWindows().length < 2) return;
    const choice = dialog.showMessageBoxSync(operator, {
      type: 'question',
      buttons: ['Continuar no culto', 'Fechar tudo'],
      defaultId: 0,
      cancelId: 0,
      message: 'O telão está aberto. Fechar o SlideVivo?',
      detail: 'O telão e o palco também serão fechados.',
    });
    if (choice === 0) event.preventDefault();
  });
  operator.on('closed', () => {
    operator = null;
    app.quit();
  });
  void operator.loadURL(`${ORIGIN}/`);
}

// ---- Atualização ----
const updateSession = () => session.fromPartition('persist:atualizacao');
let available = null;
let updating = false;
/** Cancela o download em andamento. */
let stopDownload = null;

const tell = (state) => operator && !operator.isDestroyed() && operator.webContents.send('slidevivo:update', state);

/** A janela de login só navega dentro do nosso site. */
function secureLogin(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== new URL(SITE).origin) event.preventDefault();
  });
}

async function siteFetch(file, { timeout = 60_000, signal } = {}) {
  return updateSession().fetch(`${SITE}/${file}`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]) });
}

async function checkUpdate(manual) {
  if (updating) return;
  if (manual) tell({ status: 'checking' });
  try {
    const res = await siteFetch('atualizacao/versao.json', { timeout: manual ? 12_000 : 4000 });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const latest = updater.parseVersion(await res.json());
    const failed = readConfig().content;
    const newer = updater.compareVersions(latest.version, contentVersion) > 0;
    // Versão que já não abriu neste computador só volta se a pessoa procurar.
    if (!newer || (!manual && failed?.failed && failed.version === latest.version)) {
      if (manual) tell({ status: 'current', version: contentVersion });
      return;
    }
    // Já baixada, só falta reabrir o programa.
    if (failed?.version === latest.version && !failed.failed && failed.version !== contentVersion) {
      tell({ status: 'ready', version: latest.version, canRestart: true });
      return;
    }
    available = latest;
    tell({ status: 'available', version: latest.version, notes: latest.notes, needsInstaller: latest.shell > updater.SHELL });
  } catch (err) {
    console.error('[atualização]', err);
    if (manual) tell({ status: 'error', message: 'Confira a internet deste computador.' });
  }
}

/** Login do próprio site, numa janela pequena. Resolve true quando entrou. */
function askLogin() {
  return new Promise((resolve) => {
    const ses = updateSession();
    let ok = false;
    openingLogin = true;
    loginWindow = new BrowserWindow({
      parent: operator ?? undefined,
      modal: true,
      width: 460,
      height: 520,
      title: 'SlideVivo — Entrar',
      backgroundColor: '#0b0d12',
      autoHideMenuBar: true,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    openingLogin = false;
    const onCookie = (_event, cookie, _cause, removed) => {
      if (removed || cookie.name !== 'sv_session' || !cookie.value) return;
      ok = true;
      setImmediate(() => loginWindow?.close());
    };
    ses.cookies.on('changed', onCookie);
    loginWindow.on('closed', () => {
      ses.cookies.off('changed', onCookie);
      loginWindow = null;
      resolve(ok);
    });
    void loginWindow.loadURL(`${SITE}/`).catch(() => loginWindow?.close());
  });
}

async function installUpdate() {
  if (updating) return;
  if (!available) return checkUpdate(true);
  const { version, shell: needed } = available;
  if (needed > updater.SHELL) {
    void shell.openExternal(`${SITE}/#baixar`);
    return;
  }
  updating = true;
  const stop = new AbortController();
  stopDownload = stop;
  const started = Date.now();
  try {
    let list = await siteFetch('atualizacao/arquivos.json');
    if (list.status === 401) {
      tell({ status: 'login' });
      if (!(await askLogin())) {
        updating = false;
        return checkUpdate(false);
      }
      list = await siteFetch('atualizacao/arquivos.json');
    }
    if (!list.ok) throw new Error(`HTTP ${list.status}`);
    const files = updater.parseFiles(await list.json(), version);
    await updater.download({
      version,
      files,
      updatesDir: updatesDir(),
      packagedDir: DIST,
      currentDir: contentDir,
      get: async (file) => {
        const res = await siteFetch(file, { signal: stop.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status} em ${file}`);
        return Buffer.from(await res.arrayBuffer());
      },
      signal: stop.signal,
      onProgress: (done, total, bytes, totalBytes) =>
        tell({
          status: 'downloading',
          percent: totalBytes ? Math.min(100, Math.round((bytes / totalBytes) * 100)) : total ? Math.round((done / total) * 100) : 100,
          bytes,
          totalBytes,
          speed: Math.round(bytes / Math.max(0.5, (Date.now() - started) / 1000)),
        }),
    });
    writeConfig({ content: { version, tries: 0, ok: false } });
    // Quem decide a hora de reiniciar é sempre o operador.
    tell({ status: 'ready', version, canRestart: true });
  } catch (err) {
    if (stop.signal.aborted) {
      tell({ status: 'none' });
      return;
    }
    console.error('[atualização]', err);
    tell({ status: 'error', message: 'O download parou no meio. Confira a internet e tente de novo.' });
  } finally {
    updating = false;
    stopDownload = null;
  }
}

/** Reinicia já na versão nova; com o telão aberto, confirma antes. */
function restartIntoUpdate() {
  if (BrowserWindow.getAllWindows().length > 1) {
    const choice = dialog.showMessageBoxSync(operator ?? undefined, {
      type: 'question',
      buttons: ['Deixar para depois', 'Reiniciar agora'],
      defaultId: 0,
      cancelId: 0,
      message: 'Reiniciar o SlideVivo agora?',
      detail: 'O telão está aberto e vai fechar por alguns segundos. Se deixar para depois, a versão nova entra na próxima vez que abrir.',
    });
    if (choice === 0) return;
  }
  restart();
}

const fromPanel = (event) => isOwn(event.senderFrame?.url ?? '');
ipcMain.on('slidevivo:ready', (event) => {
  if (!fromPanel(event)) return;
  const { content } = readConfig();
  if (contentDir && content && !content.ok) writeConfig({ content: { ...content, ok: true } });
});
ipcMain.on('slidevivo:check', (event) => fromPanel(event) && void checkUpdate(true));
ipcMain.on('slidevivo:cancel', (event) => fromPanel(event) && stopDownload?.abort());
ipcMain.on('slidevivo:restart', (event) => fromPanel(event) && restartIntoUpdate());
ipcMain.on('slidevivo:install', (event) => fromPanel(event) && void installUpdate());

/** Apaga versões que não estão em uso nem esperando para entrar. */
function cleanUpdates() {
  const keep = readConfig().content?.version;
  try {
    for (const name of fs.readdirSync(updatesDir())) {
      // Download interrompido de uma versão mais nova continua de onde parou.
      const half = /^(\d+\.\d+\.\d+)\.tmp$/.exec(name)?.[1];
      if (half && updater.compareVersions(half, contentVersion) > 0) continue;
      if (name !== keep) fs.rmSync(path.join(updatesDir(), name), { recursive: true, force: true });
    }
  } catch {
    /* pasta ainda não existe */
  }
}

function restart() {
  app.relaunch();
  app.exit(0);
}

ipcMain.on('slidevivo:info', (event) => {
  event.returnValue = { version: contentVersion, compatMode };
});
ipcMain.on('slidevivo:compat', (event, on) => {
  if (!isOwn(event.senderFrame?.url ?? '')) return;
  const choice = dialog.showMessageBoxSync(operator ?? undefined, {
    type: 'question',
    buttons: ['Reiniciar agora', 'Cancelar'],
    defaultId: 1,
    cancelId: 1,
    message: on ? 'Ligar o modo compatível?' : 'Desligar o modo compatível?',
    detail: 'O programa vai reiniciar e o telão fecha por alguns segundos. Não faça isso durante o culto.',
  });
  if (choice !== 0) return;
  writeConfig({ compatMode: on === true });
  restart();
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (operator?.isMinimized()) operator.restore();
    operator?.focus();
  });
  app.on('web-contents-created', (_event, contents) => secure(contents));

  // Driver de vídeo caindo repetidamente: na próxima abertura entra no modo compatível.
  let gpuCrashes = 0;
  app.on('child-process-gone', (_event, details) => {
    if (details.type !== 'GPU' || details.reason === 'clean-exit') return;
    if (++gpuCrashes >= 3 && !compatMode) writeConfig({ compatMode: true });
  });
  // Se o telão travar, ele volta sozinho no slide que estava no ar.
  app.on('render-process-gone', (_event, contents, details) => {
    if (details.reason !== 'clean-exit' && !contents.isDestroyed()) contents.reload();
  });

  void app.whenReady().then(() => {
    selectContent();
    cleanUpdates();
    protocol.handle('app', serve);
    const allowed = new Set(['media', 'fullscreen', 'clipboard-sanitized-write', 'window-management', 'persistent-storage']);
    session.defaultSession.setPermissionRequestHandler((contents, permission, done) =>
      done(isOwn(contents.getURL()) && allowed.has(permission)),
    );
    Menu.setApplicationMenu(null);
    powerSaveBlocker.start('prevent-display-sleep');
    createOperator();
    // Depois que o painel abre, sem atrasar a abertura; sem internet não mostra nada.
    setTimeout(() => void checkUpdate(false), 4000);
    setInterval(() => void checkUpdate(false), 2 * 60 * 60 * 1000);
  });
}
