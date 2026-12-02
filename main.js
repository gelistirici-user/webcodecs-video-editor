// Kurgu Studio — Electron ana süreç
const { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const { Readable } = require('stream');

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.opus': 'audio/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};

// media://file/<encodeURIComponent(mutlak yol)> — Range destekli, CORS açık yerel dosya sunumu.
protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: true } },
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const APP_ROOT = path.join(__dirname, 'src');
const APP_TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
async function serveApp(request) {
  const url = new URL(request.url);
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || !rel) rel = '/index.html';
  const file = path.normalize(path.join(APP_ROOT, rel));
  if (!file.startsWith(APP_ROOT)) return new Response('Yasak', { status: 403 });
  try {
    const data = await fsp.readFile(file);
    return new Response(data, { headers: { 'Content-Type': APP_TYPES[path.extname(file)] || 'application/octet-stream' } });
  } catch { return new Response('Bulunamadı', { status: 404 }); }
}

// ---------- yerel medya sunucusu (HTTP) ----------
// Chromium'un medya yükleyicisi özel protokolde (media://) konumlamada takılabiliyor (ölçüm: 24 denemede 5 başarı);
// HTTP'de 24'te 23. Sunucu yalnızca 127.0.0.1'e bağlanır, her açılışta rastgele port + gizli anahtar kullanır
// ve yalnızca medya uzantılarını sunar. Birden çok port: HTTP/1.1'in host:port başına 6 bağlantı sınırına takılmamak için.
const http = require('http');
const crypto = require('crypto');
const MEDIA_TOKEN = crypto.randomBytes(16).toString('hex');
const mediaPorts = [];

function handleHttpMedia(req, res) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const parts = req.url.split('?')[0].split('/'); // ['', 'm', token, ...yol]
  if (parts[1] !== 'm' || parts[2] !== MEDIA_TOKEN) { res.writeHead(403, cors); return res.end(); }
  let filePath;
  try { filePath = decodeURIComponent(parts.slice(3).join('/')); } catch { res.writeHead(400, cors); return res.end(); }
  const type = MIME[path.extname(filePath).toLowerCase()];
  if (!type) { res.writeHead(403, cors); return res.end(); }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, cors); return res.end(); }
    const headers = { ...cors, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, status = 200;
    if (m) {
      if (m[1]) {
        start = +m[1];
        if (m[2]) end = Math.min(+m[2], st.size - 1);
        // Konumlama istekleri (başlangıç > 0, ucu açık) 4 MB ile sınırlı: yanıt hemen biter ve bağlantı serbest kalır.
        // Aksi halde her konumlama asılı bir yanıt bırakıyor, host:port başına 6 bağlantı dolunca konumlamalar saniyelerce bekliyordu.
        // İlk istek (0'dan) tam kalır: moov kutusu sonda olan MP4'leri Chromium ancak böyle açabiliyor.
        else if (start > 0) end = Math.min(st.size - 1, start + CHUNK - 1);
      } else if (m[2]) start = Math.max(0, st.size - +m[2]);
      if (start > end || start >= st.size) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['Content-Length'] = String(end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(filePath, { start, end });
    if (TRACE) { const t0 = Date.now(); console.log(`[http] AÇ ${req.socket.localPort} ${start}-${end}`); res.on('close', () => console.log(`[http] KAPA ${req.socket.localPort} ${start}-${end} ${Date.now() - t0}ms`)); }
    rs.pipe(res);
    res.on('close', () => rs.destroy());
    rs.on('error', () => res.destroy());
  });
}

function startMediaServers(n = 12) {
  return Promise.all(Array.from({ length: n }, () => new Promise((resolve) => {
    const srv = http.createServer(handleHttpMedia);
    srv.keepAliveTimeout = 4000;
    srv.on('error', () => resolve());
    srv.listen(0, '127.0.0.1', () => { mediaPorts.push(srv.address().port); resolve(); });
  })));
}
ipcMain.on('media:info', (e) => { e.returnValue = mediaPorts.length ? { token: MEDIA_TOKEN, ports: mediaPorts } : null; });

const CHUNK = 4 * 1024 * 1024;
const TRACE = !!process.env.KURGU_TRACE_MEDIA;
function serveMedia(request) {
  const url = new URL(request.url);
  const filePath = decodeURIComponent(url.pathname.slice(1));
  let stat;
  try { stat = fs.statSync(filePath); } catch { return new Response('Bulunamadı', { status: 404 }); }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' };
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (m && !m[1] && m[2]) { start = Math.max(0, stat.size - parseInt(m[2], 10)); end = stat.size - 1; }
    // konumlama isteklerini (başlangıç > 0, açık uçlu) parçala: oynatıcı konum değiştirince dev akışlar birikmesin.
    // İlk istek (0'dan) tam yanıtlanır; aksi halde moov kutusu sonda olan MP4'leri Chromium açamıyor.
    if (m && m[1] && !m[2] && start > 0) end = Math.min(end, start + CHUNK - 1);
    end = Math.min(end, stat.size - 1);
    if (start > end || start >= stat.size) {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${stat.size}` } });
    }
    const rs = fs.createReadStream(filePath, { start, end });
    if (TRACE) console.log(`[media] AÇ ${url.host} ${start}-${end}`);
    if (TRACE) { const t0 = Date.now(); let n = 0; rs.on('data', (d) => { n += d.length; }); rs.on('close', () => console.log(`[media] ${url.host} ${start}-${end} ${n}B ${Date.now() - t0}ms ${rs.destroyed && n < end - start + 1 ? 'iptal' : 'bitti'}`)); }
    const stream = Readable.toWeb(rs);
    return new Response(stream, { status: 206, headers: { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${stat.size}` } });
  }
  return new Response(Readable.toWeb(fs.createReadStream(filePath)), { status: 200, headers: { ...headers, 'Content-Length': String(stat.size) } });
}

let win = null;
let allowClose = false;
const exportHandles = new Map();
let pendingOpen = process.argv.find((a) => a.toLowerCase().endsWith('.kurgu')) || null;

function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 950, minWidth: 1100, minHeight: 680,
    backgroundColor: '#15171c', title: 'Kurgu Studio', show: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
  });
  Menu.setApplicationMenu(null);
  win.loadURL('app://kurgu/index.html');
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  // Geliştirici öz testi: KURGU_SELFTEST=<betik yolu> ile çalıştırılır
  if (process.env.KURGU_SELFTEST) {
    win.webContents.on('console-message', (e) => console.log('[renderer]', e.message));
    win.webContents.once('did-finish-load', async () => {
      try {
        const code = fs.readFileSync(process.env.KURGU_SELFTEST, 'utf8');
        const out = await win.webContents.executeJavaScript(code, true);
        console.log('SELFTEST RESULT', JSON.stringify(out));
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.KURGU_SELFTEST + '.png', img.toPNG());
      } catch (e) { console.log('SELFTEST ERROR', e && e.message); }
      allowClose = true;
      app.quit();
    });
  }
  // çökme tanılaması (ör. GPU / ağ servisi / renderer süreci)
  win.webContents.on('render-process-gone', (_e, d) => console.error('[kurgu] renderer gitti:', d.reason, d.exitCode));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('app:close-request');
  });
}

app.whenReady().then(async () => {
  protocol.handle('media', serveMedia); // eski projeler / yedek
  protocol.handle('app', serveApp);
  await startMediaServers();
  createWindow();
});
app.on('window-all-closed', () => app.quit());
app.on('child-process-gone', (_e, d) => console.error('[kurgu] alt süreç gitti:', d.type, d.reason, d.exitCode, d.name || ''));

// ---------- IPC ----------
const mediaFilters = [
  { name: 'Medya', extensions: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'] },
  { name: 'Tüm dosyalar', extensions: ['*'] },
];

ipcMain.handle('dialog:openMedia', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Medya içe aktar', properties: ['openFile', 'multiSelections'], filters: mediaFilters });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('dialog:openProject', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Proje aç', properties: ['openFile'], filters: [{ name: 'Kurgu Studio Projesi', extensions: ['kurgu'] }] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('dialog:saveProject', async (_e, suggested) => {
  const r = await dialog.showSaveDialog(win, { title: 'Projeyi kaydet', defaultPath: suggested || 'Proje.kurgu', filters: [{ name: 'Kurgu Studio Projesi', extensions: ['kurgu'] }] });
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('dialog:saveExport', async (_e, suggested, ext) => {
  const r = await dialog.showSaveDialog(win, { title: 'Dışa aktar', defaultPath: suggested, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('fs:readText', (_e, p) => fsp.readFile(p, 'utf8'));
ipcMain.handle('fs:writeText', (_e, p, text) => fsp.writeFile(p, text, 'utf8'));
ipcMain.handle('fs:exists', (_e, p) => fs.existsSync(p));
ipcMain.handle('fs:stat', async (_e, p) => { const s = await fsp.stat(p); return { size: s.size, mtime: s.mtimeMs }; });
ipcMain.handle('app:userData', () => app.getPath('userData'));
ipcMain.handle('app:pendingOpen', () => { const p = pendingOpen; pendingOpen = null; return p; });
ipcMain.handle('shell:showItem', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('app:confirmClose', () => { allowClose = true; win.close(); });

// Dışa aktarma: dosyaya konumlu yazım (mediabunny StreamTarget)
ipcMain.handle('export:open', async (_e, p) => {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const fh = await fsp.open(p, 'w');
  const id = String(Date.now()) + Math.random().toString(16).slice(2);
  exportHandles.set(id, fh);
  return id;
});
ipcMain.handle('export:write', async (_e, id, position, data) => {
  const fh = exportHandles.get(id);
  if (!fh) throw new Error('Geçersiz dosya');
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  await fh.write(buf, 0, buf.length, position);
});
ipcMain.handle('export:close', async (_e, id, removeFile, p) => {
  const fh = exportHandles.get(id);
  exportHandles.delete(id);
  if (fh) await fh.close();
  if (removeFile && p) await fsp.rm(p, { force: true });
});
