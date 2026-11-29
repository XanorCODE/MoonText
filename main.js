const { app, nativeTheme, BrowserWindow, ipcMain, screen, net, Tray, Menu, nativeImage, clipboard, shell, session, desktopCapturer, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');
const lrclib = require('./main/lrclib');
const { findCover, sniffMime } = require('./main/cover');
const { StreamServer } = require('./main/stream');
const { MediaWatcher } = require('./main/media');
const { coverAccent } = require('./main/accent');

const DEFAULTS = {
  appTheme: 'dark',   // dark | light | auto — тема окна программы
  autostart: false,
  showPill: true,
  wordAnim: true,
  offset: 0,        // мс, сдвиг синхронизации
  pillSize: 1,      // 0 компактная, 1 обычная, 2 крупная
  adaptive: true,
  speed: 60,
  hideFullscreen: true,   // прятать плашку, пока открыто полноэкранное приложение
  autoDownloadUpdates: true,   // скачивать обновления сами; если выключено — только сообщить о новой версии
  ignoredApps: [],             // приложения-источники (id медиа-сеанса Windows), которые MoonText не слушает
  // оверлей для OBS
  streamEnabled: false,
  streamPort: 17800,
  streamTheme: 'minimal',
  streamSize: 56,          // px, размер текста
  streamLines: 3,          // сколько строк показывать: 1 / 3 / 5
  streamAlign: 'center',
  streamFont: 'sans',      // sans | serif | mono | display
  streamAccent: '#ffffff',
  streamBg: 55,            // непрозрачность подложки, %
  streamWords: true,       // пословная подсветка
  streamCover: false,
  streamMeta: false,       // название и исполнитель
  pillAccent: '#ffffff',
  pillOpacity: 94,
  pillMoon: true,
  pillRound: true,
  pillWave: false,   // волна: слова на плашке качаются по очереди
  pill60: true,      // the pill is updated 60 times a second instead of 25 (smoother words and fill, costs more CPU)
  pillEco: false,    // экономный режим: плашка без плавных переходов (почти не грузит процессор)
  pillMaxW: 320,
  pillAnim: 'run',   // run | fade | rise | pop | blur | fill
  pillPos: 'left',   // left | center | right
  pillOffset: 0,     // px от края
  bgBeat: 40,           // how strongly the background reacts to the loudness, 0 = off
  vizReal: true,        // equalizer reacts to the real sound of the computer (loopback capture, nothing is recorded)
  island: true,         // «остров» с треком сверху на вкладке «Сейчас играет»
  bgStyle: 'flow',      // фон окна: flow | soft | stars | off
  snow: true,           // falling snow over the background: a decoration, switched on its own
  coverAccent: true,    // подсветка на вкладке «Сейчас играет» берёт цвет из обложки
  hqCovers: true,       // only sharp square covers: weak ones from the player are replaced by iTunes art, or dropped
};

let settings = { ...DEFAULTS };

/* ---------- проверка настроек ---------- */
// Всё, что приходит из файла настроек или от окна, проходит через cleanPatch: неизвестные ключи и недопустимые значения отбрасываются.
const ENUMS = {
  appTheme: ['dark', 'light', 'auto'],
  pillAnim: ['run', 'fade', 'rise', 'pop', 'blur', 'fill'],
  pillPos: ['left', 'center', 'right'],
  pillSize: [0, 1, 2],
  streamTheme: ['minimal', 'glass', 'karaoke', 'neon', 'subtitles', 'terminal', 'card', 'capsule', 'aurora', 'vinyl', 'equalizer', 'pill', 'broadcast', 'editorial'],
  streamFont: ['sans', 'serif', 'mono', 'display'],
  streamAlign: ['left', 'center', 'right'],
  streamLines: [1, 3, 5],
  bgStyle: ['flow', 'soft', 'stars', 'off'],
};
const RANGES = {
  offset: [-2000, 2000], speed: [0, 100], pillOpacity: [30, 100], pillMaxW: [200, 420], pillOffset: [0, 600],
  streamPort: [1024, 65535], streamSize: [24, 120], streamBg: [0, 100], bgBeat: [0, 100],
};
const BOOLS = ['autoDownloadUpdates', 'pillWave', 'pill60', 'pillEco', 'autostart', 'showPill', 'wordAnim', 'adaptive', 'hideFullscreen', 'streamEnabled', 'streamWords', 'streamCover', 'streamMeta', 'pillMoon', 'pillRound', 'coverAccent', 'island', 'vizReal', 'hqCovers', 'snow'];
const COLORS = ['pillAccent', 'streamAccent'];

function cleanPatch(src) {
  const out = {};
  if (!src || typeof src !== 'object' || Array.isArray(src)) return out;
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const v = src[key];
    if (ENUMS[key]) { if (ENUMS[key].includes(v)) out[key] = v; }
    else if (RANGES[key]) {
      const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
      if (Number.isFinite(n)) out[key] = Math.round(Math.min(RANGES[key][1], Math.max(RANGES[key][0], n)));
    }
    else if (BOOLS.includes(key)) { if (typeof v === 'boolean') out[key] = v; }
    else if (COLORS.includes(key)) { if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) out[key] = v.toLowerCase(); }
    else if (key === 'ignoredApps') {
      if (Array.isArray(v)) out[key] = [...new Set(v.filter(x => typeof x === 'string' && x.trim() && x.length <= 200).map(x => x.trim()))].slice(0, 50);
    }
  }
  return out;
}
let settingsFile;
let mainWin = null;
let pillWin = null;
let tray = null;
let quitting = false;
let fullscreen = false;
const startHidden = process.argv.includes('--hidden');
// иначе Windows может счесть плашку перекрытой и Chromium перестанет её рисовать
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// сбой в фоне не должен показывать системный диалог ошибки
process.on('uncaughtException', e => console.error('uncaught:', e));
process.on('unhandledRejection', e => console.error('unhandled:', e));

// второй экземпляр просто показывает уже запущенный
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.on('second-instance', () => showMain());
app.on('child-process-gone', (_, d) => {
  if (d.type !== 'GPU') return;
  logEvent('gpu process gone: ' + d.reason);
  setTimeout(() => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.invalidate(); }, 600);
});

// последнее известное состояние — отдаём новым окнам
const snap = { track: null, state: null, cover: null, accent: null, lyrics: null, none: true };
// cover candidates for the current track: the one from the player and the one from iTunes
const art = { native: null, sharp: false, itunes: null, tried: false, done: false };
const resetArt = () => Object.assign(art, { native: null, sharp: false, itunes: null, tried: false, done: false });

// цвет обложки нужен только вкладке «Сейчас играет»
function setCoverAccent(cover) {
  const next = settings.coverAccent && cover ? coverAccent(cover) : null;
  if (next === snap.accent) return;
  snap.accent = next;
  broadcast({ type: 'accent', accent: next });
}

/* ---------- настройки ---------- */
function loadSettings() {
  try { settings = { ...DEFAULTS, ...cleanPatch(JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''))) }; } catch { /* первый запуск или файл повреждён — берём значения по умолчанию */ }
}
let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSettings, 300);
}
function flushSettings() {
  clearTimeout(saveTimer);
  try { fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); } catch { /* не критично */ }
}

/* ---------- event log for problem reports ---------- */
const eventLog = [];
function logEvent(msg) {
  eventLog.push(`${new Date().toTimeString().slice(0, 8)} ${String(msg).slice(0, 220)}`);
  if (eventLog.length > 60) eventLog.shift();
}

/* ---------- журнал плашки ---------- */
let lastVisSig = '';
function plog(msg) {
  try {
    const f = path.join(app.getPath('userData'), 'pill.log');
    if (fs.existsSync(f) && fs.statSync(f).size > 100000) fs.writeFileSync(f, '');
    fs.appendFileSync(f, `${new Date().toISOString()} ${msg}\n`);
  } catch { /* журнал необязателен */ }
}

/* ---------- сервер оверлея для OBS ---------- */
const stream = new StreamServer(path.join(__dirname, 'src'), () => ({ type: 'init', ...snap, accent: null, settings }));
stream.on('status', () => broadcast({ type: 'stream', status: stream.status }));
async function syncStream() {
  if (settings.streamEnabled) await stream.start(settings.streamPort);
  else await stream.stop();
  broadcast({ type: 'stream', status: stream.status });
}

/* ---------- рассылка ---------- */
// the pill and the OBS overlay get only what they draw: covers, update news and source lists are not copied to the pill
const PILL_MSGS = new Set(['settings', 'track', 'state', 'lyrics', 'shift', 'none']);
const OVERLAY_MSGS = new Set([...PILL_MSGS, 'cover']);
function broadcast(msg) {
  if (process.env.MOONTEXT_DEBUG && msg.type !== 'state') {
    const brief = { ...msg }; if (brief.cover) brief.cover = `<${brief.cover.length} chars>`; if (brief.lines) brief.lines = `<${brief.lines.length} lines>`; if (brief.plain) brief.plain = `<${brief.plain.length}>`;
    console.log('[moontext]', JSON.stringify(brief).slice(0, 300));
  }
  const hidden = msg.type === 'state' && mainWin && !mainWin.isDestroyed() && (!mainWin.isVisible() || mainWin.isMinimized());     // hidden window gets the state on show
  if (mainWin && !mainWin.isDestroyed() && !hidden) mainWin.webContents.send('msg', msg);
  if (PILL_MSGS.has(msg.type) && pillWin && !pillWin.isDestroyed()) pillWin.webContents.send('msg', msg);
  if (OVERLAY_MSGS.has(msg.type)) stream.send(msg);
}

/* ---------- окна ---------- */
/** Тема окна с учётом режима «как в системе». */
const resolvedTheme = () => (settings.appTheme === 'auto' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : settings.appTheme);

/** Кнопки окна (свернуть/закрыть) и подложка подстраиваются под тему. */
function applyChrome() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const light = resolvedTheme() === 'light';
  mainWin.setBackgroundColor(light ? '#eef0f6' : '#000000');
  mainWin.setTitleBarOverlay({ color: '#00000000', symbolColor: light ? '#12141c' : '#ffffff', height: 44 });
}
nativeTheme.on('updated', () => { if (settings.appTheme === 'auto') applyChrome(); });

function createMain() {
  mainWin = new BrowserWindow({
    width: 1180, height: 760, minWidth: 960, minHeight: 620,
    backgroundColor: resolvedTheme() === 'light' ? '#eef0f6' : '#000000',
    title: 'MoonText',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: !startHidden,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: resolvedTheme() === 'light' ? '#12141c' : '#ffffff', height: 44 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  mainWin.setMenuBarVisibility(false);
  // масштаб не меняется: вёрстка рассчитана на 100%, а Ctrl+колесо/Ctrl+плюс её ломали
  mainWin.webContents.on('zoom-changed', () => mainWin.webContents.setZoomLevel(0));
  mainWin.webContents.on('did-finish-load', () => mainWin.webContents.setZoomLevel(0));
  mainWin.loadFile(path.join(__dirname, 'src', 'index.html'));
  // крестик сворачивает в трей, выйти можно из меню трея
  mainWin.on('close', e => {
    if (quitting) return;
    e.preventDefault();
    mainWin.hide();
  });
  mainWin.on('closed', () => { mainWin = null; });
  // after quick hide/minimize cycles Windows can leave the window black until it is repainted
  const repaint = () => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.invalidate(); };
  const resync = () => {
    if (snap.state && mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('msg', { type: 'state', state: snap.state });
    repaint(); setTimeout(repaint, 120); setTimeout(repaint, 500);
  };
  mainWin.on('show', resync);
  mainWin.on('restore', resync);
  mainWin.on('focus', repaint);
  mainWin.webContents.on('render-process-gone', (_, d) => {
    logEvent('window renderer gone: ' + d.reason);
    if (mainWin && !mainWin.isDestroyed() && d.reason !== 'clean-exit') setTimeout(() => mainWin && !mainWin.isDestroyed() && mainWin.webContents.reload(), 300);
  });
}

function showMain() {
  if (!mainWin || mainWin.isDestroyed()) createMain();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Открыть MoonText', click: showMain },
    { type: 'separator' },
    {
      label: 'Плашка на панели задач', type: 'checkbox', checked: settings.showPill,
      click: item => applySettingsPatch({ showPill: item.checked }),
    },
    { label: 'Перезапустить плашку', click: () => refreshPill(true) },
    { label: 'Telegram разработчика (XanorCODE)', click: () => shell.openExternal('https://t.me/xanorcode') },
    { label: 'GitHub разработчика', click: () => shell.openExternal('https://github.com/XanorCODE') },
    { type: 'separator' },
    { label: 'Выход', click: () => { quitting = true; app.quit(); } },
  ]);
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'tray.png'));
  tray = new Tray(img);
  tray.setToolTip('MoonText');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', showMain);
}

/** Высота панели задач (если она снизу), иначе 48. */
function taskbarHeight() {
  const d = screen.getPrimaryDisplay();
  const tb = (d.bounds.y + d.bounds.height) - (d.workArea.y + d.workArea.height);
  return Math.max(tb > 0 ? tb : 48, 44);
}

/** Поднять уже показанное окно плашки поверх панели задач. На скрытом окне moveTop() его показывает сам. */
function raisePill() {
  if (!pillWin || pillWin.isDestroyed() || !pillWin.isVisible()) return;
  pillWin.setAlwaysOnTop(true, 'screen-saver');
  pillWin.moveTop();
}

function placePill() {
  if (!pillWin || pillWin.isDestroyed()) return;
  const d = screen.getPrimaryDisplay();
  const b = d.bounds;
  const h = taskbarHeight();
  const W = 480, off = settings.pillOffset || 0;
  let x = b.x + 12 + off;                                                  // слева, у виджетов
  if (settings.pillPos === 'center') x = b.x + Math.round((b.width - W) / 2) + off;
  if (settings.pillPos === 'right') x = b.x + b.width - W - 260 - off;      // 260 — область трея и часов
  x = Math.min(Math.max(x, b.x), b.x + b.width - W);
  pillWin.setBounds({ x, y: b.y + b.height - h, width: W, height: h });
  raisePill();
}

function createPill() {
  if (pillWin && !pillWin.isDestroyed()) return;
  plog('create: создаю окно плашки');
  pillWin = new BrowserWindow({
    width: 480, height: 48,
    frame: false, transparent: true, resizable: false, movable: false,
    minWidth: 100, minHeight: 20,
    focusable: false, skipTaskbar: true, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  pillWin.setIgnoreMouseEvents(true);
  if (process.env.MOONTEXT_DEBUG) {
    pillWin.webContents.on('console-message', (_, lvl, msg, line, src) => console.log('[pill]', lvl, msg, src + ':' + line));
    pillWin.webContents.on('did-fail-load', (_, code, desc) => console.log('[pill] load failed', code, desc));
    pillWin.webContents.on('render-process-gone', (_, d) => console.log('[pill] gone', d.reason));
  }
  // Windows может сделать окно выше заказанного — страница сама центрируется по высоте панели
  pillWin.loadFile(path.join(__dirname, 'src', 'pill.html'), { query: { h: String(taskbarHeight()) } });
  // Окно показываем только когда страница сама сообщила, что нарисовала первый кадр ('pill:ready').
  // Раньше его показывал moveTop() внутри placePill() — окно появлялось «пустым» и потом не перерисовывалось.
  const mine = pillWin;
  mine._ready = false;
  mine._shownByUs = false;
  pillWin.once('ready-to-show', () => placePill());
  setTimeout(() => {
    if (pillWin === mine && !mine._ready) { plog('fallback: страница не сообщила о готовности за 3 с'); mine._ready = true; updatePillVisibility(); }
  }, 3000);
  pillWin.webContents.on('render-process-gone', (_, d) => {
    plog('render-process-gone: ' + d.reason);
    if (quitting) return;
    const w = pillWin;
    pillWin = null;
    if (w && !w.isDestroyed()) w.destroy();
    setTimeout(syncPill, 500);
  });
  const self = pillWin;
  pillWin.on('closed', () => { if (pillWin === self) pillWin = null; });
}

/** Показать или спрятать плашку: прячем в полноэкранных приложениях (если включено), показываем только готовое окно. */
function updatePillVisibility() {
  if (!pillWin || pillWin.isDestroyed()) return;
  const hide = settings.hideFullscreen && fullscreen;
  const sig = `hide=${hide} fullscreen=${fullscreen} visible=${pillWin.isVisible()} ready=${pillWin._ready}`;
  if (sig !== lastVisSig) {
    lastVisSig = sig;
    plog('visibility: ' + sig);
    if (process.env.MOONTEXT_DEBUG) console.log('[pill] visibility:', sig);
  }
  if (!pillWin._ready) return;
  if (hide) { if (pillWin.isVisible()) pillWin.hide(); return; }
  if (!pillWin.isVisible()) {
    placePill();
    pillWin.showInactive();
    pillWin._shownByUs = true;
    raisePill();
  }
}

ipcMain.on('pill:ready', e => {
  const w = pillWin;
  if (!w || w.isDestroyed() || e.sender !== w.webContents) return;
  w._ready = true;
  if (w.isVisible() && !w._shownByUs) {              // окно кто-то показал раньше времени — прячем и показываем штатно
    plog('anomaly: окно стало видимым до показа — перепоказываю');
    w.hide();
  }
  updatePillVisibility();
});

/**
 * Пересоздать плашку ровно так же, как это происходит при выключении и включении галочки в настройках:
 * окно закрывается штатно, через паузу создаётся новое. Вручную это у пользователей работало, а на старте — нет.
 */
let lastPillRefresh = 0;
let pillCycling = false;
function refreshPill(force) {
  if (!settings.showPill || pillCycling) return;
  if (!force && Date.now() - lastPillRefresh < 20000) return;     // не мигаем, если только что пересоздавали
  lastPillRefresh = Date.now();
  pillCycling = true;
  plog('refresh: закрываю окно плашки');
  if (pillWin && !pillWin.isDestroyed()) pillWin.close();
  setTimeout(() => { pillCycling = false; pillWin = null; syncPill(); }, 1500);
}

function syncPill() {
  if (settings.showPill) createPill();
  else if (pillWin && !pillWin.isDestroyed()) pillWin.close();
}

/* ---------- медиа ---------- */
const media = new MediaWatcher();
let lyricsToken = 0;

async function loadLyrics(track, attempt = 1) {
  const token = ++lyricsToken;
  snap.lyrics = { key: track.key, status: 'loading' };
  broadcast({ type: 'lyrics', ...snap.lyrics });
  let payload;
  try {
    const r = await lrclib.getLyrics(track);
    payload = r.found ? { status: 'ok', ...r } : { status: 'notfound', report: r.report };
  } catch (e) {
    payload = { status: 'error', message: String(e.message || e), report: e.report };
  }
  if (token !== lyricsToken) return;           // трек уже сменился
  logEvent(`lyrics ${payload.status}${payload.source ? ' ' + payload.source : ''}${payload.report ? ' ' + JSON.stringify(payload.report) : ''}${payload.message ? ' ' + payload.message : ''}`);
  snap.lyrics = { key: track.key, ...payload };
  broadcast({ type: 'lyrics', ...snap.lyrics });
  // сеть могла моргнуть — пробуем ещё пару раз
  if (payload.status === 'error' && attempt < 3) {
    setTimeout(() => { if (snap.track?.key === track.key && token === lyricsToken) loadLyrics(track, attempt + 1); }, 15000);
  }
}

/** A cover is sharp when it is square and at least 500 px on the short side. */
function coverSharp(url) {
  try {
    const { width, height } = nativeImage.createFromDataURL(url).getSize();
    return Math.min(width, height) >= 500 && Math.abs(width / height - 1) <= 0.1;
  } catch { return false; }
}

function showCover(url) {
  if (snap.cover === url) return;
  snap.cover = url;
  broadcast({ type: 'cover', cover: url });
  setCoverAccent(url);
}

/** iTunes art for the track; force replaces the cover on screen. Nothing found online: the cover from Windows is used, however weak. */
async function findItunesCover(track, force) {
  if (art.tried) {
    if (art.done) pickFound(force);
    return;
  }
  art.tried = true;
  const found = await findCover(track, (u, o) => net.fetch(u, o), settings.hqCovers ? 1000 : 600);
  if (snap.track?.key !== track.key) return;
  art.itunes = found; art.done = true;
  pickFound(force);
}
function pickFound(force) {
  const best = art.itunes || art.native;
  if (best && (!snap.cover || force)) showCover(best);
}

/** Если Windows не отдал обложку за пару секунд — ищем в iTunes. */
function coverFallback(track) {
  setTimeout(() => {
    if (snap.track?.key !== track.key || snap.cover) return;
    findItunesCover(track, false);
  }, 3500);
}

/** The setting changed while a track plays: pick the cover again. */
function reapplyCover() {
  const track = snap.track;
  if (!track?.title) return;
  Object.assign(art, { itunes: null, tried: false, done: false });
  if (!settings.hqCovers) {
    if (art.native) showCover(art.native);
    else if (!snap.cover) findItunesCover(track, false);
  } else if (art.native && art.sharp) showCover(art.native);
  else findItunesCover(track, true);
}

let seekGuard = null;     // { sec, at, until }: куда мы только что перемотали
let seenSources = [];     // приложения, у которых сейчас есть медиа-сеанс (для списка источников в настройках)
media.on('message', m => {
  if (m.type === 'error') { logEvent('media: ' + m.message); return; }
  if (m.type === 'sources') {
    seenSources = Array.isArray(m.apps) ? m.apps.filter(x => typeof x === 'string').slice(0, 50) : [];
    broadcast({ type: 'sources', apps: seenSources });
    return;
  }
  if (m.type === 'fs') {
    fullscreen = !!m.on;
    updatePillVisibility();
    return;
  }
  if (m.type === 'none') {
    if (!snap.none) {
      Object.assign(snap, { track: null, state: null, cover: null, accent: null, lyrics: null, none: true });
      resetArt();
      lyricsToken++;
      broadcast({ type: 'none' });
    }
    return;
  }
  if (m.type === 'state') {
    snap.none = false;
    const key = `${m.artist}|${m.title}`;
    if (!snap.track || snap.track.key !== key) {
      snap.track = { key, title: m.title, artist: m.artist, album: m.album, app: m.app, dur: m.dur };
      snap.cover = null; resetArt();
      setCoverAccent(null);
      snap.lyrics = null;
      seekGuard = null;
      broadcast({ type: 'track', track: snap.track });
      if (m.title) { loadLyrics(snap.track); coverFallback(snap.track); }
      else lyricsToken++;
    } else if (m.dur > 0 && snap.track.dur !== m.dur) {
      snap.track.dur = m.dur;
      broadcast({ type: 'track', track: snap.track, keepLyrics: true });
    }
    let pos = m.pos, updated = m.updated;
    if (seekGuard) {                                  // сразу после перемотки плеер ещё недолго отдаёт старую позицию — подменяем её на ожидаемую
      const now = Date.now(), playing = m.status === 'Playing';
      const expected = seekGuard.sec + (playing ? (now - seekGuard.at) / 1000 : 0);
      const reported = pos + (playing && updated > 1e12 ? Math.max(0, (now - updated) / 1000) : 0);
      if (Math.abs(reported - expected) <= 1.5) seekGuard = null;          // плеер перемотал — дальше верим ему
      else if (now > seekGuard.until) seekGuard = null;                    // плеер перемотку не принял — показываем как есть
      else { pos = expected; updated = now; }
    }
    snap.state = { status: m.status, pos, dur: m.dur, updated, at: Date.now() };
    broadcast({ type: 'state', state: snap.state });
    return;
  }
  if (m.type === 'cover') {
    if (snap.track && snap.track.title === m.title) {
      art.native = `data:${sniffMime(m.data)};base64,${m.data}`;
      art.sharp = coverSharp(art.native);
      if (!settings.hqCovers || art.sharp) showCover(art.native);
      else findItunesCover(snap.track, false);                   // a weak cover stays hidden until the iTunes one arrives
    }
  }
});

/* ---------- обновления (GitHub Releases) ---------- */
let upd = { state: 'idle' };       // idle | checking | none | available | downloading | ready | error | dev
function setUpd(p) { upd = { ...upd, ...p }; broadcast({ type: 'update', update: upd }); }

/** releaseNotes приходят строкой (HTML/Markdown с GitHub) или массивом — приводим к простому тексту. */
function notesText(n) {
  const raw = Array.isArray(n) ? n.map(x => x.note || '').join('\n') : String(n || '');
  return raw.replace(/<\/(p|li|h\d|div)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/^#+\s*/gm, '').trim().slice(0, 2000);
}

function initUpdater() {
  if (!app.isPackaged) return;
  // для проверки обновления без GitHub: MOONTEXT_UPDATE_URL=http://127.0.0.1:порт (лента latest.yml)
  if (process.env.MOONTEXT_UPDATE_URL) autoUpdater.setFeedURL({ provider: 'generic', url: process.env.MOONTEXT_UPDATE_URL });
  autoUpdater.autoDownload = settings.autoDownloadUpdates !== false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => setUpd({ state: 'checking' }));
  // автоскачивание выключено — только сообщаем, что есть новая версия; скачать можно кнопкой
  autoUpdater.on('update-available', i => setUpd({ state: autoUpdater.autoDownload ? 'downloading' : 'available', version: i.version, percent: 0, notes: notesText(i.releaseNotes) }));
  autoUpdater.on('update-not-available', () => setUpd({ state: 'none' }));
  autoUpdater.on('download-progress', p => setUpd({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', i => setUpd({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => { const msg = String(e?.message || e).split('\n')[0]; logEvent('update: ' + msg); setUpd({ state: 'error', message: msg }); });
  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 8000);
  setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 4 * 3600 * 1000);
}

ipcMain.handle('update:check', () => {
  if (!app.isPackaged) return setUpd({ state: 'dev' });
  if (upd.state === 'checking' || upd.state === 'downloading') return;
  return autoUpdater.checkForUpdates().catch(() => {});
});
ipcMain.handle('update:download', () => {
  if (!app.isPackaged || upd.state !== 'available') return;
  setUpd({ state: 'downloading', percent: 0 });
  return autoUpdater.downloadUpdate().catch(e => setUpd({ state: 'error', message: String(e?.message || e).split('\n')[0] }));
});
ipcMain.handle('update:install', () => {
  if (upd.state !== 'ready') return;
  quitting = true;
  flushSettings();
  // тихая установка поверх текущей и сразу запуск новой версии — без окна мастера установки
  autoUpdater.quitAndInstall(true, true);
});

/* ---------- IPC ---------- */
ipcMain.handle('init', e => (pillWin && !pillWin.isDestroyed() && e.sender === pillWin.webContents
  ? { ...snap, cover: null, accent: null, settings }
  : { ...snap, settings, version: app.getVersion(), update: upd, stream: stream.status, sources: seenSources }));
ipcMain.handle('copy', (_, text) => { if (typeof text === 'string' && text.length < 500) clipboard.writeText(text); });
ipcMain.handle('open-link', (_, key) => {
  // наружу открываем только заранее известные ссылки
  if (key === 'telegram') shell.openExternal('https://t.me/xanorcode');
  if (key === 'github') shell.openExternal('https://github.com/XanorCODE');
});
/** What a stutter report needs about the computer: screen, video card, hardware acceleration, power, and how busy the processes are. */
async function machineInfo() {
  const out = [], os = require('os');
  const safe = async (f) => { try { await f(); } catch { /* the line is simply left out */ } };
  await safe(() => {
    const all = screen.getAllDisplays(), d = screen.getPrimaryDisplay();
    out.push(`Экран: ${d.size.width}x${d.size.height}, масштаб ${d.scaleFactor}, ${d.displayFrequency} Гц, мониторов: ${all.length}${all.length > 1 ? ' (' + all.map(x => x.displayFrequency + ' Гц').join(', ') + ')' : ''}`);
  });
  await safe(async () => {
    const g = await Promise.race([app.getGPUInfo('complete'), new Promise((_, no) => setTimeout(no, 4000))]);
    const dev = (g.gpuDevice || []).map(x => `${(x.vendorId || 0).toString(16)}:${(x.deviceId || 0).toString(16)}${x.active ? '*' : ''} драйвер ${x.driverVersion || '?'}`).join('; ');
    const r = g.auxAttributes && g.auxAttributes.glRenderer;
    out.push(`Видеокарта: ${dev || 'нет данных'}${r ? ' · ' + r : ''}`);
  });
  await safe(() => {
    const f = app.getGPUFeatureStatus();
    out.push(`Ускорение: композитинг ${f.gpu_compositing}, растеризация ${f.rasterization}, canvas ${f['2d_canvas']}`);
  });
  await safe(() => {
    const c = os.cpus();
    out.push(`Система: ${c[0] ? c[0].model.trim() : '?'} x${c.length}, ОЗУ ${Math.round(os.totalmem() / 2 ** 30)} ГБ, свободно ${Math.round(os.freemem() / 2 ** 30)} ГБ`);
  });
  await safe(() => out.push(`Питание: ${powerMonitor.isOnBatteryPower() ? 'от батареи' : 'от сети'}`));
  await safe(async () => {
    app.getAppMetrics();                                   // the load is counted since the previous call
    await new Promise(r => setTimeout(r, 1500));
    const by = {};
    for (const p of app.getAppMetrics()) { const k = p.type === 'Tab' ? 'окна' : p.type; by[k] = by[k] || { cpu: 0, mb: 0 }; by[k].cpu += p.cpu.percentCPUUsage; by[k].mb += (p.memory.workingSetSize || 0) / 1024; }
    out.push('Нагрузка за 1,5 с: ' + Object.entries(by).map(([k, v]) => `${k} ${v.cpu.toFixed(0)}% (${v.mb.toFixed(0)} МБ)`).join(', '));
  });
  return out;
}

function buildReport(info = [], frames = null) {
  const t = snap.track, ly = snap.lyrics;
  const lyr = !ly ? 'нет данных'
    : ly.status === 'ok' ? `найден (${ly.edited ? 'свой' : ly.source}${ly.synced ? `, синхронизирован, строк: ${ly.lines?.length || 0}` : ', без синхронизации'})`
    : `${ly.status}${ly.report ? ' ' + JSON.stringify(ly.report) : ''}${ly.message ? ' ' + ly.message : ''}`;
  let pill = [];
  try { pill = fs.readFileSync(path.join(app.getPath('userData'), 'pill.log'), 'utf8').split('\n').filter(Boolean).slice(-15); } catch { /* no log yet */ }
  return [
    '```text',
    `MoonText ${app.getVersion()} · Windows ${require('os').release()} · Electron ${process.versions.electron}`,
    `Трек: ${t ? `${t.artist} — ${t.title} (${t.app})` : 'ничего не играет'}`,
    `Текст: ${lyr}`,
    `Источники: ${seenSources.join(', ') || 'нет'}; игнорируются: ${(settings.ignoredApps || []).join(', ') || 'нет'}`,
    `Настройки: ${JSON.stringify(settings)}`,
    ...info,
    ...(frames ? [`Кадры окна: ${frames}`] : []),
    '', 'Журнал:', ...eventLog, '', 'Плашка:', ...pill,
    '```',
  ].join('\n');
}
/** The window sends numbers and short words only: anything else is dropped. */
function framesLine(x) {
  if (!x || typeof x !== 'object') return null;
  const num = v => (Number.isFinite(v) ? Math.round(v * 10) / 10 : '?'), str = v => String(v ?? '').slice(0, 160);
  return `${num(x.ticks)} тактов, средний ${num(x.meanMs)} мс (норма 33), p95 ${num(x.p95Ms)} мс, дольше 50 мс: ${num(x.over50)}%, дольше 100 мс: ${num(x.over100)}% (данные ${num(x.agoSec)} с назад); окно ${str(x.win)}, масштаб ${num(x.dpr)}, экран ${str(x.screen)}, вкладка ${str(x.page)}; ${str(x.fx)}; отключено само: ${Array.isArray(x.relief) ? x.relief.map(str).join(', ') || 'нет' : 'нет'}`;
}
ipcMain.handle('diag:report', async (_, extra) => {
  const text = buildReport(await machineInfo(), framesLine(extra));
  if (process.env.MOONTEXT_FAKE) return { ok: true, size: text.length, text };          // test mode: neither the clipboard nor the browser is touched
  clipboard.writeText(text);
  shell.openExternal('https://github.com/XanorCODE/MoonText/issues/new');
  return { ok: true, size: text.length };
});
ipcMain.handle('stream:open', () => {
  if (stream.status.running) shell.openExternal(`http://127.0.0.1:${stream.status.port}/overlay`);
});
ipcMain.handle('control', (_, cmd) => {
  if (typeof cmd === 'string' && /^(toggle|play|pause|next|prev|seek:\d{1,6}(\.\d{1,3})?)$/.test(cmd)) {
    if (cmd.startsWith('seek:')) seekGuard = { sec: parseFloat(cmd.slice(5)), at: Date.now(), until: Date.now() + 2000 };
    media.send(cmd);
  }
});
ipcMain.handle('library', () => lrclib.library());

const idOf = x => (x && typeof x.title === 'string' && x.title.length <= 200 && (x.artist === undefined || (typeof x.artist === 'string' && x.artist.length <= 200)))
  ? { title: x.title, artist: x.artist || '' } : null;
const isPlaying = id => snap.track && `${snap.track.artist}|${snap.track.title}`.toLowerCase() === `${id.artist}|${id.title}`.toLowerCase();

ipcMain.handle('lyrics:get', (_, x) => {
  const id = idOf(x);
  return id ? lrclib.readCached(id.artist, id.title) : null;
});
ipcMain.handle('lyrics:save', (_, x) => {
  const id = idOf(x);
  if (!id) return { ok: false };
  const result = lrclib.saveEdited({ ...id, lines: x.lines, plain: x.plain });
  if (!result) return { ok: false };
  logEvent('lyrics saved by user');
  if (isPlaying(id)) {
    lyricsToken++;
    snap.lyrics = { key: snap.track.key, status: 'ok', ...result };
    broadcast({ type: 'lyrics', ...snap.lyrics });
  }
  return { ok: true };
});
ipcMain.handle('lyrics:shift', (_, x) => {
  const id = idOf(x);
  if (!id || !Number.isFinite(x.shift)) return { ok: false };
  const shift = lrclib.setShift(id.artist, id.title, x.shift);
  if (shift === null) return { ok: false };
  if (isPlaying(id)) {
    if (snap.lyrics) snap.lyrics.shift = shift;
    broadcast({ type: 'shift', shift });
  }
  return { ok: true, shift };
});
ipcMain.handle('lyrics:reset', (_, x) => {
  const id = idOf(x);
  if (!id) return { ok: false };
  lrclib.resetCached(id.artist, id.title);
  logEvent('lyrics reset by user');
  if (isPlaying(id)) loadLyrics(snap.track);
  return { ok: true };
});
function applySettingsPatch(rawPatch) {
  const patch = cleanPatch(rawPatch);
  if (!Object.keys(patch).length) return settings;
  settings = { ...settings, ...patch };
  saveSettings();
  // в режиме разработки автозапуск зарегистрировал бы голый electron.exe без приложения
  if ('autostart' in patch && app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!settings.autostart, args: ['--hidden'] });
  if ('showPill' in patch) { syncPill(); tray?.setContextMenu(buildTrayMenu()); }
  if ('pillPos' in patch || 'pillOffset' in patch) placePill();
  if ('hideFullscreen' in patch) updatePillVisibility();
  if ('autoDownloadUpdates' in patch && app.isPackaged) autoUpdater.autoDownload = !!settings.autoDownloadUpdates;
  if ('ignoredApps' in patch) media.setIgnored(settings.ignoredApps);
  if ('appTheme' in patch) applyChrome();
  if ('coverAccent' in patch) { snap.accent = null; setCoverAccent(snap.cover); }
  if ('hqCovers' in patch) reapplyCover();
  if ('streamEnabled' in patch || 'streamPort' in patch) syncStream();
  broadcast({ type: 'settings', settings });
  return settings;
}
ipcMain.handle('settings', (_, patch) => applySettingsPatch(patch));

/* ---------- старт ---------- */
app.whenReady().then(() => {
  // spectrum for the equalizer: the window asks for the system sound; only levels are read, nothing is recorded or sent anywhere
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!mainWin || mainWin.isDestroyed() || request.frame?.processId !== mainWin.webContents.getProcessId()) return callback({});
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
      .then(sources => callback(sources[0] ? { video: sources[0], audio: 'loopback' } : {}))
      .catch(() => callback({}));
  });
  Menu.setApplicationMenu(null);     // убираем стандартное меню: вместе с ним уходят горячие клавиши масштаба, перезагрузки и DevTools
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  loadSettings();
  lrclib.init(app.getPath('userData'), (url, opts) => net.fetch(url, opts));
  createMain();
  createTray();
  syncPill();
  logEvent('start');
  media.setIgnored(settings.ignoredApps);
  // heavy background work starts after the window has loaded
  let started = false;
  const startLate = () => {
    if (started) return;
    started = true;
    setTimeout(() => { initUpdater(); syncStream(); media.start(); }, 300);
  };
  mainWin.webContents.once('did-finish-load', startLate);
  setTimeout(startLate, 2500);
  setInterval(placePill, 4000);                       // геометрия: панель могла сдвинуться
  // клик по панели задач поднимает её над остальными topmost-окнами — возвращаем плашку почти сразу
  setInterval(() => {
    if (pillCycling) return;
    if (settings.showPill && (!pillWin || pillWin.isDestroyed())) { syncPill(); return; }
    if (!pillWin || pillWin.isDestroyed()) return;
    if (!pillWin.isVisible()) { if (pillWin._ready && !(settings.hideFullscreen && fullscreen)) updatePillVisibility(); return; }
    raisePill();
  }, 250);
  screen.on('display-metrics-changed', placePill);
});

app.on('before-quit', () => { quitting = true; flushSettings(); stream.stop(); media.stop(); });
app.on('window-all-closed', () => { /* живём в трее */ });
