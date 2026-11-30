// Kahroba desktop shell: starts the WSL backend, hosts the UI, bridges a few
// Windows-side services (netlistsvg rendering, file dialogs, external tools).
// 1.2: start-up self-test (BIST) with live progress, backend watchdog/restart,
// single instance, log file, no hidden window.
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

const DISTRO = process.env.KAHROBA_DISTRO || 'Kahroba';
const PORT = 8770;
const VERSION = app.getVersion();
const RES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
let win = null;
let backend = null;
let token = '';

// a GPU driver that fails after sleep/updates leaves an invisible window: software rendering is enough here
app.disableHardwareAcceleration();

// ------------------------------------------------------------------ log file (%APPDATA%\Kahroba\kahroba.log)
let LOG = null;
function log(...a) {
  try {
    if (!LOG) {
      LOG = path.join(app.getPath('userData'), 'kahroba.log');
      if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2e6) fs.renameSync(LOG, LOG + '.old');
    }
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(' ')}\n`);
  } catch (_) { /* never fail on logging */ }
}

// ------------------------------------------------------------------ single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
}

function wsl(args, opts = {}) {
  return new Promise((resolve) => {
    execFile('wsl.exe', args, { encoding: 'buffer', windowsHide: true, timeout: opts.timeout || 0, maxBuffer: 8e6 },
      (err, stdout, stderr) => {
        const dec = (b) => { const s = b.toString('utf16le'); return /\u0000/.test(b.toString('latin1').slice(0, 4)) ? s : b.toString('utf8'); };
        const r = { code: err ? (err.killed ? 'timeout' : (err.code ?? 1)) : 0, out: dec(stdout || Buffer.alloc(0)).replace(/\u0000/g, ''), err: dec(stderr || Buffer.alloc(0)).replace(/\u0000/g, '') };
        resolve(r);
      });
  });
}

function httpGet(p, timeout = 1500, json = false) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: p, timeout, headers: token ? { 'X-Kahroba-Token': token } : {} }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let data = body;
        if (json) { try { data = JSON.parse(body); } catch (_) { data = null; } }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', () => resolve({ status: 0, data: null }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, data: null }); });
  });
}

async function health() {
  const r = await httpGet('/api/health', 1500, true);
  return r.status === 200 ? (r.data || {}) : null;
}

// Copy server/examples into the distro.
async function syncServer() {
  const winSrc = RES.replace(/\\/g, '/');
  const drive = winSrc[0].toLowerCase();
  const lin = `/mnt/${drive}${winSrc.slice(2)}`;
  const cmd = `mkdir -p ~/.kahroba/app && rm -rf ~/.kahroba/app/server ~/.kahroba/app/examples && ` +
    `cp -r "${lin}/server" "${lin}/examples" ~/.kahroba/app/ && ` +
    `([ -d "${lin}/app/vendor/surfer-web" ] && rm -rf ~/.kahroba/app/surfer-web && cp -r "${lin}/app/vendor/surfer-web" ~/.kahroba/app/ || true) && ` +
    `([ -d "${lin}/vendor/surfer-web" ] && rm -rf ~/.kahroba/app/surfer-web && cp -r "${lin}/vendor/surfer-web" ~/.kahroba/app/ || true) && echo SYNC_OK`;
  return wsl(['-d', DISTRO, '--', 'bash', '-lc', cmd], { timeout: 180000 });
}

async function stopBackend() {
  if (backend) { try { backend.kill(); } catch (_) { /* ignore */ } backend = null; }
  await wsl(['-d', DISTRO, '--', 'bash', '-c', 'pkill -f "python -m kahroba.app" || true'], { timeout: 30000 });
}

async function spawnBackend() {
  backend = spawn('wsl.exe', ['-d', DISTRO, '--', 'bash', '-lc',
    'cd ~/.kahroba/app/server && exec ~/.kahroba/venv/bin/python -m kahroba.app >> ~/.kahroba/server.log 2>&1'],
  { windowsHide: true, stdio: 'ignore' });
  backend.on('exit', (c) => { log('backend process exited', c); backend = null; });
  for (let i = 0; i < 120; i++) {
    const h = await health();
    if (h && h.version === VERSION) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function readToken() {
  const r = await wsl(['-d', DISTRO, '--', 'bash', '-c', 'cat ~/.kahroba/token'], { timeout: 30000 });
  token = r.out.trim();
  return token;
}

// ------------------------------------------------------------------ start-up self-test
// Every step is reported to the renderer as it runs: {id, group, label, level: run|ok|warn|fail, detail, ms}.
let bistBusy = false;
async function runBist(send, { deep = true } = {}) {
  const t0all = Date.now();
  const res = [];
  const step = async (id, group, label, fn, critical = true) => {
    send({ id, group, label, level: 'run' });
    const t0 = Date.now();
    let r;
    try { r = await fn(); } catch (e) { r = { level: 'fail', detail: String(e && e.message || e) }; }
    const item = { id, group, label, level: r.level, detail: r.detail || '', ms: Date.now() - t0, critical };
    res.push(item); send(item); log('bist', id, r.level, r.detail || '');
    return item;
  };
  const stopIfFail = (it) => it.level === 'fail' && it.critical;

  let it = await step('wsl', 'Windows', 'WSL2 service', async () => {
    const r = await wsl(['--status'], { timeout: 30000 });
    if (r.code === 'timeout') return { level: 'fail', detail: 'wsl.exe did not answer within 30 s' };
    const l = await wsl(['-l', '-q'], { timeout: 30000 });
    if (l.code !== 0 && !l.out.trim()) return { level: 'fail', detail: 'WSL is not installed or not enabled' };
    return { level: 'ok', detail: 'WSL answers' };
  });
  if (stopIfFail(it)) return finish();

  it = await step('distro', 'Windows', `Linux distribution "${DISTRO}"`, async () => {
    const l = await wsl(['-l', '-q'], { timeout: 30000 });
    const names = l.out.split(/\r?\n/).map((s) => s.trim());
    return names.includes(DISTRO) ? { level: 'ok', detail: 'registered' } : { level: 'fail', detail: 'not found: run the setup wizard', setup: true };
  });
  if (stopIfFail(it)) return finish('no-distro');

  it = await step('boot', 'Linux', 'Linux starts', async () => {
    const r = await wsl(['-d', DISTRO, '--', 'echo', 'KAHROBA_UP'], { timeout: 150000 });
    if (r.out.includes('KAHROBA_UP')) return { level: 'ok', detail: 'responding' };
    return { level: 'fail', detail: r.code === 'timeout' ? 'did not start within 150 s' : (r.err || r.out).trim().slice(0, 160) };
  });
  if (stopIfFail(it)) return finish();

  it = await step('sync', 'Linux', 'Kahroba backend files', async () => {
    const h = await health();
    if (h && h.version === VERSION) return { level: 'ok', detail: 'backend already running (same version)' };
    const r = await syncServer();
    return r.out.includes('SYNC_OK') ? { level: 'ok', detail: `version ${VERSION} copied` } : { level: 'fail', detail: (r.err || r.out).trim().slice(0, 160) };
  });
  if (stopIfFail(it)) return finish();

  it = await step('backend', 'Linux', 'Backend server', async () => {
    let h = await health();
    if (h && h.version !== VERSION) { log('stale backend', h.version); await stopBackend(); h = null; }
    if (!h) {
      const ok = await spawnBackend();
      if (!ok) {
        const t = await wsl(['-d', DISTRO, '--', 'bash', '-c', 'tail -5 ~/.kahroba/server.log'], { timeout: 20000 });
        return { level: 'fail', detail: 'did not start: ' + t.out.trim().split('\n').pop().slice(0, 160) };
      }
    }
    return { level: 'ok', detail: `listening on 127.0.0.1:${PORT}` };
  });
  if (stopIfFail(it)) return finish();

  it = await step('auth', 'Linux', 'Secure connection (access token)', async () => {
    await readToken();
    const r = await httpGet('/api/tools', 20000, true);
    return r.status === 200 ? { level: 'ok', detail: 'token accepted' } : { level: 'fail', detail: `API answered ${r.status}` };
  });
  if (stopIfFail(it)) return finish();

  // toolchain checks run inside WSL (backend /api/selftest); shown one by one
  send({ id: 'tools', group: 'Tools', label: 'Checking the toolchain inside Linux', level: 'run' });
  const st = await httpGet(`/api/selftest?deep=${deep ? 1 : 0}`, 300000, true);
  if (st.status !== 200 || !st.data) {
    const item = { id: 'tools', group: 'Tools', label: 'Checking the toolchain inside Linux', level: 'fail', detail: `self-test call failed (${st.status})`, critical: true };
    res.push(item); send(item);
  } else {
    send({ id: 'tools', group: 'Tools', label: 'Checking the toolchain inside Linux', level: 'ok', detail: 'done', remove: true });
    for (const x of st.data.items) {
      const item = { ...x, critical: !['surfer', 'pdk-orfs', 'yosys-ghdl', 'disk'].includes(x.id) };
      res.push(item); send(item); log('bist', x.id, x.level, x.detail);
    }
  }

  // Windows-side pieces
  await step('netlistsvg', 'Windows', 'Schematic renderer (netlistsvg)', async () => {
    const netlistsvg = require('netlistsvg');
    const skin = fs.readFileSync(require.resolve('netlistsvg/lib/default.svg'), 'utf8');
    const svg = await netlistsvg.render(skin, { modules: { t: { ports: { a: { direction: 'input', bits: [2] }, y: { direction: 'output', bits: [3] } }, cells: { n: { type: '$not', port_directions: { A: 'input', Y: 'output' }, connections: { A: [2], Y: [3] } } } } } });
    return String(svg).includes('<svg') ? { level: 'ok', detail: 'renders' } : { level: 'fail', detail: 'no SVG output' };
  }, false);
  await step('surfer-exe', 'Windows', 'Surfer (external window)', async () => {
    const exe = path.join(RES, app.isPackaged ? 'vendor' : 'app/vendor', 'surfer', 'surfer.exe');
    return fs.existsSync(exe) ? { level: 'ok', detail: 'bundled' } : { level: 'warn', detail: 'not bundled (in-app viewer still works)' };
  }, false);
  return finish();

  function finish(state) {
    const fail = res.filter((x) => x.level === 'fail' && x.critical).length;
    const warn = res.filter((x) => x.level === 'warn' || (x.level === 'fail' && !x.critical)).length;
    const out = { state: state || (fail ? 'failed' : 'ready'), fail, warn, ms: Date.now() - t0all, token, port: PORT, distro: DISTRO, version: VERSION, items: res };
    log('bist done', out.state, `fail=${fail} warn=${warn} ${out.ms}ms`);
    return out;
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1000, minHeight: 640,
    backgroundColor: '#0d1117', show: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d1117', symbolColor: '#c9d1d9', height: 38 },
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('render-process-gone', (_e, d) => { log('renderer gone', d.reason); setTimeout(() => win && win.reload(), 500); });
  win.on('unresponsive', () => log('window unresponsive'));
  // self-test: KAHROBA_SNAP=<png> [KAHROBA_SNAP_JS=<js run first>] -> screenshot, then quit
  if (process.env.KAHROBA_SNAP) {
    const logf = process.env.KAHROBA_SNAP.replace(/\.png$/, '.log');
    fs.writeFileSync(logf, '');
    win.webContents.on('console-message', (_e, level, message, line, src) => fs.appendFileSync(logf, `[${level}] ${message} (${src}:${line})\n`));
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, Number(process.env.KAHROBA_SNAP_DELAY || 9000)));
      if (process.env.KAHROBA_SNAP_JS) {
        try { const v = await win.webContents.executeJavaScript(process.env.KAHROBA_SNAP_JS); fs.appendFileSync(logf, `[js] ${JSON.stringify(v)}\n`); } catch (e) { console.error(e); }
        await new Promise((r) => setTimeout(r, Number(process.env.KAHROBA_SNAP_WAIT || 8000)));
      }
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.KAHROBA_SNAP, img.toPNG());
      app.quit();
    });
  }
}

ipcMain.handle('bist', async (e, opts) => {
  if (bistBusy) return { state: 'busy' };
  bistBusy = true;
  try { return await runBist((s) => { try { e.sender.send('bist-step', s); } catch (_) { /* window gone */ } }, opts || {}); } finally { bistBusy = false; }
});
// watchdog: the renderer calls this when the backend stops answering (WSL restarted after sleep, crash, ...)
ipcMain.handle('reconnect', async () => {
  let h = await health();
  if (!h || h.version !== VERSION) {
    log('reconnect: restarting backend');
    await stopBackend();
    const up = await wsl(['-d', DISTRO, '--', 'echo', 'KAHROBA_UP'], { timeout: 150000 });
    if (!up.out.includes('KAHROBA_UP')) return { ok: false, detail: 'Linux does not start' };
    await syncServer();
    if (!(await spawnBackend())) return { ok: false, detail: 'backend does not start' };
  }
  await readToken();
  return { ok: true, token };
});
ipcMain.handle('restart-wsl', async () => {
  log('restart-wsl');
  await stopBackend();
  await wsl(['--terminate', DISTRO], { timeout: 60000 });
  return true;
});
ipcMain.handle('log-path', () => LOG || path.join(app.getPath('userData'), 'kahroba.log'));
ipcMain.handle('open-log', () => shell.openPath(LOG || path.join(app.getPath('userData'), 'kahroba.log')));

ipcMain.handle('netlistsvg', async (_e, json) => {
  const netlistsvg = require('netlistsvg');
  const skin = fs.readFileSync(require.resolve('netlistsvg/lib/default.svg'), 'utf8');
  return netlistsvg.render(skin, json);
});

ipcMain.handle('open-external', (_e, url) => shell.openExternal(url));
ipcMain.handle('wsl-path', (_e, p) => `\\\\wsl.localhost\\${DISTRO}${p.replace(/\//g, '\\')}`);
ipcMain.handle('reveal', (_e, p) => shell.openPath(`\\\\wsl.localhost\\${DISTRO}${p.replace(/\//g, '\\')}`));
ipcMain.handle('pick-files', async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'HDL / tests / constraints', extensions: ['v', 'sv', 'vh', 'vhd', 'vhdl', 'py', 'sdc', 'xdc', 'tcl'] }],
  });
  if (r.canceled) return [];
  return r.filePaths.map((f) => ({ name: path.basename(f), text: fs.readFileSync(f, 'utf8') }));
});
ipcMain.handle('surfer-native', async (_e, wave) => {
  const exe = path.join(RES, app.isPackaged ? 'vendor' : 'app/vendor', 'surfer', 'surfer.exe');
  if (!fs.existsSync(exe)) return { ok: false, error: 'surfer.exe not bundled' };
  spawn(exe, [`\\\\wsl.localhost\\${DISTRO}${wave.replace(/\//g, '\\')}`], { detached: true, stdio: 'ignore' }).unref();
  return { ok: true };
});
ipcMain.handle('run-setup', async () => {
  const ps1 = path.join(RES, 'provision', 'setup.ps1');
  spawn('powershell.exe', ['-ExecutionPolicy', 'Bypass', '-NoExit', '-File', ps1], { detached: true, stdio: 'ignore' }).unref();
  return true;
});

app.whenReady().then(() => { log('start', VERSION); createWindow(); });
app.on('window-all-closed', () => {
  log('quit');
  stopBackend().finally(() => app.quit());
});
