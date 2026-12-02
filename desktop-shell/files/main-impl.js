/**
 * "المحرّك" — كل منطق البرنامج: النافذة، الطباعة، مجلد البيانات، وتحديث شاشة الكاشير.
 * هاد الملف بيتحدّث من السيرفر (موقّع) — المشغّل الثابت (main.js) هو يلي بيفتحه.
 * مبني على Electron 22، آخر نسخة بتدعم ويندوز 7.
 *
 * تحديث تلقائي: كل ما يفتح البرنامج، بيفحص نسخة الكاشير على السيرفر (desktop-ui/manifest.json).
 * لو في نسخة أحدث بيحمّلها لمجلد البيانات، بيتأكد من كل ملف (sha256)، وبيسألك تحدّثي هلأ.
 * هيك تحديث السيرفر بيحدّث شاشة الكاشير بالويندوز — بدون ما تبدّلي البرنامج كل مرة.
 */
const { app, BrowserWindow, ipcMain, session, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const API_HOST = process.env.SHOULA_API_HOST || 'https://shoula-burger-api.onrender.com';

let mainWindow;

/* ===================== تحديث شاشة الكاشير تلقائياً ===================== */
let BUNDLED_UI = path.join(__dirname, '..', 'app');
const UI_ROOT = path.join(app.getPath('userData'), 'ui');
const UI_CURRENT = path.join(UI_ROOT, 'current');
let loadedVersion = null;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** النسخة يلي منفتحها: المحمّلة من السيرفر (لو كاملة)، وإلا يلي جوّا البرنامج */
function pickUiDir() {
  const meta = readJson(path.join(UI_CURRENT, 'ui-version.json'));
  const bundled = readJson(path.join(BUNDLED_UI, 'ui-version.json')) || {};
  // المحمّلة، إلا إذا البرنامج نفسه انبدّل بنسخة أحدث منها
  const cachedOk = meta && fs.existsSync(path.join(UI_CURRENT, 'index.html'));
  if (cachedOk && !(bundled.builtAt && meta.builtAt && bundled.builtAt > meta.builtAt)) {
    loadedVersion = meta.version;
    return UI_CURRENT;
  }
  loadedVersion = bundled.version || 'bundled';
  return BUNDLED_UI;
}

function httpsGet(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).get(url, { headers: { 'Cache-Control': 'no-cache' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

let checking = false;
async function checkForUiUpdate() {
  if (checking) return;
  checking = true;
  try {
    const manifest = JSON.parse((await httpsGet(`${API_HOST}/desktop-ui/manifest.json`, 15000)).toString('utf8'));
    if (!manifest || !manifest.version || !Array.isArray(manifest.files) || manifest.version === loadedVersion) return;
    // منحمّل لمجلد مؤقت، ومنتأكد من كل ملف — لو إشي ناقص أو مخربط ما منلمس النسخة الشغالة
    const tmp = path.join(UI_ROOT, `next-${manifest.version}`);
    await fs.promises.rm(tmp, { recursive: true, force: true });
    for (const f of manifest.files) {
      const rel = String(f.path || '');
      if (!/^[\w\-./@]+$/.test(rel) || rel.includes('..') || rel.startsWith('/')) throw new Error('bad path');
      const buf = await httpsGet(`${API_HOST}/desktop-ui/files/${rel.split('/').map(encodeURIComponent).join('/')}`);
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (hash !== f.sha256) throw new Error(`hash mismatch ${rel}`);
      const dest = path.join(tmp, rel);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, buf);
    }
    await fs.promises.writeFile(path.join(tmp, 'ui-version.json'), JSON.stringify({ version: manifest.version, appVersion: manifest.appVersion, builtAt: manifest.builtAt }));
    // تبديل: القديمة بتنحذف والجديدة بتصير current
    const old = path.join(UI_ROOT, 'old');
    await fs.promises.rm(old, { recursive: true, force: true });
    if (fs.existsSync(UI_CURRENT)) await fs.promises.rename(UI_CURRENT, old);
    await fs.promises.rename(tmp, UI_CURRENT);
    fs.promises.rm(old, { recursive: true, force: true }).catch(() => {});

    if (!mainWindow || mainWindow.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      buttons: ['حدّث هلأ', 'بعدين'],
      defaultId: 0,
      cancelId: 1,
      title: 'تحديث جديد',
      message: manifest.appVersion ? `نزل الإصدار ${manifest.appVersion}` : 'نزلت نسخة جديدة من شاشة الكاشير',
      detail: 'إذا في طلب مفتوح، كمّليه أول واختاري "بعدين" — التحديث بيشتغل لحاله المرة الجاية لما تفتحي البرنامج.',
    });
    loadedVersion = manifest.version;
    if (response === 0) mainWindow.loadFile(path.join(UI_CURRENT, 'index.html'));
  } catch (err) {
    console.warn('[ui-update]', err.message); // ما في نت أو السيرفر نايم — منكمّل على النسخة الموجودة
  } finally {
    checking = false;
  }
}
/* ======================================================================= */

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    title: 'نظام الكاشير',
    backgroundColor: '#f4f6f9',
    autoHideMenuBar: true, // بيخفي شريط القوائم (File/Edit/View) — مش محتاجينه بنظام كاشير
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), // نفس مجلد المحرّك (المحمّل أو الأصلي)
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.maximize();
  mainWindow.show();
  mainWindow.loadFile(path.join(pickUiDir(), 'index.html'));
  // بعد ما تفتح الشاشة: منفحص إذا في تحديث (ومرة كل ساعة إذا البرنامج ضل مفتوح)
  mainWindow.webContents.once('did-finish-load', () => {
    ctx.markHealthy(); // المحرّك اشتغل والشاشة فتحت — المشغّل بيعتمد هاي النسخة
    setTimeout(checkForUiUpdate, 3000);
  });
  setInterval(checkForUiUpdate, 60 * 60 * 1000);

  // أي رابط خارجي (واتساب، خرائط...) بيفتح بالمتصفح العادي، مش جوا البرنامج
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file:')) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // اختصارات: F11 ملء الشاشة، F5 إعادة تحميل، Ctrl+Shift+I أدوات المطوّر (لتشخيص أي مشكلة)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    } else if (input.key === 'F5') {
      mainWindow.webContents.reload();
      event.preventDefault();
    } else if (input.control && input.shift && input.key.toLowerCase() === 'i') {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

// احتياط للاتصال بالسيرفر: السيرفر بيقبل بس مواقع محددة. بالاختبار على Electron 22، الطلبات من الملفات
// المحلية بتطلع بدون عنوان مصدر أصلاً فبيقبلها — بس لو صار وبعتها بعنوان "null" بأي ظرف، منشيله هون
// ومنسمح بالرد، حتى ما ينقطع الكاشير عن السيرفر. ما بيأثر على شي لو العنوان مش موجود
function allowServerRequests() {
  const filter = { urls: [`${API_HOST}/*`, `${API_HOST.replace('https', 'wss')}/*`] };
  session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = { ...details.requestHeaders };
    delete headers.Origin;
    delete headers.origin;
    callback({ requestHeaders: headers });
  });
  session.defaultSession.webRequest.onHeadersReceived(filter, (details, callback) => {
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase().startsWith('access-control-')) delete headers[key];
    }
    headers['Access-Control-Allow-Origin'] = ['*'];
    headers['Access-Control-Allow-Headers'] = ['Content-Type, Authorization'];
    headers['Access-Control-Allow-Methods'] = ['GET, POST, PUT, PATCH, DELETE, OPTIONS'];
    callback({ responseHeaders: headers });
  });
}

// ===== مجلد البيانات على الجهاز =====
// الطلبات والطلبات المعلّقة (بدون نت) والنسخ الاحتياطية بتنحفظ كملفات بمجلد "ShoulaPOS-Data" بالمستندات
const DATA_DIR = path.join(app.getPath('documents'), 'ShoulaPOS-Data');

/** بيسمح بس بأسماء ملفات جوا مجلد البيانات (ما في خروج منه) */
function dataPath(name) {
  const clean = String(name || '').replace(/\\/g, '/');
  if (!/^[\w\-./]+$/.test(clean) || clean.includes('..') || clean.startsWith('/')) throw new Error('اسم ملف غير صالح');
  return path.join(DATA_DIR, clean);
}

ipcMain.handle('data-write', async (_e, name, content) => {
  const file = dataPath(name);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fs.promises.writeFile(tmp, String(content), 'utf8');
  await fs.promises.rename(tmp, file); // كتابة آمنة: الملف القديم ما بيخرب لو انقطعت الكهربا بالنص
  return true;
});

ipcMain.handle('data-read', async (_e, name) => {
  try {
    return await fs.promises.readFile(dataPath(name), 'utf8');
  } catch {
    return null;
  }
});

ipcMain.handle('data-folder', () => DATA_DIR);

ipcMain.handle('data-open-folder', async () => {
  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  return shell.openPath(DATA_DIR);
});

// طباعة مباشرة على الطابعة الافتراضية بالويندوز — بدون نافذة الطباعة
ipcMain.handle('print-receipt', (event) =>
  new Promise((resolve) => {
    event.sender.print(
      { silent: true, printBackground: false, margins: { marginType: 'none' } },
      (success, failureReason) => resolve({ success, reason: failureReason || '' })
    );
  })
);

let ctx = { markHealthy() {}, shellVersion: 'dev' };

/** المشغّل بيستدعيها: ctx = { markHealthy, shellVersion, appRoot } */
function start(context) {
  ctx = { ...ctx, ...(context || {}) };
  if (ctx.appRoot) BUNDLED_UI = path.join(ctx.appRoot, 'app');
  // نسخة وحدة بس من البرنامج — لو فتحتيه مرتين، بيرجع للنافذة المفتوحة
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });

    app.whenReady().then(() => {
      allowServerRequests();
      createMainWindow();
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
      });
    });

    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
  }
}

// رقم إصدار المحرّك (من shell-version.json يلي جنبه)
let shellLabel = '';
try {
  shellLabel = JSON.parse(fs.readFileSync(path.join(__dirname, 'shell-version.json'), 'utf8')).appVersion || '';
} catch {
  /* نسخة تطوير */
}
ipcMain.handle('app-versions', () => ({ shell: ctx.shellVersion, shellLabel, ui: loadedVersion, electron: process.versions.electron }));

module.exports = { start, checkForUiUpdate, pickUiDir, UI_CURRENT, getLoaded: () => loadedVersion };
