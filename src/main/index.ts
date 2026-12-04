import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net, powerSaveBlocker, safeStorage, session, shell, webContents } from 'electron';
import { join, extname, basename, dirname, resolve as resolvePath } from 'path';
import { existsSync, mkdirSync, promises as fsp } from 'fs';
import { get as httpsGet } from 'https';
import { execFile } from 'child_process';
import * as os from 'os';
import { Socket } from 'net';
import { detectPlatform, applyPlatformFlags, getValidAngleBackends, devWindowIcon, clampFrameCap } from './platform';
import { config, Keybind, DEFAULT_KEYBINDS, SavedAccount, DEFAULT_CONFIG, SocialMusicSource } from './config';
import { initSwapperProtocol, registerSwapperFileProtocol, ResourceSwapper, filePathToSwapURL } from './swapper';
import { listSkyImages, resolveSkyImage, SKIES_DIR, SKY_TEXTURE_RE, SKY_IMAGE_EXTS } from './sky-textures';
import { UserscriptManager } from './userscripts';
import { ALL_CLIENT_CSS, HIDE_ADS_CSS, CONSENT_DISMISS_JS } from './client-ui';
import { electronLog, getLogPath, closeLogStreams } from './logger';
import { checkForUpdate, downloadUpdate, installUpdate, checkForUpdateNotice, RELEASES_URL } from './updater';
import { macCanSelfUpdate, runMacSelfUpdate } from './mac-updater';
import { createSplash, splashStatus, splashPrompt, splashAlive, splashElapsed, getSplash, onSplashUserClosed, closeSplash } from './splash';
import { DiscordRPC } from './discord-rpc';
import { listThemes, getThemeCSS, listLoadingThemes, getLoadingScreenCSS, GAME_THEMES_DIR, SOCIAL_THEMES_DIR } from './css-themes';
import { TabManager } from './tab-manager';
import { openRankedQueue, DEFAULT_RANKED_AUDIO_URL } from './ranked-queue';
import { loadOfficialMaps } from './official-maps';
import { takeScreenshot, openScreenshotsFolder } from './screenshot';
import { blockOffsiteRedirects, isGameURL, isKrunkerHost, isKrunkerPage, safeOpenExternal } from './links';
import { logProcessCrashes } from './crash-log';
import { applyClientStatsImport, clientStatsSnapshot, flushClientStats, prepareClientStatsImport, setClientStatsAccount, setClientStatsMouseFree, startClientStats, stopClientStats } from './client-stats';

const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
};
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const MAX_MUSIC_BYTES = 30 * 1024 * 1024;

/** The extension allowlist is load-bearing — this inlines file bytes into a renderer. */
async function readAudio(path: string, maxBytes: number): Promise<{ bytes: Buffer; mime: string } | null> {
  try {
    const mime = AUDIO_MIME[extname(path).toLowerCase()];
    if (!mime) throw new Error('unsupported audio type');
    const stat = await fsp.stat(path);
    if (!stat.isFile()) throw new Error('not a file');
    if (stat.size > maxBytes) {
      electronLog.warn(`[KCC] Audio file too large (${stat.size} bytes, max ${maxBytes}): ${path}`);
      return null;
    }
    return { bytes: await fsp.readFile(path), mime };
  } catch (err) {
    electronLog.warn(`[KCC] Audio file invalid (${path}):`, err);
    return null;
  }
}

async function resolveRankedAudioUrl(setting: string): Promise<string> {
  const s = (setting || '').trim();
  if (!s) return DEFAULT_RANKED_AUDIO_URL;
  if (/^https?:\/\//i.test(s)) return s;
  const a = await readAudio(s, MAX_AUDIO_BYTES);
  return a ? `data:${a.mime};base64,${a.bytes.toString('base64')}` : DEFAULT_RANKED_AUDIO_URL;
}

/** Like resolveRankedAudioUrl but with no built-in default — empty/unreadable → ''. */
async function resolveAudioUrl(setting: string): Promise<string> {
  const s = (setting || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  const a = await readAudio(s, MAX_AUDIO_BYTES);
  return a ? `data:${a.mime};base64,${a.bytes.toString('base64')}` : '';
}

/** Local files come back as raw bytes for a Blob; base64 would add a third again. */
async function resolveSocialMusic(setting: string): Promise<SocialMusicSource> {
  const s = (setting || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return { url: s };
  return await readAudio(s, MAX_MUSIC_BYTES);
}

// ── App version for API calls ──
// eslint-disable-next-line @typescript-eslint/no-require-imports
const appVersion: string = require('../../package.json').version;

// ── Region ping cache ──
const SERVER_MAP: Record<string, string> = {
  'us-ca-sv': 'SV', 'jb-hnd': 'TOK', 'de-fra': 'FRA',
  'as-mb': 'MBI', 'au-syd': 'SYD', 'sgp': 'SIN',
  'us-tx': 'DAL', 'me-bhn': 'BHN', 'brz': 'BRZ', 'us-nj': 'NY',
};
const pingCache: Record<string, number> = {};
let gamePingCache = { key: '', ms: -1, at: 0 };
let pingCacheTime = 0;
let pingRefresh: Promise<void> | null = null;

function osPing(host: string): Promise<number> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    // -W units differ by platform: seconds on Linux, milliseconds on macOS/BSD. Sending
    // Linux's '2' to BSD ping waits 2ms, so the reply arrives outside the wait window and
    // ping omits the per-packet 'time=' line the regex below needs — every region read -1.
    const wait = process.platform === 'darwin' ? '2000' : '2';
    const args = isWin ? ['-n', '1', '-w', '1500', host] : ['-c', '1', '-W', wait, host];
    execFile('ping', args, { timeout: 3000 }, (err, stdout) => {
      if (err) { resolve(-1); return; }
      const match = stdout.match(/time[=<]([\d.]+)\s*ms/i);
      if (match) resolve(Math.round(parseFloat(match[1])));
      else resolve(-1);
    });
  });
}

// One round at a time. Regions land in the cache as they answer, and one that fails keeps its last value.
function refreshRegionPings(): Promise<void> {
  pingRefresh ??= (async () => {
    try {
      const res = await net.fetch('https://matchmaker.krunker.io/ping-list?hostname=krunker.io', { signal: AbortSignal.timeout(4000) });
      const serverIPs = await res.json() as Record<string, string>;
      await Promise.allSettled(Object.entries(serverIPs).map(async ([server, ip]) => {
        const host = ip.split(':')[0];
        let latency = await osPing(host);
        if (latency < 0) latency = await osPing(host);
        if (latency >= 0) pingCache[SERVER_MAP[server] ?? server] = latency;
      }));
      pingCacheTime = Date.now();
    } catch (err) {
      electronLog.error('[KCC] Ping regions error:', err);
    } finally {
      pingRefresh = null;
    }
  })();
  return pingRefresh;
}

// ── Direct server ping (TCP-connect timing — measures the same TCP path the game's WebSocket uses) ──
let _pingTimer: NodeJS.Timeout | null = null;
let _pingTarget: { host: string; port: number } | null = null;

function tcpPing(host: string, port: number): Promise<number> {
  return new Promise((resolve) => {
    const sock = new Socket();
    const start = process.hrtime.bigint();
    const done = (ms: number) => { sock.destroy(); resolve(ms); };
    sock.setTimeout(1800);
    sock.once('connect', () => done(Math.round(Number(process.hrtime.bigint() - start) / 1_000_000)));
    sock.once('error', () => done(-1));
    sock.once('timeout', () => done(-1));
    try { sock.connect(port, host); } catch { done(-1); }
  });
}

function setPingTarget(host: string, port: number, win: BrowserWindow): void {
  const wantPolling = !!config.get('ui')?.directServerPing;
  const sameTarget = _pingTarget?.host === host && _pingTarget?.port === port;
  // Timer state is part of the dedupe: the target survives an F5, so comparing
  // host/port alone would skip starting the timer after the setting is enabled.
  if (sameTarget && !!_pingTimer === wantPolling) return;
  if (_pingTimer) clearInterval(_pingTimer);
  _pingTimer = null;
  _pingTarget = { host, port };
  if (!wantPolling) return;
  const measure = async () => {
    if (!_pingTarget || win.isDestroyed()) return;
    const ms = await tcpPing(_pingTarget.host, _pingTarget.port);
    if (ms < 0 || win.isDestroyed() || win.webContents.isDestroyed()) return;
    // The render frame can be disposed mid-navigation (or by a renderer crash) while
    // the window itself survives; send() then throws "Render frame was disposed".
    try { win.webContents.send('server-ping', ms); } catch { /* frame gone */ }
  };
  measure();
  _pingTimer = setInterval(measure, 2000);
}

function stopServerPing(): void {
  if (_pingTimer) clearInterval(_pingTimer);
  _pingTimer = null;
  _pingTarget = null;
}


// ── Platform flags (must run before app.ready) ──
const platformInfo = detectPlatform();
const advancedConfig = { ...DEFAULT_CONFIG.advanced, ...config.get('advanced') };
const perfConfig = { ...DEFAULT_CONFIG.performance, ...config.get('performance') };

// Self-heal angleBackend if a previous version's value is no longer valid for this platform (e.g. user picked 'vulkan', 'd3d9', etc., and we removed it).
const validBackends = getValidAngleBackends(platformInfo);
if (advancedConfig.angleBackend && !validBackends.includes(advancedConfig.angleBackend)) {
  electronLog.warn(`[KCC] Invalid angleBackend '${advancedConfig.angleBackend}' for ${platformInfo.os}, resetting to 'default'`);
  advancedConfig.angleBackend = 'default';
  config.set('advanced', { ...config.get('advanced'), angleBackend: 'default' });
}

applyPlatformFlags(platformInfo, advancedConfig, perfConfig);
logProcessCrashes();

// Live frame-cap changes are safe only in sessions launched without
// CustomMaxPendingFrames (cap and deeper frame queue are mutually exclusive —
// depth ≥ 2 decouples the renderer from the paced draw loop) and with the FPS
// uncap active. Otherwise the new value persists and applies next restart.
const launchFrameCap = clampFrameCap(perfConfig.frameCap);
const capLiveAvailable = perfConfig.fpsUnlocked &&
  (launchFrameCap > 0 || !perfConfig.higherMaxFps);
if (launchFrameCap > 0) {
  electronLog.log(`[KCC] FPS cap ${launchFrameCap}, live changes ${capLiveAvailable ? 'enabled' : 'need a restart'}`);
}

// Never override the UA: Krunker falls back to a ~4x slower item-resolution path for any
// UA it can't identify as a browser, costing seconds per spawn with randomised cosmetics.

// ── App identity (must match electron-builder appId for taskbar pin persistence) ──
app.setAppUserModelId('com.krunkercivilian.client');

// ── Resource swapper protocol (must register before app.ready) ──
initSwapperProtocol();

app.setAsDefaultProtocolClient('kcc');

// AppImages are Linux-only, and APPIMAGE is inherited by child processes, so confirm this
// process runs from that mount.
const { APPIMAGE, APPDIR } = process.env;
const appImage = process.platform === 'linux' && APPDIR && process.execPath.startsWith(APPDIR + '/') ? APPIMAGE : undefined;

// app.relaunch() can't restart an AppImage, so start a new copy the way an update does.
function restartClient(): void {
  if (appImage) return installUpdate(appImage);
  app.relaunch();
  app.quit();
}

// On Windows and Linux a link that starts the client arrives in argv
let pendingProtocolUrl: string | null = process.argv.find((arg) => arg.startsWith('kcc://')) ?? null;
let mainWindowForProtocol: BrowserWindow | null = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const kccUrl = argv.find((arg: string) => typeof arg === 'string' && arg.startsWith('kcc://'));
    if (kccUrl) {
      if (mainWindowForProtocol && !mainWindowForProtocol.isDestroyed()) {
        mainWindowForProtocol.show();
        if (mainWindowForProtocol.isMinimized()) mainWindowForProtocol.restore();
        mainWindowForProtocol.focus();
        mainWindowForProtocol.webContents.send('kcc-protocol', kccUrl);
      } else {
        pendingProtocolUrl = kccUrl;
      }
    }
  });
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (url.startsWith('kcc://')) {
    if (mainWindowForProtocol && !mainWindowForProtocol.isDestroyed()) {
      mainWindowForProtocol.show();
      mainWindowForProtocol.focus();
      mainWindowForProtocol.webContents.send('kcc-protocol', url);
    } else {
      pendingProtocolUrl = url;
    }
  }
});

// ── Ad-blocking URL patterns (matched in C++ layer, never hits JS for non-matches) ──
const BLOCKED_URL_PATTERNS = [
  '*://*.pollfish.com/*',
  '*://www.paypalobjects.com/*',
  '*://fran-cdn.frvr.com/*',
  '*://c.amazon-adsystem.com/*',
  '*://cdn.frvr.com/fran/*',
  '*://cookiepro.com/*',
  '*://*.cookiepro.com/*',
  '*://www.googletagmanager.com/*',
  '*://*.doubleclick.net/*',
  '*://storage.googleapis.com/pollfish_production/*',
  '*://coeus.frvr.com/*',
  '*://apis.google.com/js/platform.js',
  '*://imasdk.googleapis.com/*',
  '*://unpkg.com/web3*',
  '*://*.twitter.com/*',
];

// ── Bunny NPC blocklist (mirrors Glorp) ──
// Glorp nullifies these URIs via `request.SetUri(null)` — we emulate by redirecting
// to an empty data URL so Krunker's OBJLoader parses zero geometry (vs cancelling,
// which triggers fallback behavior in Krunker). 60585 is a whole-folder block (all
// file types for that asset id); 618xx are model.obj-only.
const BUNNY_URL_PATTERNS = [
  '*://user-assets.krunker.io/60585/*',
  '*://user-assets.krunker.io/61806/model.obj*',
  '*://user-assets.krunker.io/61814/model.obj*',
  '*://user-assets.krunker.io/61815/model.obj*',
  '*://user-assets.krunker.io/61818/model.obj*',
  '*://user-assets.krunker.io/61820/model.obj*',
  '*://user-assets.krunker.io/61821/model.obj*',
  '*://user-assets.krunker.io/61822/model.obj*',
  '*://user-assets.krunker.io/61823/model.obj*',
  '*://user-assets.krunker.io/61824/model.obj*',
];
const BUNNY_URL_RE = /user-assets\.krunker\.io\/(?:60585\/|(?:61806|61814|61815|61818|61820|61821|61822|61823|61824)\/model\.obj)/;
const EMPTY_RESPONSE_URL = 'data:,';
let hideBunnies = false;

// ── Turf Wars clan banner blocklist ──
// EnvRankBanner props (wall/pole banner variants) placed on official maps to
// show the owning clan. Blocking model.obj drops the whole prop, clan overlay
// included — same empty-redirect trick as the bunnies.
const TURF_BANNER_URL_PATTERNS = [
  '*://user-assets.krunker.io/64295/model.obj*',
  '*://user-assets.krunker.io/64300/model.obj*',
  '*://user-assets.krunker.io/64301/model.obj*',
  '*://user-assets.krunker.io/64303/model.obj*',
];
const TURF_BANNER_URL_RE = /user-assets\.krunker\.io\/(?:64295|64300|64301|64303)\/model\.obj/;
let hideTurfBanners = false;

// ── Escape pointer lock fix ──
const ESCAPE_POINTERLOCK_FIX_JS = `
document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape' && document.pointerLockElement) {
    document.exitPointerLock();
  }
}, true);`;

// ── Open issue count ──
const ISSUE_COUNT_URL = 'https://api.github.com/search/issues?q=repo:bigjakk/Krunker-Civilian-Client+is:issue+is:open&per_page=1';
const ISSUE_COUNT_TTL = 10 * 60 * 1000;
const ISSUE_COUNT_TIMEOUT_MS = 5000;
let issueCount: { value: Promise<number | null>; at: number } | null = null;

function fetchIssueCount(): Promise<number | null> {
  return new Promise((resolve) => {
    const req = httpsGet(ISSUE_COUNT_URL, { headers: { 'User-Agent': 'KCC' } }, (res) => {
      if (res.statusCode !== 200) {
        electronLog.warn('[KCC] Issue count returned status', res.statusCode);
        res.resume();
        resolve(null);
        return;
      }
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => {
        try {
          const total = JSON.parse(body).total_count;
          resolve(typeof total === 'number' ? total : null);
        } catch (err) {
          electronLog.warn('[KCC] Issue count parse failed:', err);
          resolve(null);
        }
      });
      res.on('error', () => resolve(null));
    });
    req.setTimeout(ISSUE_COUNT_TIMEOUT_MS, () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', (err) => {
      electronLog.warn('[KCC] Issue count fetch failed:', err);
      resolve(null);
    });
  });
}

// The unauthenticated search limit is tight, so cache the promise itself: dedupes concurrent renders and holds a failure for the TTL.
function getIssueCount(): Promise<number | null> {
  if (!issueCount || Date.now() - issueCount.at >= ISSUE_COUNT_TTL) {
    issueCount = { value: fetchIssueCount(), at: Date.now() };
  }
  return issueCount.value;
}

// ── Keybind matching ──
function matchesKeybind(input: { key: string; control: boolean; shift: boolean; alt: boolean }, bind: Keybind | undefined): boolean {
  // Caps Lock flips the case of letter keys. Stored binds aren't validated, hence the typeof.
  if (typeof bind?.key !== 'string') return false;
  return input.key.toLowerCase() === bind.key.toLowerCase()
    && input.control === bind.ctrl
    && input.shift === bind.shift
    && input.alt === bind.alt;
}

// ── Cached keybinds (avoid re-reading electron-store on every keypress) ──
let cachedKeybinds: Record<string, Keybind> | null = null;

function getKeybinds(): Record<string, Keybind> {
  if (!cachedKeybinds) {
    cachedKeybinds = { ...DEFAULT_KEYBINDS, ...config.get('keybinds') };
  }
  return cachedKeybinds;
}

// Separate async fn: preventDefault() must run while the input listener is still on the stack.
async function joinFromClipboard(win: BrowserWindow): Promise<void> {
  const text = await clipboard.readText();
  if (isGameURL(text)) win.loadURL(text);
  else electronLog.warn('[KCC] Join-from-clipboard: clipboard is not a krunker.io game URL');
}

// ── Debounced window state persistence ──
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function saveWindowState(win: BrowserWindow): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    config.set('window', {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
    });
  }, 1000);
}

app.whenReady().then(async () => {
  electronLog.log('[KCC] App ready');

  // macOS: opt out of App Nap / timer coalescing for the whole app lifetime.
  // Finder/LaunchServices-launched instances get app-role scheduling (App Nap
  // eligibility, coalesced timers, E-core steering for lower-QoS threads) that
  // degrades input/present pacing — the same build launched as a terminal child
  // consistently felt better (2026-07-08 investigation; probe-invisible, i.e.
  // below the page: present-to-glass level). prevent-app-suspension maps to
  // NSActivityUserInitiated. Held until process exit by design; no matching stop().
  if (process.platform === 'darwin') {
    powerSaveBlocker.start('prevent-app-suspension');
    electronLog.log('[KCC] App Nap / timer coalescing opt-out active (darwin)');
  }

  // ── Branded splash ──
  // Shows the poster art through the update check and the initial game load, and
  // hosts the update prompts/progress so startup is one uniform window. Closing it
  // before the main window exists quits the app (window-all-closed).
  createSplash(appVersion);

  // ── Update check ──
  // Windows NSIS, the AppImage and macOS self-install: the Setup.exe swaps the app while
  // it's closed, the AppImage file is replaced in place, and Squirrel.Mac swaps the signed
  // bundle. Windows-portable, Linux outside an AppImage, and macOS copies that can't
  // replace themselves show a notice linking the release page for a manual download.
  // Dev builds skip.
  const isPortable = !!process.env.PORTABLE_EXECUTABLE_DIR;
  const isDev = !app.isPackaged;
  const isNsisInstall = !isDev && process.platform === 'win32' && !isPortable;

  if (isDev) {
    electronLog.log('[KCC] Skipping update check (dev mode)');
  } else if (isNsisInstall || appImage) {
    try {
      electronLog.log('[KCC] Checking for updates...');
      splashStatus('Checking for updates...', -1);
      const update = await checkForUpdate(appVersion);
      if (!splashAlive()) return; // user closed the splash — app is quitting
      const skippedVer = config.get('ui')?.skippedUpdateVersion || '';
      if (update && update.version === skippedVer) {
        electronLog.log(`[KCC] Update v${update.version} available but skipped by user preference`);
      } else if (update) {
        electronLog.log(`[KCC] Update available: v${update.version}`);

        const choice = await splashPrompt('install', update.version, appVersion, update.notes);
        if (choice === 'closed') return; // app is quitting
        if (choice === 'secondary' || choice === 'secondary-skip') {
          electronLog.log('[KCC] User skipped update');
          if (choice === 'secondary-skip') {
            config.set('ui', { ...DEFAULT_CONFIG.ui, ...config.get('ui'), skippedUpdateVersion: update.version });
          }
        } else {
          // The running AppImage keeps its old inode, so the download can replace the file in place.
          let installerPath = appImage;
          if (!installerPath) {
            const tempDir = join(app.getPath('temp'), 'kcc-update');
            if (!existsSync(tempDir)) mkdirSync(tempDir, { recursive: true });
            installerPath = join(tempDir, `KCC-${update.version}-Setup.exe`);
          }

          try {
            splashStatus('Downloading update... 0%', 0);
            await downloadUpdate(update.downloadUrl, installerPath, (pct) => {
              // At 100% the bytes are down but downloadUpdate is still hashing the file,
              // so show "Verifying" + an indeterminate sweep instead of a stuck 100%.
              // splashStatus no-ops once the splash is gone.
              splashStatus(pct >= 100 ? 'Verifying download...' : `Downloading update... ${pct}%`, pct >= 100 ? -1 : pct);
            }, update.sha256);

            // Closing the splash mid-download is the cancel path (it also quits
            // the app via window-all-closed, since no other window exists yet).
            if (!splashAlive()) return;
            splashStatus('Installing update...', -1);
            installUpdate(installerPath);
            return; // installUpdate spawns the installer and quits the app
          } catch (err) {
            electronLog.error('[KCC] Update download/install failed:', err);
            const splashWin = getSplash();
            if (!splashWin) return; // splash gone — app is quitting
            splashStatus('Update failed');
            // The user accepted this update — surface the failure instead of silently
            // launching the old version, which would just repeat the prompt next launch.
            const detail = (err as Error).message || String(err);
            const { response } = await dialog.showMessageBox(splashWin, {
              type: 'error',
              title: 'Update failed',
              message: `The update to v${update.version} could not be installed.`,
              detail: `${detail}\n\nYou can download it manually from the releases page — the current version keeps working in the meantime.`,
              buttons: ['Open Releases Page', 'Continue'],
              defaultId: 1,
              cancelId: 1,
            });
            if (response === 0) await shell.openExternal(RELEASES_URL).catch(() => { });
          }
        }
      } else {
        electronLog.log('[KCC] No updates available');
      }
    } catch (err) {
      electronLog.error('[KCC] Update check failed:', err);
    }
  } else if (macCanSelfUpdate()) {
    // macOS replaces its own bundle through Squirrel.Mac (mac-updater.ts).
    if ((await runMacSelfUpdate(appVersion)) === 'quit') return;
  } else {
    // macOS (DMG) / Windows portable / Linux outside an AppImage: can't self-install — just
    // notify and link to the release page so the user can grab the right download.
    try {
      electronLog.log('[KCC] Checking for updates (notify-only)...');
      splashStatus('Checking for updates...', -1);
      const notice = await checkForUpdateNotice(appVersion);
      if (!splashAlive()) return; // user closed the splash — app is quitting
      const skippedVer = config.get('ui')?.skippedUpdateVersion || '';
      if (notice && notice.version === skippedVer) {
        electronLog.log(`[KCC] Update v${notice.version} available but skipped by user preference`);
      } else if (notice) {
        electronLog.log(`[KCC] Update available (notify-only): v${notice.version}`);
        const choice = await splashPrompt('notice', notice.version, appVersion, notice.notes);
        if (choice === 'closed') return; // app is quitting
        if (choice === 'secondary-skip') {
          config.set('ui', { ...DEFAULT_CONFIG.ui, ...config.get('ui'), skippedUpdateVersion: notice.version });
        }
        if (choice === 'primary') {
          // Open the release page and quit instead of launching the old version.
          electronLog.log('[KCC] User chose to download update; opening release page and quitting');
          await shell.openExternal(notice.releaseUrl).catch(() => { });
          app.quit();
          return;
        }
      } else {
        electronLog.log('[KCC] No updates available');
      }
    } catch (err) {
      electronLog.error('[KCC] Update notice check failed:', err);
    }
  }

  if (!splashAlive()) return; // user closed the splash — app is quitting
  splashStatus('Loading Krunker...', -1);
  await launchApp();
});

async function launchApp(): Promise<void> {
  electronLog.log('[KCC] Starting initialization');

  // Invariant: the splash window is still open here and stays open until the main
  // window's first page load finishes. At least one window must exist at every point
  // of startup — window-all-closed quits the app.

  // ── Session: persistent partition ──
  const ses = session.fromPartition('persist:krunker');

  // ── Resource swapper ──
  const swapDir = config.get('swapper').path || join(app.getPath('userData'), 'Krunker Civilian Client', 'swapper');
  const ensureSwapDirs = (): void => {
    for (const sub of ['css', 'textures', 'sound', 'models', GAME_THEMES_DIR, 'backgrounds', SOCIAL_THEMES_DIR, SKIES_DIR]) {
      const dir = join(swapDir, sub);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
  };
  ensureSwapDirs();

  registerSwapperFileProtocol(ses, swapDir);

  const swapper = new ResourceSwapper(swapDir);
  electronLog.log(`[KCC] Resource swapper: ${swapDir}`);

  // ── Userscript manager ──
  const usConfig = config.get('userscripts') || { enabled: true, path: '' };
  const usDir = usConfig.path || join(app.getPath('userData'), 'Krunker Civilian Client');
  const userscriptManager = usConfig.enabled ? new UserscriptManager(usDir) : null;
  electronLog.log(`[KCC] Userscripts: ${userscriptManager ? 'enabled' : 'disabled'} (${usDir})`);

  // ── Ad blocking + resource swapper (single onBeforeRequest — Electron only allows one) ──
  // The broad *://*.krunker.io/* pattern lets the swapper intercept any krunker asset.
  // swapper.getRedirect() returns null before its async scan completes, so swapped
  // resources simply pass through until the scan finishes — no re-registration needed.
  const gameConf = config.get('game');
  hideBunnies = gameConf?.hideBunnies ?? false;
  hideTurfBanners = gameConf?.hideTurfBanners ?? false;
  // *://* matches only http/https — wss needs an explicit pattern so the
  // webRequest handler fires on WebSocket upgrades for direct-ping detection.
  const requestFilterUrls = [
    ...BLOCKED_URL_PATTERNS,
    ...BUNNY_URL_PATTERNS,
    ...TURF_BANNER_URL_PATTERNS,
    '*://*.krunker.io/*',
    'wss://*.krunker.io/*',
  ];

  ses.webRequest.onBeforeRequest({ urls: requestFilterUrls }, (details, callback) => {
    // Direct ping: detect game-server WebSocket (lobby-* host) and start TCP timing.
    if (details.resourceType === 'webSocket' && details.url.includes('lobby-')) {
      try {
        const u = new URL(details.url);
        const port = u.port ? parseInt(u.port) : (u.protocol === 'wss:' ? 443 : 80);
        const wc = details.webContentsId != null ? webContents.fromId(details.webContentsId) : null;
        const w = wc ? BrowserWindow.fromWebContents(wc) : null;
        if (w) setPingTarget(u.hostname, port, w);
      } catch { /* invalid URL — ignore */ }
    }
    // Bunny NPC block — redirect to empty body (matches Glorp's SetUri(null))
    if (hideBunnies && BUNNY_URL_RE.test(details.url)) {
      return callback({ redirectURL: EMPTY_RESPONSE_URL });
    }
    // Turf Wars clan banner block — same empty-body redirect
    if (hideTurfBanners && TURF_BANNER_URL_RE.test(details.url)) {
      return callback({ redirectURL: EMPTY_RESPONSE_URL });
    }
    // Sky dome texture — redirect the sentinel asset to the user's local image.
    // Config is read here rather than cached: this fires once per map load.
    if (SKY_TEXTURE_RE.test(details.url)) {
      const skyFile = resolveSkyImage(config.get('ui')?.skyImage || '', swapDir);
      if (skyFile) return callback({ redirectURL: filePathToSwapURL(skyFile) });
    }
    // Check swapper next — redirect matching assets to local files
    const redirect = swapper.getRedirect(details.url);
    if (redirect) return callback({ redirectURL: redirect });
    // Determine if this URL is a krunker.io request (matched by the broad swapper pattern)
    // vs an ad-block pattern. krunker.io requests that weren't swapped pass through normally.
    try {
      if (isKrunkerHost(new URL(details.url).hostname)) return callback({});
    } catch { /* invalid URL — fall through to cancel */ }
    // Matched an ad-block pattern — cancel it
    callback({ cancel: true });
  });

  swapper.waitForReady().then(() => {
    electronLog.log(`[KCC] Swapper ready: ${swapper.patterns.length} pattern(s)`);
  });

  // ── Restore saved window bounds ──
  const savedWindow = config.get('window');

  const win = new BrowserWindow({
    width: savedWindow.width,
    height: savedWindow.height,
    x: savedWindow.x,
    y: savedWindow.y,
    frame: true,
    show: false,
    backgroundColor: '#000000',
    icon: devWindowIcon(),
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'index.js'),
      session: ses,
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  // Created hidden: the splash covers the initial page load. Saved maximize/
  // fullscreen state is applied at reveal time — maximize() on a hidden window
  // would show it immediately.
  let revealed = false;
  let revealFallback: ReturnType<typeof setTimeout> | null = null;
  const revealMainWindow = (): void => {
    if (revealed) return;
    revealed = true;
    if (revealFallback) clearTimeout(revealFallback);
    if (!win.isDestroyed()) {
      if (savedWindow.fullscreen) win.setFullScreen(true);
      else if (savedWindow.maximized) win.maximize();
      win.show();
    }
    closeSplash();
  };
  // A fast page load would reduce the splash to a flash — hold the reveal until
  // the splash has been on screen for a minimum time.
  const MIN_SPLASH_DISPLAY_MS = 3000;
  const revealAfterMinimum = (): void => {
    const wait = Math.max(0, MIN_SPLASH_DISPLAY_MS - splashElapsed());
    if (wait > 0) setTimeout(revealMainWindow, wait);
    else revealMainWindow();
  };
  // Reveal when the first load finishes (krunker's own loading screen takes over),
  // when it fails (offline — show the error rather than hanging on the splash),
  // or after a hard cap so a stalled load can't keep the window hidden forever.
  win.webContents.once('did-finish-load', revealAfterMinimum);
  win.webContents.on('did-fail-load', (_event, errorCode, _desc, _url, isMainFrame) => {
    // -3 = ERR_ABORTED (superseded navigation) — not a real failure
    if (isMainFrame && errorCode !== -3) revealAfterMinimum();
  });
  revealFallback = setTimeout(revealMainWindow, 15000);
  // If the user closes the splash early, show the window immediately, whatever
  // state it's in — no minimum hold on an explicit dismiss.
  onSplashUserClosed(revealMainWindow);

  // ── No application menu (prevents Escape/Alt interception) ──
  Menu.setApplicationMenu(null);

  // ── Discord Rich Presence ──
  let discordRpc: DiscordRPC | null = null;
  {
    const discordConf = config.get('discord') || { enabled: false };
    if (discordConf.enabled) {
      discordRpc = new DiscordRPC();
      discordRpc.connect();
      electronLog.log('[KCC] Discord Rich Presence enabled');
    }
  }

  // ── Process Priority (Windows only) ──
  if (process.platform === 'win32') {
    const { PRIORITY_HIGH, PRIORITY_ABOVE_NORMAL, PRIORITY_BELOW_NORMAL, PRIORITY_LOW } = os.constants.priority;
    const PRIORITY_MAP: Record<string, number> = {
      'High': PRIORITY_HIGH,
      'Above Normal': PRIORITY_ABOVE_NORMAL,
      'Below Normal': PRIORITY_BELOW_NORMAL,
      'Low': PRIORITY_LOW,
    };
    const prioritySetting = config.get('performance')?.processPriority || 'Normal';
    const priorityVal = PRIORITY_MAP[prioritySetting];
    if (priorityVal !== undefined) {
      try { os.setPriority(process.pid, priorityVal); } catch { /* ignore */ }
      // Apply to child processes periodically
      setInterval(() => {
        for (const m of app.getAppMetrics()) {
          if (m.pid !== process.pid) {
            try { os.setPriority(m.pid, priorityVal); } catch { /* ignore */ }
          }
        }
      }, 1000);
      electronLog.log(`[KCC] Process priority set to ${prioritySetting}`);
    }
  }

  // ── Keybind capture lock (suppresses shortcuts while a modal dialog is open) ──
  // Refcounted so nested modals (e.g. the delete confirm opened over the alt
  // manager) don't unlock shortcuts when the inner one closes while the outer
  // is still open. Every opener sends true on open and false on close.
  let keybindCaptureCount = 0;
  let keybindCapturing = false;
  ipcMain.on('keybind-capture', (_e, capturing: boolean) => {
    keybindCaptureCount = Math.max(0, keybindCaptureCount + (capturing ? 1 : -1));
    keybindCapturing = keybindCaptureCount > 0;
  });

  // ── Configurable keybinds via before-input-event ──
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (keybindCapturing) return;

    const binds = getKeybinds();

    if (matchesKeybind(input, binds.reload)) {
      win.reload();
      event.preventDefault();
    } else if (matchesKeybind(input, binds.newMatch)) {
      const mm = config.get('matchmaker');
      if (mm.enabled) {
        win.webContents.send('matchmaker-find', {
          ...mm,
          cancelKey: binds.matchmakerCancel,
        });
      } else {
        win.loadURL('https://krunker.io');
      }
      event.preventDefault();
    } else if (matchesKeybind(input, binds.joinFromClipboard)) {
      void joinFromClipboard(win);
      event.preventDefault();
    } else if (matchesKeybind(input, binds.copyGameLink)) {
      clipboard.writeText(win.webContents.getURL());
      event.preventDefault();
    } else if (matchesKeybind(input, binds.devTools)) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    } else if (matchesKeybind(input, binds.matchmaker)) {
      const mm = config.get('matchmaker');
      if (mm.enabled) {
        win.webContents.send('matchmaker-find', {
          ...mm,
          cancelKey: binds.matchmakerCancel,
        });
      } else {
        win.loadURL('https://krunker.io');
      }
      event.preventDefault();
    } else if (matchesKeybind(input, binds.fullscreenToggle)) {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (matchesKeybind(input, binds.screenshot)) {
      void takeScreenshot(win);
      event.preventDefault();
    } else if (input.key.toLowerCase() === 't' && input.control && !input.shift && !input.alt) {
      tabManager.openTab('https://krunker.io/social.html');
      event.preventDefault();
    } else if (input.key.toLowerCase() === 't' && input.control && input.shift && !input.alt) {
      tabManager.reopenTab();
      event.preventDefault();
    }
  });

  // ── Window state persistence (debounced) ──
  win.on('resize', () => saveWindowState(win));
  win.on('move', () => saveWindowState(win));
  win.on('maximize', () => saveWindowState(win));
  win.on('unmaximize', () => saveWindowState(win));
  win.on('enter-full-screen', () => saveWindowState(win));
  win.on('leave-full-screen', () => saveWindowState(win));

  // ── Cached game config (invalidated on set-config writes to 'game') ──
  let cachedGameConf: typeof DEFAULT_CONFIG.game | null = null;
  function getGameConf(): typeof DEFAULT_CONFIG.game {
    if (!cachedGameConf) cachedGameConf = { ...DEFAULT_CONFIG.game, ...config.get('game') };
    return cachedGameConf;
  }

  // ── Tab Manager ──
  const preloadPath = join(__dirname, '..', 'preload', 'index.js');
  let tabMode: 'same' | 'new' = getGameConf().socialTabBehaviour === 'Same Window' ? 'same' : 'new';
  let sessionTabs: string[] = [];
  // Tracked separately from config because set-config defers the actual write
  let socialTheme = config.get('ui')?.socialCssTheme || 'disabled';
  let gameTheme = config.get('ui')?.cssTheme || 'disabled';
  // A <style> tag rather than insertCSS so @import rules work; updated in place so a theme swaps without a refresh
  const applyGameTheme = (): void => {
    if (win.isDestroyed()) return;
    const css = getThemeCSS(gameTheme, swapDir);
    electronLog.log(`[KCC] CSS theme: id=${gameTheme}, css=${css ? css.length + ' chars' : 'none'}`);
    win.webContents.executeJavaScript(`(() => {
      const css = ${JSON.stringify(css)};
      let s = document.getElementById('kcc-user-theme');
      if (!css) { if (s) s.remove(); return; }
      if (!s) {
        s = document.createElement('style');
        s.id = 'kcc-user-theme';
        (document.head || document.documentElement).appendChild(s);
      }
      s.textContent = css;
    })()`).catch((err) => electronLog.warn('[KCC] Theme inject failed:', err));
  };
  const socialThemeCSS = () => getThemeCSS(socialTheme, swapDir, SOCIAL_THEMES_DIR);
  let tabManager = new TabManager(
    win, ses, preloadPath, tabMode,
    () => config.get('tabWindow'),
    (state) => config.set('tabWindow', state),
    () => sessionTabs,
    (urls) => { sessionTabs = urls; },
    () => config.get('game.rememberTabs') ?? false,
    socialThemeCSS,
  );

  // Intercept in-page navigation (e.g. window.location = '/social.html')
  win.webContents.on('will-navigate', (event, url) => {
    if (isGameURL(url)) return;
    event.preventDefault();
    if (isKrunkerPage(url)) tabManager.openTab(url);
    else safeOpenExternal(url);
  });
  blockOffsiteRedirects(win.webContents);

  // Intercept target="_blank" / window.open links
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isGameURL(url)) win.loadURL(url);
    else if (isKrunkerPage(url)) setImmediate(() => tabManager.openTab(url));
    else setImmediate(() => safeOpenExternal(url));
    return { action: 'deny' };
  });

  // Right-click context menu on main window with "Open in New Tab"
  win.webContents.on('context-menu', (_e, params) => {
    if (!params.linkURL) return;
    const items: Electron.MenuItemConstructorOptions[] = [];
    if (isKrunkerPage(params.linkURL) && !isGameURL(params.linkURL)) {
      items.push({ label: 'Open in New Tab', click: () => tabManager.openTab(params.linkURL) });
    }
    items.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) });
    if (!isKrunkerPage(params.linkURL)) {
      items.push({ label: 'Open in Browser', click: () => safeOpenExternal(params.linkURL) });
    }
    if (items.length) Menu.buildFromTemplate(items).popup();
  });

  let misplacedWarned = false;
  // Fallback for when the swap folder watcher couldn't start or has stopped
  win.webContents.on('did-start-navigation', (details) => {
    if (swapper.watching || !details.isMainFrame || details.isSameDocument) return;
    swapper.rescan().catch((err) => electronLog.warn('[KCC] Swapper rescan failed:', err));
  });

  // ── Inject scripts after page loads ──
  win.webContents.on('did-finish-load', () => {
    electronLog.log(`[KCC] Page loaded: ${win.webContents.getURL()}`);

    const cssInjections = [
      win.webContents.insertCSS(HIDE_ADS_CSS),
      win.webContents.insertCSS(ALL_CLIENT_CSS),
    ];

    applyGameTheme();

    Promise.all(cssInjections).catch((err) => electronLog.warn('[KCC] CSS injection failed:', err));

    win.webContents.executeJavaScript(ESCAPE_POINTERLOCK_FIX_JS).catch((err) => electronLog.warn('[KCC] Pointerlock fix inject failed:', err));
    win.webContents.executeJavaScript(CONSENT_DISMISS_JS).catch((err) => electronLog.warn('[KCC] Consent dismiss inject failed:', err));
    // Notify preload to start hooking settings (matches Crankshaft's timing)
    win.webContents.send('main_did-finish-load');
    // Links wait here until a page is loaded to receive them
    mainWindowForProtocol = win;
    if (pendingProtocolUrl) {
      win.webContents.send('kcc-protocol', pendingProtocolUrl);
      pendingProtocolUrl = null;
    }
    // The renderer memory cache serves F5 the stylesheet it already had, so the request never reaches the swapper
    const swappedCss = swapper.cssPaths();
    if (swappedCss.length) win.webContents.send('swap-css-reload', swappedCss);
    if (!misplacedWarned && isGameURL(win.webContents.getURL()) && swapper.misplaced().length) {
      misplacedWarned = true;
      win.webContents.send('kcc-toast', 'Some swapper files are in the wrong folder and won\'t load. See Settings → Client → Swapper', 8000);
    }
  });
  swapper.onFilesChange = (paths) => {
    if (win.isDestroyed()) return;
    const lower = paths.map((p) => p.toLowerCase());
    const css = paths.filter((_p, i) => lower[i].endsWith('.css'));
    if (css.length) win.webContents.send('swap-css-reload', css);
    if (lower.some((p) => p.startsWith(`/${GAME_THEMES_DIR}/`))) applyGameTheme();
    if (lower.some((p) => p.startsWith(`/${SOCIAL_THEMES_DIR}/`))) tabManager.refreshSocialTheme();
  };

  // Window focus gates social-hub music — see social-music.ts. Guarded because
  // blur can arrive while the window is being torn down.
  const sendFocus = (focused: boolean): void => {
    if (!win.isDestroyed()) win.webContents.send('kcc-window-focus', focused);
  };
  win.on('focus', () => sendFocus(true));
  win.on('blur', () => sendFocus(false));

  // ── IPC handlers ──
  // 'accounts' is intentionally excluded — it holds encrypted credential blobs.
  // The renderer must go through the dedicated alt-* handlers (alt-list returns
  // labels only), never the generic config getter, so page JS can't read it.
  const ALLOWED_CONFIG_KEYS = new Set<string>([
    'window', 'performance', 'game', 'matchmaker',
    'keybinds', 'userscripts', 'ui', 'discord', 'translator',
    'advanced', 'tabWindow', 'keystrokes', 'nukeCounter', 'hudPositions',
  ]);

  // Settings categories included in export/import. Deliberately excludes:
  //   accounts          — encrypted alt-account credentials (never exported)
  //   window/tabWindow  — machine-specific window geometry
  //   savedTabs         — transient last-open tabs
  //   clientStats       — optional in exports, and merged on import rather than overwritten
  const EXPORT_CONFIG_KEYS = [
    'performance', 'game', 'keystrokes', 'nukeCounter', 'hudPositions', 'matchmaker',
    'keybinds', 'userscripts', 'ui', 'discord', 'translator', 'advanced',
  ] as const;

  // Folder paths are hand-edited only: page scripts and imported files must not repoint where code loads from
  function keepFolderPath(key: string, value: unknown): unknown {
    if (key !== 'userscripts' && key !== 'swapper') return value;
    return { ...(value as object), path: config.get(key).path };
  }

  ipcMain.handle('get-version', () => appVersion);
  ipcMain.handle('get-platform', () => platformInfo);
  ipcMain.handle('get-config', (_e, key: string) => {
    if (!ALLOWED_CONFIG_KEYS.has(key)) return undefined;
    return config.get(key as keyof typeof config.store);
  });
  ipcMain.handle('get-all-config', (_e, keys: string[]) => {
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      if (ALLOWED_CONFIG_KEYS.has(key)) result[key] = config.get(key as keyof typeof config.store);
    }
    return result;
  });
  // Synchronous variant used by the settings render so the panel can rebuild in a
  // single tick (no async gap → no flash when Krunker clears #settHolder on tab switch).
  ipcMain.on('get-settings-data-sync', (e, keys: string[]) => {
    const cfg: Record<string, unknown> = {};
    for (const key of keys) {
      if (ALLOWED_CONFIG_KEYS.has(key)) cfg[key] = config.get(key as keyof typeof config.store);
    }
    e.returnValue = { config: cfg, platform: platformInfo, version: appVersion };
  });
  let configWriteTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingConfigWrites = new Map<string, unknown>();

  function flushPendingConfigWrites(): void {
    if (configWriteTimer) {
      clearTimeout(configWriteTimer);
      configWriteTimer = null;
    }
    for (const [k, v] of pendingConfigWrites) {
      config.set(k as any, v);
    }
    pendingConfigWrites.clear();
  }

  app.on('before-quit', flushPendingConfigWrites);

  // setFrameCap only exists on the frameCap-patched Electron builds
  const capWin = win as BrowserWindow & { setFrameCap?: (fps: number) => void };
  const canSetCapLive = capLiveAvailable && typeof capWin.setFrameCap === 'function';
  let gameCap = launchFrameCap;
  let menuCap = clampFrameCap(perfConfig.menuFrameCap);
  let menuShowing = false;
  let pageLeaving = false;
  // The menu cap only ever lowers the frame rate, so a lower game cap wins
  const applyFrameCap = (): void => {
    if (!canSetCapLive || win.isDestroyed()) return;
    const useMenuCap = menuShowing && menuCap > 0 && (gameCap <= 0 || menuCap < gameCap);
    capWin.setFrameCap?.(pageLeaving ? 0 : useMenuCap ? menuCap : gameCap);
  };
  ipcMain.on('menu-showing', (_e, showing: unknown) => {
    menuShowing = showing === true;
    applyFrameCap();
  });
  // On Windows a cap left on while a page unloads shows its canvases white until the next page paints
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    pageLeaving = true;
    applyFrameCap();
  });
  // Not at did-start-navigation: a blocked navigation keeps its page, which won't report again
  win.webContents.on('did-navigate', () => {
    menuShowing = false;
  });
  win.webContents.on('did-stop-loading', () => {
    if (!pageLeaving) return;
    pageLeaving = false;
    applyFrameCap();
  });

  ipcMain.handle('set-config', (_e, key: string, value: unknown) => {
    if (!ALLOWED_CONFIG_KEYS.has(key)) return;
    value = keepFolderPath(key, value);
    // Flush immediately for keys that have side effects
    if (key === 'keybinds') {
      config.set(key as any, value);
      cachedKeybinds = null;
      return;
    }
    let frameCapNeedsRestart = false;
    if (key === 'performance') {
      const capped = clampFrameCap((value as any)?.frameCap);
      if (canSetCapLive) {
        gameCap = capped;
        menuCap = clampFrameCap((value as any)?.menuFrameCap);
        applyFrameCap();
      } else if (capped !== launchFrameCap && (value as any)?.fpsUnlocked) {
        frameCapNeedsRestart = true;
      }
    }
    // Invalidate caches immediately (not on flush) to prevent stale reads
    if (key === 'game') {
      cachedGameConf = null;
      const newGame = value as any;
      hideBunnies = newGame?.hideBunnies ?? false;
      hideTurfBanners = newGame?.hideTurfBanners ?? false;
      // Switch tab mode if socialTabBehaviour changed
      if (newGame?.socialTabBehaviour) {
        const newMode: 'same' | 'new' = newGame.socialTabBehaviour === 'Same Window' ? 'same' : 'new';
        if (newMode !== tabMode) {
          tabManager.destroyAll();
          tabMode = newMode;
          tabManager = new TabManager(
            win, ses, preloadPath, tabMode,
            () => config.get('tabWindow'),
            (state) => config.set('tabWindow', state),
            () => sessionTabs,
            (urls) => { sessionTabs = urls; },
            () => config.get('game.rememberTabs') ?? false,
            socialThemeCSS,
          );
        }
      }
    }
    if (key === 'ui') {
      // Social CSS theme swaps live on open tabs
      const next = (value as any)?.socialCssTheme || 'disabled';
      if (next !== socialTheme) {
        socialTheme = next;
        tabManager.refreshSocialTheme();
      }
      const nextGame = (value as any)?.cssTheme || 'disabled';
      if (nextGame !== gameTheme) {
        gameTheme = nextGame;
        applyGameTheme();
      }
    }
    pendingConfigWrites.set(key, value);
    if (!configWriteTimer) {
      configWriteTimer = setTimeout(flushPendingConfigWrites, 300);
    }
    return frameCapNeedsRestart;
  });
  ipcMain.handle('window-minimize', () => win.minimize());
  ipcMain.handle('window-maximize', () => {
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
  });
  ipcMain.handle('window-close', () => win.close());
  ipcMain.handle('window-is-maximized', () => win.isMaximized());
  ipcMain.handle('toggle-devtools', () => win.webContents.toggleDevTools());
  ipcMain.handle('open-external', (_e, url: string) => safeOpenExternal(url));
  ipcMain.handle('inject-game-click', () => {
    const [width, height] = win.getContentSize();
    const x = Math.round(width / 2);
    const y = Math.round(height / 2);
    win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  });
  ipcMain.handle('get-swap-dir', () => swapDir);
  ipcMain.handle('open-swap-folder', () => shell.openPath(swapDir));
  ipcMain.handle('swap-misplaced', () => swapper.misplaced());
  ipcMain.handle('swap-fix-misplaced', () => swapper.fixMisplaced());
  ipcMain.handle('open-themes-folder', () => shell.openPath(join(swapDir, GAME_THEMES_DIR)));
  ipcMain.handle('open-social-themes-folder', () => shell.openPath(join(swapDir, SOCIAL_THEMES_DIR)));
  ipcMain.handle('open-backgrounds-folder', () => shell.openPath(join(swapDir, 'backgrounds')));
  ipcMain.handle('open-skies-folder', () => shell.openPath(join(swapDir, SKIES_DIR)));
  ipcMain.handle('open-screenshots-folder', () => openScreenshotsFolder());

  ipcMain.handle('game-server-ping', async () => {
    if (!_pingTarget) return -1;
    const key = `${_pingTarget.host}:${_pingTarget.port}`;
    if (key === gamePingCache.key && Date.now() - gamePingCache.at < 1000) return gamePingCache.ms;
    const ms = await tcpPing(_pingTarget.host, _pingTarget.port);
    gamePingCache = { key, ms, at: Date.now() };
    return ms;
  });

  // ── Ping regions IPC handler (ICMP, refreshed once older than 60s) ──
  ipcMain.handle('ping-regions', async () => {
    if (Date.now() - pingCacheTime >= 60000) {
      const refresh = refreshRegionPings();
      // Only a search with no round behind it waits, and not on a region that never answers
      if (pingCacheTime === 0) await Promise.race([refresh, new Promise((r) => setTimeout(r, 1500))]);
    }
    return pingCache;
  });
  // Warm the cache so the first search isn't the one that waits
  if (config.get('matchmaker')?.enabled) void refreshRegionPings();

  // ── Ranked queue IPC handler ──
  ipcMain.on('open-ranked-queue', async (_e, token: string, region: string, allRegions: boolean) => {
    const mm = config.get('matchmaker');
    const [audioUrl, maps] = await Promise.all([resolveRankedAudioUrl(mm?.rankedMatchSound || ''), loadOfficialMaps()]);
    const showHeader = config.get('ui')?.watermark ?? true;
    openRankedQueue(token, region, allRegions, audioUrl, mm?.rankedMatchVolume ?? 100, showHeader, maps, () => {
      // The queue window can outlive the game window
      if (win.isDestroyed() || !(config.get('matchmaker')?.rankedMatchFlash ?? true)) return;
      const focused = win.isFocused();
      electronLog.log(`[KCC] Ranked match found, client ${focused ? 'focused' : 'not focused'}`);
      if (focused) return;
      win.flashFrame(true);
      win.once('focus', () => win.flashFrame(false));
    });
  });

  ipcMain.handle('get-official-maps', () => loadOfficialMaps());

  ipcMain.handle('pick-audio-file', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select Audio File',
      properties: ['openFile'],
      filters: [
        { name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return '';
    return result.filePaths[0];
  });

  // Copies the pick in rather than storing its path: kcc-swap only serves files under the swap dir.
  ipcMain.handle('pick-sky-image', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Select Sky Image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: SKY_IMAGE_EXTS }],
    });
    if (result.canceled || result.filePaths.length === 0) return '';
    const src = result.filePaths[0];
    const ext = extname(src);
    // The dialog filter is advisory — the file name box opens anything typed into it
    if (!SKY_IMAGE_EXTS.includes(ext.slice(1).toLowerCase())) throw new Error(`Not a sky image: ${src}`);
    const destDir = join(swapDir, SKIES_DIR);
    if (dirname(resolvePath(src)) === resolvePath(destDir)) return `swap:${basename(src)}`;
    mkdirSync(destDir, { recursive: true });
    const stem = basename(src, ext);
    let name = `${stem}${ext}`;
    for (let n = 1; existsSync(join(destDir, name)); n++) name = `${stem} (${n})${ext}`;
    await fsp.copyFile(src, join(destDir, name));
    return `swap:${name}`;
  });

  ipcMain.handle('resolve-ranked-sound', (_e, setting: string) => resolveRankedAudioUrl(setting));

  ipcMain.handle('resolve-audio-file', (_e, setting: string) => resolveAudioUrl(setting));

  ipcMain.handle('resolve-social-music', (_e, setting: string) => resolveSocialMusic(setting));

  // ── Discord Rich Presence IPC handler ──
  ipcMain.on('discord-update', (_e, activity: any) => {
    discordRpc?.setActivity(activity);
  });

  // ── Verbose log IPC handler (preload forwards logs here) ──
  ipcMain.on('verbose-log', (_e, level: string, ...args: unknown[]) => {
    if (level === 'error') electronLog.error(...args);
    else if (level === 'warn') electronLog.warn(...args);
    else electronLog.log(...args);
  });

  // ── CSS theme & loading background IPC handlers ──
  ipcMain.handle('list-themes', () => listThemes(swapDir));
  ipcMain.handle('list-social-themes', () => listThemes(swapDir, SOCIAL_THEMES_DIR));
  ipcMain.handle('get-theme-css', (_e, themeId: string) => getThemeCSS(themeId, swapDir));
  ipcMain.handle('list-loading-themes', () => listLoadingThemes(swapDir));
  ipcMain.handle('list-sky-images', () => listSkyImages(swapDir));
  // Sync: the preload reads this once at top level, before wrapping fetch. The image
  // resolves here so a selected-but-missing file falls back to the gradient.
  ipcMain.on('get-sky-config', (e) => {
    const uiConf = config.get('ui');
    e.returnValue = {
      enabled: uiConf?.skyOverride ?? DEFAULT_CONFIG.ui.skyOverride,
      zenith: uiConf?.skyZenith || DEFAULT_CONFIG.ui.skyZenith,
      horizon: uiConf?.skyHorizon || DEFAULT_CONFIG.ui.skyHorizon,
      useImage: resolveSkyImage(uiConf?.skyImage || '', swapDir) !== null,
    };
  });
  // Sync IPC: always set returnValue or the page hangs. Reads an unsaved write too, since F5 can beat the 300 ms save.
  ipcMain.on('get-loading-screen-css', (e) => {
    try {
      const uiConf = (pendingConfigWrites.get('ui') ?? config.get('ui')) as typeof DEFAULT_CONFIG.ui | undefined;
      e.returnValue = getLoadingScreenCSS(uiConf?.loadingTheme || DEFAULT_CONFIG.ui.loadingTheme, uiConf?.backgroundUrl || '', swapDir);
    } catch (err) {
      electronLog.warn('[KCC] Loading background failed:', err);
      e.returnValue = '';
    }
  });

  // ── Changelog IPC handler (fetch release notes from GitHub) ──
  ipcMain.handle('changelog-fetch', async (_e, version: string) => {
    const tag = version.startsWith('v') ? version : `v${version}`;
    try {
      const data = await new Promise<string>((resolve, reject) => {
        httpsGet(`https://api.github.com/repos/bigjakk/Krunker-Civilian-Client/releases/tags/${tag}`, { headers: { 'User-Agent': 'KCC' } }, (res) => {
          let body = '';
          res.on('data', (chunk: string) => { body += chunk; });
          res.on('end', () => resolve(body));
          res.on('error', reject);
        }).on('error', reject);
      });
      const release = JSON.parse(data);
      return release.body || '';
    } catch (err) {
      electronLog.warn('[KCC] Changelog fetch failed for ' + tag + ':', err);
      return '';
    }
  });

  ipcMain.handle('github-issue-count', () => getIssueCount());

  // ── Userscript IPC handlers ──
  ipcMain.handle('userscripts-get-dir', () => userscriptManager ? userscriptManager.dir : '');
  ipcMain.handle('userscripts-open-folder', () => {
    if (userscriptManager) shell.openPath(userscriptManager.dir);
  });
  ipcMain.handle('userscripts-scan', async () => {
    if (!userscriptManager) return { scripts: [], tracker: {} };
    const scripts = await userscriptManager.scanScripts();
    const tracker = await userscriptManager.loadTracker(scripts);
    return { scripts, tracker };
  });
  ipcMain.handle('userscripts-set-tracker', (_e, tracker: Record<string, boolean>) => {
    if (userscriptManager) userscriptManager.saveTracker(tracker);
  });
  ipcMain.handle('userscripts-load-prefs', (_e, filename: string) => {
    if (!userscriptManager) return {};
    return userscriptManager.loadScriptPrefs(filename);
  });
  ipcMain.handle('userscripts-save-prefs', (_e, filename: string, prefs: Record<string, unknown>) => {
    if (userscriptManager) userscriptManager.saveScriptPrefs(filename, prefs);
  });

  // ── Action button IPC handlers ──
  ipcMain.handle('open-electron-log', () => {
    shell.openPath(getLogPath());
  });
  ipcMain.handle('open-client-folder', () => shell.openPath(app.getPath('userData')));
  ipcMain.handle('reset-swapper', async () => {
    try {
      const entries = await fsp.readdir(swapDir, { withFileTypes: true });
      for (const entry of entries) {
        await fsp.rm(join(swapDir, entry.name), { recursive: true, force: true });
      }
      ensureSwapDirs();
      electronLog.log('[KCC] Swapper reset (' + entries.length + ' entries cleared)');
      return true;
    } catch (err) {
      electronLog.error('[KCC] Reset swapper failed:', err);
      return false;
    }
  });
  ipcMain.handle('restart-client', () => {
    flushPendingConfigWrites();
    restartClient();
  });
  ipcMain.handle('reset-options', () => {
    config.clear();
    restartClient();
  });
  ipcMain.handle('delete-all-data', async () => {
    stopClientStats();
    // Stop the page so Krunker can't re-persist anything mid-wipe.
    try { win.webContents.stop(); } catch { /* already gone */ }
    // Clear browsing data: the persistent Krunker partition holds the login token
    // and kro_setngss_* settings (localStorage), cookies, and cache. config.clear()
    // alone never touched these, which is why logins/settings used to survive.
    try {
      await ses.clearStorageData();
      await ses.clearCache();
      await session.defaultSession.clearStorageData();
      await session.defaultSession.clearCache();
    } catch (err) {
      electronLog.warn('[KCC] Clearing browsing data failed (non-fatal):', err);
    }
    config.clear();
    try {
      await fsp.rm(join(app.getPath('userData'), 'logs'), { recursive: true, force: true });
    } catch (err) {
      electronLog.warn('[KCC] Log deletion failed (non-fatal):', err);
    }
    // Userscripts and swapper files live under userData/Krunker Civilian Client/
    // and are intentionally left untouched.
    restartClient();
  });

  // ── Settings export/import ──
  // Bundles client settings (allowlisted categories, never alt accounts) plus a
  // snapshot of Krunker's own settings (the s_* localStorage keys, passed in from
  // the renderer) into one JSON file. Import re-filters through the same allowlist.
  ipcMain.handle('export-settings', async (_e, krunkerSettings: Record<string, string> | undefined, includeStats: unknown) => {
    flushPendingConfigWrites();

    const clientSettings: Record<string, unknown> = {};
    for (const key of EXPORT_CONFIG_KEYS) {
      clientSettings[key] = config.get(key as keyof typeof config.store);
    }
    if (includeStats === true) {
      flushClientStats();
      clientSettings.clientStats = config.get('clientStats');
    }
    // Shallow-copy the two categories we trim so we never mutate the live store.
    // Drop transient runtime fields that shouldn't travel between installs.
    clientSettings.game = { ...(clientSettings.game as Record<string, unknown>) };
    delete (clientSettings.game as Record<string, unknown>).lastServer;
    clientSettings.ui = { ...(clientSettings.ui as Record<string, unknown>) };
    delete (clientSettings.ui as Record<string, unknown>).lastSeenVersion;
    delete (clientSettings.ui as Record<string, unknown>).skippedUpdateVersion;

    const payload = {
      app: 'Krunker-Civilian-Client',
      type: 'settings-export',
      formatVersion: 1,
      appVersion,
      exportedAt: new Date().toISOString(),
      client: clientSettings,
      krunker: krunkerSettings && typeof krunkerSettings === 'object' ? krunkerSettings : {},
    };

    const result = await dialog.showSaveDialog(win, {
      title: 'Export Settings',
      defaultPath: join(app.getPath('documents'), 'krunker-civilian-settings.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };

    try {
      await fsp.writeFile(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');
      electronLog.log('[KCC] Settings exported to ' + result.filePath);
      return { success: true, path: result.filePath };
    } catch (err) {
      electronLog.error('[KCC] Settings export failed:', err);
      return { success: false, error: String(err) };
    }
  });

  ipcMain.handle('import-settings', async (_e, skipGroups: string[] = []) => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Import Settings',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };

    let parsed: any;
    try {
      const raw = await fsp.readFile(result.filePaths[0], 'utf-8');
      parsed = JSON.parse(raw);
    } catch (err) {
      electronLog.error('[KCC] Settings import: read/parse failed:', err);
      return { success: false, error: 'Could not read or parse the file.' };
    }

    if (!parsed || parsed.type !== 'settings-export' || typeof parsed.client !== 'object') {
      return { success: false, error: 'Not a valid Krunker Civilian Client settings file.' };
    }

    // Stale debounced set-config writes could otherwise fire after we apply and
    // clobber the import — flush them first so our config.set calls win.
    flushPendingConfigWrites();

    // Apply only allowlisted categories, merged over defaults so old/partial
    // exports keep their missing fields. 'accounts' can never be set here — it's
    // not in EXPORT_CONFIG_KEYS — so alt credentials are unaffected by import.
    // The renderer restarts the client after this, which is what makes every
    // imported setting (and derived state like tab mode / hideBunnies) take hold.
    const skipKeybinds = Array.isArray(skipGroups) && skipGroups.includes('keybinds');
    let applied = 0;
    for (const key of EXPORT_CONFIG_KEYS) {
      if (skipKeybinds && key === 'keybinds') continue;
      const incoming = parsed.client[key];
      if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
        config.set(key as any, keepFolderPath(key, { ...(DEFAULT_CONFIG as Record<string, any>)[key], ...incoming }));
        applied++;
      }
    }

    const stats = prepareClientStatsImport(parsed.client.clientStats);

    const krunker = parsed.krunker && typeof parsed.krunker === 'object' ? parsed.krunker : {};
    if (applied === 0 && !stats && Object.keys(krunker).length === 0) {
      return { success: false, error: 'No recognized settings found in the file.' };
    }
    electronLog.log('[KCC] Settings imported (' + applied + ' client categories, ' + Object.keys(krunker).length + ' Krunker keys) from ' + result.filePaths[0]);

    return { success: true, krunker, stats };
  });

  // ── Alt manager IPC handlers (credentials encrypted via safeStorage) ──
  async function encryptString(plaintext: string): Promise<string> {
    try {
      return (await safeStorage.encryptStringAsync(plaintext)).toString('base64');
    } catch (err) {
      electronLog.warn('[KCC] safeStorage encryption failed — saving account credentials with base64 fallback:', err);
      return Buffer.from(plaintext).toString('base64');
    }
  }

  async function decryptString(encrypted: string): Promise<string> {
    const buf = Buffer.from(encrypted, 'base64');
    // Base64-fallback values have no v1x key tag, and decryptStringAsync rejects them.
    if (!/^v1\d/.test(buf.toString('latin1', 0, 3))) return buf.toString();
    return (await safeStorage.decryptStringAsync(buf)).result;
  }

  ipcMain.handle('alt-list', () => {
    const accounts = config.get('accounts') || [];
    // Labels + the public avatar URL only — never the encrypted credentials.
    return accounts.map((a: SavedAccount) => ({ label: a.label, avatarUrl: a.avatarUrl || null }));
  });

  // Link the currently logged-in Krunker account (username + the avatar URL Krunker
  // rendered, both read by the renderer) to a saved account by matching the decrypted
  // username here in main. Lets us show each account's avatar without exposing
  // usernames to the renderer or hitting Krunker's (captcha-walled) profile API.
  ipcMain.handle('alt-link-current', async (_e, username: string, avatarUrl: string) => {
    if (!username || !avatarUrl) return false;
    // Only accept https Krunker asset URLs — never arbitrary or data: URLs.
    try {
      const u = new URL(avatarUrl);
      if (u.protocol !== 'https:' || !isKrunkerHost(u.hostname)) return false;
    } catch { return false; }
    const target = username.toLowerCase();
    const matches = new Set<string>();
    for (const acc of config.get('accounts') || []) {
      try {
        if ((await decryptString(acc.username)).toLowerCase() === target) matches.add(acc.username);
      } catch { /* skip accounts that fail to decrypt */ }
    }
    // Re-read after the awaits so an account saved meanwhile isn't overwritten.
    const accounts = config.get('accounts') || [];
    let changed = false;
    for (const acc of accounts) {
      if (matches.has(acc.username) && acc.avatarUrl !== avatarUrl) {
        acc.avatarUrl = avatarUrl;
        changed = true;
      }
    }
    if (changed) config.set('accounts', accounts);
    return changed;
  });

  ipcMain.handle('alt-save', async (_e, data: { label: string; username: string; password: string }) => {
    try {
      const account: SavedAccount = {
        label: data.label,
        username: await encryptString(data.username),
        password: await encryptString(data.password),
      };
      const accounts = config.get('accounts') || [];
      accounts.push(account);
      config.set('accounts', accounts);
      electronLog.log('[KCC] Saved alt account "' + data.label + '"');
      return { success: true, index: accounts.length - 1 };
    } catch (err) {
      electronLog.error('[KCC] Failed to save alt account:', err);
      return { success: false };
    }
  });

  ipcMain.handle('alt-get-credentials', async (_e, index: number) => {
    const accounts = config.get('accounts') || [];
    if (index < 0 || index >= accounts.length) return null;
    const acc = accounts[index];
    try {
      return {
        username: await decryptString(acc.username),
        password: await decryptString(acc.password),
      };
    } catch (err) {
      electronLog.error('[KCC] Failed to decrypt account credentials:', err);
      return null;
    }
  });

  ipcMain.handle('alt-remove', (_e, index: number) => {
    const accounts = config.get('accounts') || [];
    if (index < 0 || index >= accounts.length) return { success: false };
    accounts.splice(index, 1);
    config.set('accounts', accounts);
    return { success: true };
  });

  ipcMain.handle('alt-rename', (_e, index: number, newLabel: string) => {
    const accounts = config.get('accounts') || [];
    if (index < 0 || index >= accounts.length) return { success: false };
    accounts[index].label = newLabel;
    config.set('accounts', accounts);
    return { success: true };
  });

  // ── Client stats ──
  startClientStats();
  // will-quit doesn't fire on Windows shutdown or logoff
  win.on('session-end', flushClientStats);
  ipcMain.on('client-stats-account', (_e, name: unknown) => {
    if (typeof name === 'string') setClientStatsAccount(name);
  });
  ipcMain.on('client-stats-mouse-free', (_e, free: unknown) => setClientStatsMouseFree(free === true));
  ipcMain.handle('client-stats-get', () => clientStatsSnapshot());
  ipcMain.handle('client-stats-import', () => applyClientStatsImport());

  // ── Stop page immediately on close to kill audio ──
  win.on('close', () => {
    win.webContents.setAudioMuted(true);
    win.webContents.stop();
    stopServerPing();
  });

  // ── Shutdown: disconnect Discord, then close log streams ──
  app.on('will-quit', () => {
    discordRpc?.disconnect();
    flushClientStats();
    electronLog.log('[KCC] Shutting down');
    closeLogStreams();
  });

  electronLog.log('[KCC] Initialization complete — loading game');

  // ── Load the game ──
  win.loadURL('https://krunker.io');
}

app.on('window-all-closed', () => {
  app.quit();
});
