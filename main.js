const { app, BrowserWindow, ipcMain, dialog, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Worker } = require('worker_threads');

const IMAGE_EXTS = ['.jpg','.jpeg','.png','.tif','.tiff','.webp','.bmp','.gif','.cr2','.nef','.arw','.dng','.raf','.orf','.rw2','.pef','.srw','.cr3'];
const RAW_EXTS = new Set(['.cr2','.nef','.arw','.dng','.raf','.orf','.rw2','.pef','.srw','.cr3']);
// Các định dạng RAW dựa trên cấu trúc TIFF cổ điển → đọc preview qua IFD tag (nhanh, chính xác)
const TIFF_BASED_RAW = new Set(['.cr2','.nef','.arw','.dng','.orf','.rw2','.pef','.srw']);
// .raf (Fuji) và .cr3 (Canon mirrorless đời mới) KHÔNG phải TIFF chuẩn → dùng scan fallback bên dưới

const MAX_THUMB_EDGE = 800; // thumbnail nhỏ gọn, load nhanh NAS
// 1500px: Sony A7IV 7000px → resize ~4.7x, file ~400KB thay vì 15MB

// ── SHARP WORKER POOL ────────────────────────────────
// Chạy sharp resize trên worker thread riêng — không block main/UI thread
const WORKER_PATH = path.join(__dirname, 'thumb-worker.js');
const NUM_WORKERS = Math.max(3, Math.min(6, os.cpus().length - 1)); // nhiều worker hơn = load song song nhiều ảnh hơn
const workerPool   = [];   // tất cả workers
const idleWorkers  = [];   // workers đang rảnh
const taskQueue    = [];   // tasks chờ worker
let   taskIdSeq    = 0;
const taskCallbacks = new Map();

function createWorker() {
  const w = new Worker(WORKER_PATH);
  w.on('message', ({ id, buffer }) => {
    const cb = taskCallbacks.get(id);
    taskCallbacks.delete(id);
    if (cb) cb(buffer ? Buffer.from(buffer) : null);
    idleWorkers.push(w);
    drainTaskQueue();
  });
  w.on('error', () => {
    // Worker crash → tạo lại
    const idx = workerPool.indexOf(w);
    if (idx >= 0) workerPool.splice(idx, 1);
    const fresh = createWorker();
    workerPool.push(fresh);
    idleWorkers.push(fresh);
    drainTaskQueue();
  });
  return w;
}

function drainTaskQueue() {
  while (idleWorkers.length && taskQueue.length) {
    const worker = idleWorkers.shift();
    const task   = taskQueue.shift();
    taskCallbacks.set(task.id, task.resolve);
    worker.postMessage(
      { id: task.id, jpegBuffer: task.jpegBuffer, maxEdge: task.maxEdge },
      [task.jpegBuffer]
    );
  }
}

// Khởi tạo pool
for (let i = 0; i < NUM_WORKERS; i++) {
  const w = createWorker();
  workerPool.push(w);
  idleWorkers.push(w);
}

function resizeWithWorker(jpegBuffer, maxEdge) {
  return new Promise(resolve => {
    const id = ++taskIdSeq;
    const ab = Buffer.from(jpegBuffer).buffer.slice(
      jpegBuffer.byteOffset, jpegBuffer.byteOffset + jpegBuffer.byteLength);
    taskQueue.push({ id, jpegBuffer: ab, maxEdge, resolve });
    drainTaskQueue();
  });
}

let mainWindow;
let fileClipboard = { paths: [], isCut: false };

// In-memory cache — không ghi disk, tự xóa khi tắt app
const thumbMemCache = new Map(); // key: rawPath → { data, orientation }

// ── READ ORIENTATION FROM RAW TIFF HEADER ────────────
// ARW/CR2/NEF are TIFF-based. Orientation is in IFD0, tag 0x0112.
// Read only first 512KB to get orientation — much faster than full file read
function getRawOrientationFast(rawPath) {
  try {
    const fd = fs.openSync(rawPath, 'r');
    const buf = Buffer.alloc(Math.min(512 * 1024, fs.statSync(rawPath).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return getRawOrientation(buf);
  } catch(e) { return 1; }
}

function getRawOrientation(buf) {
  try {
    // Check TIFF magic
    if (buf.length < 8) return 1;
    const le = buf[0] === 0x49 && buf[1] === 0x49; // II = little-endian
    const be = buf[0] === 0x4D && buf[1] === 0x4D; // MM = big-endian
    if (!le && !be) return 1;

    const r2 = (o) => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
    const r4 = (o) => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);

    const magic = r2(2);
    if (magic !== 42 && magic !== 43) return 1; // not TIFF

    const ifd0 = r4(4);
    if (ifd0 + 2 > buf.length) return 1;
    const numEntries = r2(ifd0);

    for (let i = 0; i < numEntries; i++) {
      const off = ifd0 + 2 + i * 12;
      if (off + 12 > buf.length) break;
      const tag = r2(off);
      if (tag === 0x0112) { // Orientation
        return r2(off + 8);
      }
    }
  } catch(e) {}
  return 1;
}

// ── EXTRACT EMBEDDED JPEG ─────────────────────────────
// Chiến lược tối ưu cho NAS (đọc ít nhất có thể qua mạng):
//
// TIFF-based (ARW, CR2, NEF, DNG, ORF, RW2, PEF, SRW):
//   1. Đọc 8KB header → lấy offset IFD0
//   2. Với mỗi IFD cần đọc: seek đến đúng offset, đọc chỉ IFD đó (count×12 bytes)
//   3. Khi tìm được jpegOffset + jpegLen → seek thẳng đến JPEG, đọc đúng N bytes
//   Tổng: ~3-5 lần seek nhỏ thay vì đọc 2MB liên tục → nhanh hơn ~20x trên NAS
//
// CR3 (Canon R-series, ISOM container), RAF (Fuji): scan 5MB đầu
//
// Hỗ trợ: Sony A7III/IV/RV, Canon R5/R6/R8/5D/6D, Nikon Z6/Z7/Z8/D750/D850

function readBuf(fd, offset, size) {
  const buf = Buffer.alloc(size);
  const bytesRead = fs.readSync(fd, buf, 0, size, offset);
  return buf.slice(0, bytesRead);
}

function extractEmbeddedJpeg(rawPath) {
  let fd = -1;
  try {
    fd = fs.openSync(rawPath, 'r');
    const fileSize = fs.fstatSync(fd).size;

    // Đọc 8 bytes đầu để xác định endian và offset IFD0
    const head = readBuf(fd, 0, 8);
    const le = head[0] === 0x49 && head[1] === 0x49;
    const be = head[0] === 0x4D && head[1] === 0x4D;
    if (!le && !be) { fs.closeSync(fd); return null; }
    const r2buf = (b, o) => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
    const r4buf = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
    if (r2buf(head, 2) !== 42) { fs.closeSync(fd); return null; }
    const ifd0Off = r4buf(head, 4);

    const visited = new Set();
    let bestOffset = 0, bestSize = 0;

    // Đọc 1 IFD tại offset cho trước — chỉ seek đến đúng vị trí đó
    function parseIFD(ifdOffset) {
      if (!ifdOffset || ifdOffset >= fileSize || visited.has(ifdOffset)) return;
      visited.add(ifdOffset);
      if (visited.size > 30) return; // tránh vòng lặp vô hạn

      // Đọc số entry (2 bytes)
      const countBuf = readBuf(fd, ifdOffset, 2);
      if (countBuf.length < 2) return;
      const count = r2buf(countBuf, 0);
      if (count < 1 || count > 512) return;

      // Đọc toàn bộ entries của IFD này (count × 12 bytes) + 4 bytes next IFD
      const ifdData = readBuf(fd, ifdOffset + 2, count * 12 + 4);

      let jpegOffset = 0, jpegLen = 0;
      const subs = [];

      for (let i = 0; i < count; i++) {
        const e = i * 12;
        if (e + 12 > ifdData.length) break;
        const tag = r2buf(ifdData, e);
        const val = r4buf(ifdData, e + 8);
        if (tag === 0x0201) jpegOffset = val;
        else if (tag === 0x0202) jpegLen = val;
        else if ([0x014A, 0x8769, 0x8825, 0x927C].includes(tag)) {
          if (val > 8 && val < fileSize) subs.push(val);
        }
      }

      if (jpegOffset > 0 && jpegLen > 50000 && jpegLen > bestSize &&
          jpegOffset + jpegLen <= fileSize) {
        bestSize = jpegLen;
        bestOffset = jpegOffset;
      }

      // Next IFD pointer (sau entries)
      if (count * 12 + 4 <= ifdData.length) {
        const next = r4buf(ifdData, count * 12);
        if (next > 8 && next < fileSize) subs.push(next);
      }

      // Chỉ đệ quy vào sub-IFD nếu chưa tìm được JPEG đủ lớn
      if (bestSize < 500000) subs.forEach(parseIFD);
    }

    parseIFD(ifd0Off);

    if (bestOffset > 0 && bestSize > 0) {
      // Seek thẳng đến JPEG, đọc đúng N bytes — cực hiệu quả trên NAS
      const jpeg = readBuf(fd, bestOffset, bestSize);
      fs.closeSync(fd);
      return jpeg.length > 1000 ? jpeg : null;
    }

    fs.closeSync(fd);
    return null;
  } catch(e) {
    try { if (fd >= 0) fs.closeSync(fd); } catch(_) {}
    return null;
  }
}

// Fallback scan — cho CR3 (Canon R-series), RAF (Fuji), file hỏng
// Chỉ quét 5MB đầu, dừng sớm khi tìm JPEG >200KB
function extractJpegByScan(rawPath, scanBytes = 5 * 1024 * 1024) {
  let fd = -1;
  try {
    fd = fs.openSync(rawPath, 'r');
    const fileSize = fs.fstatSync(fd).size;
    const SCAN = Math.min(fileSize, scanBytes);
    const buf = Buffer.alloc(SCAN);
    fs.readSync(fd, buf, 0, SCAN, 0);
    fs.closeSync(fd);

    let bestStart = -1, bestLen = 0;
    let i = 0;
    while (i < buf.length - 3) {
      if (buf[i] === 0xFF && buf[i+1] === 0xD8 && buf[i+2] === 0xFF) {
        let end = -1;
        for (let j = i + 2; j < buf.length - 1; j++) {
          if (buf[j] === 0xFF && buf[j+1] === 0xD9) { end = j + 2; break; }
        }
        if (end > 0) {
          const len = end - i;
          if (len > bestLen) { bestLen = len; bestStart = i; }
          if (bestLen > 200000) break; // đủ chất lượng, dừng sớm
          i = end;
        } else { i++; }
      } else { i++; }
    }
    return bestStart >= 0 && bestLen > 20000
      ? buf.slice(bestStart, bestStart + bestLen)
      : null;
  } catch(e) {
    try { if (fd >= 0) fs.closeSync(fd); } catch(_) {}
    return null;
  }
}

// Entry point: trả { jpeg, orientation }
function extractRawPreviewJpeg(rawPath) {
  const ext = path.extname(rawPath).toLowerCase();
  if (TIFF_BASED_RAW.has(ext)) {
    const result = extractEmbeddedJpegWithOrientation(rawPath);
    if (result && result.jpeg) return result;
  }
  // CR3, RAF, hoặc IFD thất bại → scan (orientation riêng)
  const jpeg = extractJpegByScan(rawPath, 15 * 1024 * 1024); // 15MB cho CR3
  const orientation = jpeg ? getRawOrientationFast(rawPath) : 1;
  return jpeg ? { jpeg, orientation } : null;
}

// extractEmbeddedJpeg + orientation trong 1 lần mở file
function extractEmbeddedJpegWithOrientation(rawPath) {
  let fd = -1;
  try {
    fd = fs.openSync(rawPath, 'r');
    const fileSize = fs.fstatSync(fd).size;

    const head = readBuf(fd, 0, 8);
    const le = head[0] === 0x49 && head[1] === 0x49;
    const be = head[0] === 0x4D && head[1] === 0x4D;
    if (!le && !be) { fs.closeSync(fd); return null; }
    const r2b = (b, o) => le ? b.readUInt16LE(o) : b.readUInt16BE(o);
    const r4b = (b, o) => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
    if (r2b(head, 2) !== 42) { fs.closeSync(fd); return null; }
    const ifd0Off = r4b(head, 4);

    const visited = new Set();
    let bestOffset = 0, bestSize = 0, orientation = 1;

    function parseIFD(ifdOffset) {
      if (!ifdOffset || ifdOffset >= fileSize || visited.has(ifdOffset)) return;
      visited.add(ifdOffset);
      if (visited.size > 40) return;

      const countBuf = readBuf(fd, ifdOffset, 2);
      if (countBuf.length < 2) return;
      const count = r2b(countBuf, 0);
      if (count < 1 || count > 512) return;

      const ifdData = readBuf(fd, ifdOffset + 2, count * 12 + 4);
      let jpegOffset = 0, jpegLen = 0;
      const subs = [];

      for (let i = 0; i < count; i++) {
        const e = i * 12;
        if (e + 12 > ifdData.length) break;
        const tag = r2b(ifdData, e);
        const val = r4b(ifdData, e + 8);
        if (tag === 0x0201) jpegOffset = val;
        else if (tag === 0x0202) jpegLen = val;
        else if (tag === 0x0112) orientation = r2b(ifdData, e + 8); // Orientation
        else if ([0x014A, 0x8769, 0x8825, 0x927C, 0xA005].includes(tag)) {
          if (val > 8 && val < fileSize) subs.push(val);
        }
      }

      if (jpegOffset > 0 && jpegLen > 50000 && jpegLen > bestSize &&
          jpegOffset + jpegLen <= fileSize) {
        bestSize = jpegLen; bestOffset = jpegOffset;
      }

      if (count * 12 + 4 <= ifdData.length) {
        const next = r4b(ifdData, count * 12);
        if (next > 8 && next < fileSize) subs.push(next);
      }

      // Tiếp tục tìm sub-IFD để lấy orientation đúng
      subs.forEach(parseIFD);
    }

    parseIFD(ifd0Off);

    if (bestOffset > 0 && bestSize > 0) {
      const jpeg = readBuf(fd, bestOffset, bestSize);
      fs.closeSync(fd);
      return jpeg.length > 1000 ? { jpeg, orientation } : null;
    }
    fs.closeSync(fd);
    return null;
  } catch(e) {
    try { if (fd >= 0) fs.closeSync(fd); } catch(_) {}
    return null;
  }
}

// ── THUMBNAIL — không resize, trả JPEG gốc, CSS tự scale ──────────
// Lý do bỏ sharp resize:
// - NAS: đọc file đã chậm, resize thêm làm tệ hơn gấp đôi
// - CSS object-fit:cover xử lý scale tốt không cần resize trước
// - Thumbnail chỉ cần đủ để nhận biết ảnh, không cần full-res
// Không ghi disk — load song song khi mở folder, tự xóa khi tắt
const thumbPending = new Map(); // path → Promise

function getRawThumbnail(rawPath) {
  if (thumbMemCache.has(rawPath)) return thumbMemCache.get(rawPath);
  if (thumbPending.has(rawPath)) return thumbPending.get(rawPath);

  const timeout = new Promise(r => setTimeout(() => r(null), 12000));

  const work = new Promise(resolve => {
    setImmediate(async () => {
      try {
        // Đọc + extract JPEG trên main thread (fs I/O)
        const result = extractRawPreviewJpeg(rawPath);
        if (!result || !result.jpeg) { resolve(null); return; }

        // Resize trên worker thread (CPU-intensive)
        const resized = await resizeWithWorker(result.jpeg, MAX_THUMB_EDGE);
        const finalJpeg = resized || result.jpeg;

        const out = {
          data: 'data:image/jpeg;base64,' + finalJpeg.toString('base64'),
          orientation: result.orientation || 1
        };
        thumbMemCache.set(rawPath, out);
        resolve(out);
      } catch(e) { resolve(null); }
    });
  });

  const p = Promise.race([work, timeout]);
  thumbPending.set(rawPath, p);
  p.finally(() => thumbPending.delete(rawPath));
  return p;
}

// Prefetch toàn bộ folder với concurrency 8
async function prefetchFolder(rawPaths) {
  // NAS: 2 luồng song song — đủ dùng bandwidth mà không nghẽn
  const CONCUR = 2; // NAS: 2 luồng song song là tối ưu
  let idx = 0;
  async function worker() {
    while (idx < rawPaths.length) {
      const p = rawPaths[idx++];
      if (!thumbMemCache.has(p) && !thumbPending.has(p)) {
        try { await getRawThumbnail(p); } catch(e) {}
      }
    }
  }
  const workers = Array.from({ length: Math.min(CONCUR, rawPaths.length) }, worker);
  await Promise.all(workers);
}

// ── META ──────────────────────────────────────────────
// Meta lưu vào AppData\Roaming\photo-filter\meta\ — không làm bẩn thư mục ảnh
// Key = hash đường dẫn thư mục để tránh conflict
const META_DIR = path.join(app.getPath('userData'), 'meta');
if (!fs.existsSync(META_DIR)) fs.mkdirSync(META_DIR, { recursive: true });

function folderToMetaKey(folderPath) {
  // Chuyển đường dẫn thành tên file an toàn
  return folderPath.replace(/[:\\/]/g, '_').replace(/[^a-zA-Z0-9_\-]/g, '_') + '.json';
}
function getMetaPath(folderPath) {
  return path.join(META_DIR, folderToMetaKey(folderPath));
}
function loadMeta(folderPath) {
  const p = getMetaPath(folderPath);
  if (fs.existsSync(p)) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch(e) {} }
  // Fallback: đọc file cũ trong thư mục ảnh nếu có (migration)
  const oldP = path.join(folderPath, '.photo-filter-meta.json');
  if (fs.existsSync(oldP)) {
    try {
      const old = JSON.parse(fs.readFileSync(oldP, 'utf8'));
      // Migrate sang vị trí mới
      fs.writeFileSync(p, JSON.stringify(old, null, 2), 'utf8');
      return old;
    } catch(e) {}
  }
  return {};
}
function saveMeta(folderPath, meta) {
  const p = getMetaPath(folderPath);
  fs.writeFileSync(p, JSON.stringify(meta, null, 2), 'utf8');
}
function getImages(folderPath) {
  const meta = loadMeta(folderPath);
  return fs.readdirSync(folderPath)
    .filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()))
    .sort()
    .map(f => {
      const fp = path.join(folderPath, f);
      const m = meta[fp] || {};
      return { name: f, fullPath: fp, stars: m.stars||0, color: m.color||0, isRaw: RAW_EXTS.has(path.extname(f).toLowerCase()) };
    });
}

// ── WINDOW ────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400, height: 900, minWidth: 800, minHeight: 600,
    backgroundColor: '#1a1a1a', frame: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js'), webSecurity: false },
    show: false
  });
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => mainWindow.show());
}
app.whenReady().then(createWindow);

// Clear thumbnail cache on quit (shift-delete = permanent)
app.on('before-quit', () => {
  thumbMemCache.clear();
  thumbPending.clear();
  workerPool.forEach(w => { try { w.terminate(); } catch(e) {} });
  if (metaWatcher) { try { metaWatcher.close(); } catch(e) {} }
});

app.on('window-all-closed', () => app.quit());

// ── IPC ───────────────────────────────────────────────
ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Chọn thư mục ảnh' });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('get-images', async (_, fp) => {
  try {
    const images = getImages(fp);
    // Prefetch thumbnails of all RAW files in background (non-blocking)
    const rawPaths = images.filter(i => i.isRaw).map(i => i.fullPath);
    if (rawPaths.length) prefetchFolder(rawPaths).catch(() => {});
    watchMetaFile(fp);
    return images;
  } catch(e) { return []; }
});
ipcMain.handle('set-meta', async (_, { folderPath, filePath, stars, color }) => {
  const meta = loadMeta(folderPath);
  meta[filePath] = { stars, color };
  saveMeta(folderPath, meta);
  return true;
});
ipcMain.handle('set-meta-bulk', async (_, { folderPath, entries }) => {
  if (!Array.isArray(entries) || entries.length === 0) return true;
  const meta = loadMeta(folderPath);
  for (const { filePath, stars, color } of entries) {
    meta[filePath] = { stars, color };
  }
  saveMeta(folderPath, meta);
  return true;
});
ipcMain.handle('get-raw-thumbnail', async (_, filePath) => { return await getRawThumbnail(filePath); });

// Lightbox: lấy ảnh chất lượng cao hơn (2500px) khi mở to
ipcMain.handle('get-raw-hq', async (_, filePath) => {
  try {
    const result = extractRawPreviewJpeg(filePath);
    if (!result || !result.jpeg) return null;
    const resized = await resizeWithWorker(result.jpeg, 2500);
    const finalJpeg = resized || result.jpeg;
    return {
      data: 'data:image/jpeg;base64,' + finalJpeg.toString('base64'),
      orientation: result.orientation || 1
    };
  } catch(e) { return null; }
});
ipcMain.handle('copy-files', async (_, paths) => { fileClipboard = { paths, isCut: false }; return true; });
ipcMain.handle('cut-files',  async (_, paths) => { fileClipboard = { paths, isCut: true };  return true; });
ipcMain.handle('get-clipboard', async () => ({ paths: fileClipboard.paths, isCut: fileClipboard.isCut }));
ipcMain.handle('paste-files', async (_, destFolder) => {
  if (!fileClipboard.paths.length) return { success: false, error: 'Clipboard trống' };
  try {
    let count = 0;
    const total = fileClipboard.paths.length;
    let lastProgressAt = 0;
    for (const src of fileClipboard.paths) {
      try { await fs.promises.access(src); } catch (_) { continue; }
      const dest = path.join(destFolder, path.basename(src));
      if (fileClipboard.isCut) {
        try {
          await fs.promises.rename(src, dest);
        } catch (err) {
          // Cross-volume moves cannot be renamed; copy then remove the source.
          if (err.code !== 'EXDEV') throw err;
          await fs.promises.copyFile(src, dest);
          await fs.promises.unlink(src);
        }
      } else {
        await fs.promises.copyFile(src, dest);
      }
      count++;
      const now = Date.now();
      if (now - lastProgressAt >= 100 || count === total) {
        mainWindow.webContents.send('paste-progress', { done: count, total });
        lastProgressAt = now;
      }
    }
    const wasCut = fileClipboard.isCut, pastedPaths = [...fileClipboard.paths];
    if (fileClipboard.isCut) fileClipboard = { paths: [], isCut: false };
    return { success: true, count, wasCut, pastedPaths };
  } catch(e) { return { success: false, error: e.message }; }
});
ipcMain.handle('copy-text', async (_, text) => {
  try { clipboard.writeText(text || ''); return true; } catch(e) { return false; }
});
ipcMain.handle('pick-dest-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'], title: 'Chọn thư mục đích' });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.on('win-minimize', () => mainWindow.minimize());
ipcMain.on('win-maximize', () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
ipcMain.on('win-close', () => mainWindow.close());

// ── GHI CHÚ (NOTE) ───────────────────────────────────
// Lưu thành file .txt cạnh file ảnh: IMG_001.ARW → IMG_001.txt
function getNotePathForImage(imagePath) {
  const dir = path.dirname(imagePath);
  const base = path.basename(imagePath, path.extname(imagePath));
  return path.join(dir, base + '.txt');
}

ipcMain.handle('get-note', async (_, imagePath) => {
  try {
    const notePath = getNotePathForImage(imagePath);
    if (fs.existsSync(notePath)) return fs.readFileSync(notePath, 'utf8');
    return '';
  } catch(e) { return ''; }
});

ipcMain.handle('save-note', async (_, { imagePath, note }) => {
  try {
    const notePath = getNotePathForImage(imagePath);
    if (note.trim() === '') {
      if (fs.existsSync(notePath)) fs.unlinkSync(notePath);
    } else {
      fs.writeFileSync(notePath, note, 'utf8');
    }
    return true;
  } catch(e) { return false; }
});

// Đọc note của nhiều ảnh cùng lúc (khi mở thư mục)
ipcMain.handle('get-notes-bulk', async (_, imagePaths) => {
  const result = {};
  const pathsByDir = new Map();
  for (const imagePath of imagePaths) {
    const dir = path.dirname(imagePath);
    if (!pathsByDir.has(dir)) pathsByDir.set(dir, []);
    pathsByDir.get(dir).push(imagePath);
  }
  for (const [dir, images] of pathsByDir) {
    let files;
    try { files = new Set((await fs.promises.readdir(dir)).map(name => name.toLowerCase())); }
    catch (_) { continue; }
    await Promise.all(images.map(async imagePath => {
      const notePath = getNotePathForImage(imagePath);
      if (!files.has(path.basename(notePath).toLowerCase())) return;
      try {
        const note = (await fs.promises.readFile(notePath, 'utf8')).trim();
        if (note) result[imagePath] = note;
      } catch (_) {}
    }));
  }
  return result;
});

ipcMain.handle('prefetch-thumbs', async (_, paths) => {
  prefetchFolder(paths).catch(() => {});
  return true;
});

// ── META FILE WATCHER (NAS SYNC) ─────────────────────
let metaWatcher = null;
let lastMetaNotify = 0;

function watchMetaFile(folderPath) {
  if (metaWatcher) { try { metaWatcher.close(); } catch(e) {} metaWatcher = null; }
  const metaPath = getMetaPath(folderPath);
  if (!fs.existsSync(metaPath)) fs.writeFileSync(metaPath, '{}');
  try {
    metaWatcher = fs.watch(metaPath, { persistent: false }, () => {
      const now = Date.now();
      if (now - lastMetaNotify < 1000) return;
      lastMetaNotify = now;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (mainWindow && !mainWindow.isDestroyed())
          mainWindow.webContents.send('meta-updated', meta);
      } catch(e) {}
    });
  } catch(e) {}
}

ipcMain.handle('reload-meta', async (_, folderPath) => {
  try { return loadMeta(folderPath); } catch(e) { return {}; }
});

// ── FILE IN ───────────────────────────────────────────
// Tạo thư mục FILE IN cùng cấp với sourceFolder, move file theo mã
ipcMain.handle('run-file-in', async (_, { sourceFolder, jobs, mode }) => {
  try {
    const isCopy = mode === 'copy'; // mặc định move nếu không truyền hoặc giá trị khác
    const parent = path.dirname(sourceFolder);
    const fileInBase = path.join(parent, 'FILE IN');
    const allFiles = fs.readdirSync(sourceFolder);
    let moved = 0;
    const missingCodes = [];
    const codeFoundMap = {};

    for (const job of jobs) {
      const { label, parentFolder, codes } = job;
      const destFolder = parentFolder
        ? path.join(fileInBase, parentFolder, label)
        : path.join(fileInBase, label);
      if (!fs.existsSync(destFolder)) fs.mkdirSync(destFolder, { recursive: true });

      for (const code of codes) {
        const codeLower = code.toLowerCase();
        const matched = allFiles.filter(f => f.toLowerCase().includes(codeLower));
        if (matched.length === 0) {
          if (!codeFoundMap[code]) missingCodes.push(code);
        } else {
          codeFoundMap[code] = true;
          for (const fname of matched) {
            const src = path.join(sourceFolder, fname);
            const dst = path.join(destFolder, fname);
            if (fs.existsSync(src)) {
              if (isCopy) fs.copyFileSync(src, dst);
              else fs.renameSync(src, dst);
              moved++;
            }
          }
        }
      }
    }
    return { success: true, moved, notFound: missingCodes.length, missingCodes, mode: isCopy ? 'copy' : 'move' };
  } catch(e) { return { success: false, error: e.message }; }
});
