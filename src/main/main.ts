import { app, BrowserWindow, powerMonitor, protocol, screen, session, systemPreferences, type WebContents } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import Store from 'electron-store';
import { initSentry } from './services/sentry';
import log, { setDiagnosticLogging } from './services/logger';

initSentry();
import { TrayManager } from './tray';
import { HotkeyService } from './services/hotkey.service';
import { TranscriptionService } from './services/transcription.service';
import { HistoryService } from './services/history.service';
import { UpdateService } from './services/update.service';
import { migrateApiKeys } from './services/secure-storage';
import { registerIpcHandlers, broadcastSettings, getOverlaySize, activeOverlaySize, clampToVisibleArea, placeOverlay } from './ipc-handlers';
import { guardedIpc, setIpcWindows } from './ipc-guard';
import { getAssetPath } from './paths';
import { PasteService } from './services/paste.service';
import { AIService } from './services/ai.service';
import { AudioMuteService } from './services/audio-mute.service';
import { DEFAULT_SETTINGS, type AppSettings, type RecordingState } from '../shared/types';
import { AUTO_MIC_DEVICE_ID, IPC } from '../shared/constants';

process.on('uncaughtException', (error) => {
  log.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled promise rejection:', reason);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

app.setAppUserModelId('com.jakubbruniecki.the-dictator');

// Fix GPU/disk cache "Access Denied" errors on Windows
app.commandLine.appendSwitch('disk-cache-dir', path.join(app.getPath('userData'), 'Cache'));
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

// Bypass Chromium's internal permission system for camera/microphone capture.
// In packaged builds (file:// origin), Chromium 134 may reject getUserMedia with AbortError
// even when Electron permission handlers grant access — this switch ensures the internal
// permission gate is skipped entirely. Safe because this is a standalone desktop app.
app.commandLine.appendSwitch('auto-accept-camera-and-microphone-capture');

// Allow the start/stop cue chimes to play without a prior user gesture.
// The cues run as Web Audio in the overlay renderer, but in tray + hotkey usage the user
// never clicks/focuses the window, so Chromium's autoplay gate keeps the AudioContext
// suspended and the chime is silent. The per-window webPreferences.autoplayPolicy does not
// reliably cover the Web Audio API, so the global switch is required (must be set pre-ready).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

protocol.registerSchemesAsPrivileged([
  { scheme: 'recording', privileges: { stream: true, supportFetchAPI: true } },
]);

const store = new Store<AppSettings>({ defaults: DEFAULT_SETTINGS });

// Migrate legacy engine values ('api' | 'groq') → 'cloud'
const legacyEngine = store.get('transcription.engine') as string;
if (legacyEngine === 'api' || legacyEngine === 'groq') {
  store.set('transcription.engine', 'cloud');
}

// Backfill nested audio fields added in v1.3.0. electron-store v11 shallow-merges
// defaults — so a pre-existing top-level `audio` object swallows any new keys
// declared in DEFAULT_SETTINGS.audio. Force-write missing fields here.
if (typeof store.get('audio.muteOthersWhileRecording') !== 'boolean') {
  store.set('audio.muteOthersWhileRecording', DEFAULT_SETTINGS.audio.muteOthersWhileRecording);
}
if (typeof store.get('audio.soundEnabled') !== 'boolean') {
  store.set('audio.soundEnabled', DEFAULT_SETTINGS.audio.soundEnabled);
}
if (typeof store.get('audio.callMode') !== 'boolean') {
  store.set('audio.callMode', DEFAULT_SETTINGS.audio.callMode);
}
// Auto mic mode replaces the implicit Windows default ('' or Chromium's 'default'). A device
// picked in the dropdown is stored together with its label, so a labelled 'default' is an
// explicit choice and is kept, like hardware ids.
const savedMicId = store.get('audio.deviceId');
if ((savedMicId === '' || savedMicId === 'default') && typeof store.get('audio.deviceLabel') !== 'string') {
  store.set('audio.deviceId', AUTO_MIC_DEVICE_ID);
}
// Saved prompts moved under `dictation` in v1.1; the stale top-level copy makes settings:set
// reject any payload that echoes the full settings object.
if (store.has('savedPrompts' as keyof AppSettings)) {
  store.delete('savedPrompts' as keyof AppSettings);
}
if (typeof store.get('transcription.preferredCloudLanguage') !== 'string') {
  const existingLang = store.get('transcription.language') as string | undefined;
  store.set('transcription.preferredCloudLanguage', existingLang || DEFAULT_SETTINGS.transcription.preferredCloudLanguage);
}
setDiagnosticLogging(store.get('general.diagnosticLogging') === true);

function syncAutoStart(enabled: boolean): void {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: enabled,
    args: ['--autostart'],
  });
}

const trayManager = new TrayManager();
const transcriptionService = new TranscriptionService(store);
const pasteService = new PasteService();
const aiService = new AIService(store);
const updateService = new UpdateService(getAssetPath('icon.png'));
const audioMuteService = new AudioMuteService(store);

const isMicActive = (s: RecordingState) => s === 'initializing' || s === 'recording';

function sendToggleToRenderer(): void {
  if (mainWindow) {
    mainWindow.webContents.send(IPC.HOTKEY_TOGGLE);
  }
}

function sendCancelToRenderer(): void {
  log.info('recording cancelled by user (state=%s)', currentState);
  if (mainWindow) {
    mainWindow.webContents.send(IPC.HOTKEY_CANCEL);
  }
}

function showOrHideMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    mainWindow.focus();
  }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

const RENDERER_RELAUNCH_FLAG = '--renderer-relaunch';
const POST_INSTALL_FLAG = '--post-install';
const MAIN_RENDERER_LOAD_TIMEOUT_MS = 30_000;
const MAX_MIC_ERROR_LENGTH = 500;
const MAX_VOICE_BANDS = 8;
const devServerUrl = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;

let isQuitting = false;
let isPostInstallLaunch = false;
let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
setIpcWindows(() => mainWindow, () => overlayWindow);

function liveOverlayWindow(): BrowserWindow | null {
  return overlayWindow && !overlayWindow.isDestroyed() ? overlayWindow : null;
}
let currentState: RecordingState = 'idle';
let overlayHideTimeout: ReturnType<typeof setTimeout> | null = null;
let historyService: HistoryService | null = null;
let pttSafetyTimeout: ReturnType<typeof setTimeout> | null = null;
let mainRendererReady = false;
let pendingHotkeyToggleAt: number | null = null;

const hotkeyService = new HotkeyService(
  () => {
    if (pttSafetyTimeout) { clearTimeout(pttSafetyTimeout); pttSafetyTimeout = null; }
    if (!mainRendererReady) {
      // The main renderer hasn't registered its hotkey listener yet (auto-start at
      // logon) — sending now would silently drop the toggle and invert HotkeyService
      // polarity. Revert the polarity; in toggle mode queue the press for replay on
      // RENDERER_READY. In push-to-talk the key is likely released before the renderer
      // is ready, so a replayed start would never receive its stop — drop it instead.
      hotkeyService.notifyRecordingStopped();
      const mode = (store.get('hotkey') as AppSettings['hotkey'] | undefined)?.mode
        ?? DEFAULT_SETTINGS.hotkey.mode;
      if (mode === 'toggle') {
        log.info('hotkey toggle before main renderer ready — queued');
        pendingHotkeyToggleAt = Date.now();
      } else {
        log.info('push-to-talk press before main renderer ready — dropped');
      }
      return;
    }
    broadcastState('initializing');
    sendToggleToRenderer();
  },
  () => {
    sendToggleToRenderer();
    // Safety net: covers edge cases where the renderer/IPC chain breaks silently.
    // Two stages: 'initializing'/'recording' means the renderer never delivered audio
    // after the stop request — reset at 65s. 'transcribing'/'processing' have their own
    // timeouts (adaptive ≤120s + AI 30s), so a legitimate long pipeline must not be
    // killed at 65s — those states get one extended grace period instead.
    if (pttSafetyTimeout) clearTimeout(pttSafetyTimeout);
    pttSafetyTimeout = setTimeout(() => {
      if (currentState === 'initializing' || currentState === 'recording') {
        log.warn('PTT safety timeout: forcing idle from state "%s"', currentState);
        broadcastState('idle');
        hotkeyService.notifyRecordingStopped();
        pttSafetyTimeout = null;
        return;
      }
      pttSafetyTimeout = setTimeout(() => {
        if (currentState !== 'idle') {
          log.warn('PTT safety timeout (extended): forcing idle from state "%s"', currentState);
          broadcastState('idle');
          hotkeyService.notifyRecordingStopped();
        }
        pttSafetyTimeout = null;
      }, 120_000);
    }, 65_000);
  },
);

const BASE_WIDTH = 1200;
const BASE_HEIGHT = 840;
const WINDOW_MARGIN = 40;

function calcWindowBounds(): { width: number; height: number; x: number; y: number } {
  const { workArea } = screen.getPrimaryDisplay();
  const maxW = workArea.width - WINDOW_MARGIN * 2;
  const maxH = workArea.height - WINDOW_MARGIN * 2;

  let w = BASE_WIDTH;
  let h = BASE_HEIGHT;

  if (w > maxW || h > maxH) {
    const scale = Math.min(maxW / BASE_WIDTH, maxH / BASE_HEIGHT);
    w = Math.round(BASE_WIDTH * scale);
    h = Math.round(BASE_HEIGHT * scale);
  }

  const x = Math.round(workArea.x + (workArea.width - w) / 2);
  const y = Math.round(workArea.y + (workArea.height - h) / 2);

  return { width: w, height: h, x, y };
}

function createMainWindow(): BrowserWindow {
  const bounds = calcWindowBounds();

  const win = new BrowserWindow({
    ...bounds,
    resizable: false,
    frame: false,
    show: false,
    autoHideMenuBar: true,
    title: 'The Dictator',
    icon: getAssetPath('icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (devServerUrl) {
    win.loadURL(devServerUrl);
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  win.webContents.setBackgroundThrottling(false);

  const loadStartedAt = Date.now();
  let mainFrameFailed = false;
  const loadWatchdog = app.isPackaged ? setTimeout(() => {
    if (isQuitting || win.isDestroyed()) return;
    if (process.argv.includes(RENDERER_RELAUNCH_FLAG)) {
      log.error('main renderer still not loaded %d s after relaunch — giving up', MAIN_RENDERER_LOAD_TIMEOUT_MS / 1000);
      return;
    }
    log.error('main renderer did not load within %d s — relaunching the app', MAIN_RENDERER_LOAD_TIMEOUT_MS / 1000);
    const args = process.argv.slice(1).filter((arg) => arg !== POST_INSTALL_FLAG);
    args.push(RENDERER_RELAUNCH_FLAG);
    if (isPostInstallLaunch) args.push(POST_INSTALL_FLAG);
    app.relaunch({ args });
    app.quit();
  }, MAIN_RENDERER_LOAD_TIMEOUT_MS) : null;

  win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    mainFrameFailed = true;
    log.error('main renderer failed to load: %s (%d) %s', description, code, url);
  });
  win.webContents.once('did-finish-load', () => {
    if (mainFrameFailed) return;
    if (loadWatchdog) clearTimeout(loadWatchdog);
    log.info('main renderer loaded in %d ms', Date.now() - loadStartedAt);
  });

  // Covers reloads and crash-recovery reloads — the hotkey listener is gone until
  // the renderer signals RENDERER_READY again.
  win.webContents.on('did-start-loading', () => {
    mainRendererReady = false;
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') return;
    log.error('main renderer process gone (reason=%s) — reloading', details.reason);
    win.webContents.reload();
  });

  win.on('unresponsive', () => log.warn('main window unresponsive'));

  win.once('ready-to-show', () => {
    const firstRun = !(store.get('general.firstRunComplete') as boolean);
    if (firstRun || isPostInstallLaunch) {
      win.show();
      // Bypass Windows focus-stealing prevention when launched from NSIS finish page
      win.setAlwaysOnTop(true);
      win.focus();
      win.setAlwaysOnTop(false);
    }
  });

  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });

  return win;
}

function createOverlayWindow(): BrowserWindow {
  const widget = store.get('widget') ?? DEFAULT_SETTINGS.widget;
  const [initW, initH] = getOverlaySize(widget.activeWidget);

  const win = new BrowserWindow({
    width: initW,
    height: initH,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: true,
    show: widget.activeWidget !== 'maxi',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Cue chimes (useSoundFeedback) run in this window — the maxi widget starts hidden,
      // so AudioContext can land in 'suspended' without a prior user gesture
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  // Restore last saved position or default to top-right corner,
  // always clamped to a visible display (handles disconnected monitors)
  const savedX = store.get('widget.x') as number | undefined;
  const savedY = store.get('widget.y') as number | undefined;
  if (typeof savedX === 'number' && typeof savedY === 'number' && Number.isFinite(savedX) && Number.isFinite(savedY)) {
    const clamped = clampToVisibleArea(Math.round(savedX), Math.round(savedY), initW, initH);
    placeOverlay(win, store, clamped.x, clamped.y);
  } else {
    const { width: screenW } = screen.getPrimaryDisplay().workAreaSize;
    placeOverlay(win, store, screenW - initW - 20, 20);
  }

  win.on('moved', () => {
    const { x, y } = win.getBounds();
    store.set('widget.x', x);
    store.set('widget.y', y);
  });

  // Blur immediately on focus so the overlay never steals focus from other apps
  win.on('focus', () => win.blur());

  if (devServerUrl) {
    win.loadURL(`${devServerUrl}#overlay`);
  } else {
    win.loadFile(
      path.join(__dirname, '../renderer/index.html'),
      { hash: 'overlay' },
    );
  }

  // The maxi widget sits hidden between recordings — without this, Chromium throttles
  // the hidden page's timers and the enter animation can start in a stale, throttled state.
  win.webContents.setBackgroundThrottling(false);

  // The overlay is a one-shot window for the app's lifetime — a crashed renderer would
  // otherwise leave the widget (and the cue chimes) permanently dead until app restart.
  win.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') return;
    log.error('overlay renderer process gone (reason=%s) — recreating window', details.reason);
    overlayWindow = createOverlayWindow();
    win.destroy();
  });

  win.on('unresponsive', () => log.warn('overlay window unresponsive'));

  win.on('closed', () => {
    if (overlayWindow !== win) return;
    overlayWindow = null;
    if (!isQuitting) log.warn('overlay window closed unexpectedly, it is recreated at the next recording start');
  });

  return win;
}

// Force the overlay into a visible, on-screen, top-most state. A recording can start
// with the window minimized (Win+D), de-topped (fullscreen apps, UAC round-trips),
// off-screen (monitor changes) or with a stale compositor surface — every path here
// self-heals so the widget is never silently absent while the mic is live.
function ensureOverlayVisible(reason: string): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (overlayHideTimeout) { clearTimeout(overlayHideTimeout); overlayHideTimeout = null; }

  if (reason === 'initializing') {
    const b = overlayWindow.getBounds();
    log.info('overlay pre-show: visible=%s minimized=%s bounds=(%d,%d %dx%d)',
      overlayWindow.isVisible(), overlayWindow.isMinimized(), b.x, b.y, b.width, b.height);
  }

  const { x, y } = overlayWindow.getBounds();
  const [width, height] = activeOverlaySize(store);
  const clamped = clampToVisibleArea(x, y, width, height);
  if (clamped.x !== x || clamped.y !== y) {
    log.info('overlay: position reclamped (%d,%d) -> (%d,%d) [%s]', x, y, clamped.x, clamped.y, reason);
    placeOverlay(overlayWindow, store, clamped.x, clamped.y);
    store.set('widget.x', clamped.x);
    store.set('widget.y', clamped.y);
  }

  if (overlayWindow.isMinimized()) {
    log.warn('overlay: window was minimized — restoring [%s]', reason);
    overlayWindow.restore();
  }

  const wasVisible = overlayWindow.isVisible();
  // Windows can silently drop the TOPMOST flag (fullscreen apps, UAC, DWM restarts)
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.showInactive();
  overlayWindow.moveTop();
  if (wasVisible) {
    // showInactive() is a no-op on an already-visible window — force a repaint in
    // case the compositor surface went stale while the window sat on screen.
    overlayWindow.webContents.invalidate();
  }
}

function broadcastState(state: RecordingState): void {
  const prev = currentState;
  if (prev !== state) {
    log.info('state: %s -> %s', prev, state);
  }
  currentState = state;
  if (state === 'idle' && pttSafetyTimeout) {
    clearTimeout(pttSafetyTimeout);
    pttSafetyTimeout = null;
  }

  // Mute other Windows audio sessions while mic is active (Spotify/YouTube/Discord etc.).
  // Triggered on 'initializing' (NOT 'recording') so the mute is in place BEFORE Windows
  // begins the Bluetooth A2DP→HFP profile switch — otherwise audio queued into the BT
  // buffer pre-switch (~150-300ms worth) audibly plays out after HFP comes online.
  if (isMicActive(state) && !isMicActive(prev)) {
    const enabled = (store.get('audio.muteOthersWhileRecording') as boolean | undefined)
      ?? DEFAULT_SETTINGS.audio.muteOthersWhileRecording;
    log.info('audio mute: mic activating (setting=%s)', enabled);
    if (enabled) {
      audioMuteService.startMuting().catch((err) => log.warn('audio mute start failed:', err));
    }
  } else if (isMicActive(prev) && !isMicActive(state)) {
    log.info('audio mute: mic released -> stop');
    audioMuteService.stopMuting().catch((err) => log.warn('audio mute stop failed:', err));
  }

  trayManager.updateRecordingState(state);

  if (state === 'initializing' && !isQuitting && !liveOverlayWindow()) {
    log.warn('overlay window missing at recording start, recreating');
    overlayWindow = createOverlayWindow();
  }

  // Manage overlay visibility BEFORE sending the state event, so the renderer starts
  // its enter animation inside a window that is already shown and composited.
  const activeWidget = (store.get('widget') ?? DEFAULT_SETTINGS.widget).activeWidget;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    if (state === 'idle') {
      if (overlayHideTimeout) { clearTimeout(overlayHideTimeout); overlayHideTimeout = null; }
      // Maxi hides at idle (after the 350ms fade-out); voicebar stays visible
      if (activeWidget === 'maxi' && overlayWindow.isVisible()) {
        overlayHideTimeout = setTimeout(() => {
          // Re-check the active widget: a maxi→voicebar switch while this timer was
          // pending must not hide the always-visible voicebar window forever.
          const widgetNow = (store.get('widget') ?? DEFAULT_SETTINGS.widget).activeWidget;
          if (widgetNow === 'maxi' && overlayWindow && !overlayWindow.isDestroyed()) {
            overlayWindow.hide();
          } else if (widgetNow !== 'maxi') {
            log.info('overlay hide skipped — widget switched to %s while fade-out timer was pending', widgetNow);
          }
          overlayHideTimeout = null;
        }, 350);
      }
    } else {
      ensureOverlayVisible(state);
    }
  }

  for (const win of BrowserWindow.getAllWindows()) {
    try {
      win.webContents.send(IPC.RECORDING_STATE_CHANGED, state);
    } catch {
      // Window webContents may have been destroyed between getAllWindows() and send()
    }
  }
}

function isVoiceBands(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= MAX_VOICE_BANDS && value.every((band) => typeof band === 'number');
}

function setupRecordingIpc(): void {
  guardedIpc.on(IPC.RENDERER_READY, () => {
    mainRendererReady = true;
    if (pendingHotkeyToggleAt === null) return;
    const age = Date.now() - pendingHotkeyToggleAt;
    pendingHotkeyToggleAt = null;
    if (age <= 10_000) {
      log.info('renderer ready — replaying hotkey toggle queued %dms ago', age);
      // Plain toggle replay: RECORDING_INIT re-syncs state and HotkeyService polarity
      sendToggleToRenderer();
    } else {
      log.info('renderer ready — dropping stale queued hotkey toggle (%dms old)', age);
    }
  });

  guardedIpc.on(IPC.RECORDING_INIT, () => {
    if (currentState === 'initializing' || currentState === 'recording') return;
    // Sync HotkeyService for non-hotkey sources (overlay button, main window button)
    // so keyboard shortcuts can correctly stop the recording
    hotkeyService.notifyRecordingStarted();
    broadcastState('initializing');
  });

  guardedIpc.on(IPC.RECORDING_START, () => {
    broadcastState('recording');
  });

  guardedIpc.on(IPC.RECORDING_STOP, (_event, goIdle = true) => {
    if (goIdle) {
      broadcastState('idle');
    } else {
      // Audio exists — transition to 'transcribing' immediately so the overlay
      // releases its mic stream right away (instead of waiting for transcribeBuffer IPC).
      broadcastState('transcribing');
    }
    hotkeyService.notifyRecordingStopped();
  });

  guardedIpc.on(IPC.RECORDING_MIC_ERROR, (_event, errorMessage: unknown) => {
    const message = typeof errorMessage === 'string' && errorMessage
      ? errorMessage.slice(0, MAX_MIC_ERROR_LENGTH)
      : 'Microphone error';
    broadcastState('error');
    hotkeyService.notifyRecordingStopped();
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send(IPC.TRANSCRIPTION_ERROR, message);
    }
    setTimeout(() => {
      if (currentState === 'error') broadcastState('idle');
    }, 2500);
  });

  guardedIpc.on(IPC.VOICE_ACTIVITY, (_, level: unknown, bands?: unknown) => {
    if (typeof level !== 'number' || !Number.isFinite(level)) return;
    if (bands != null && !isVoiceBands(bands)) return;
    liveOverlayWindow()?.webContents.send(IPC.VOICE_ACTIVITY, level, bands);
  });

  guardedIpc.handle(IPC.RECORDING_STATE_CHANGED, () => {
    return currentState;
  });

  guardedIpc.on(IPC.OVERLAY_TOGGLE, () => {
    sendToggleToRenderer();
  });

  guardedIpc.on(IPC.OVERLAY_CANCEL, () => {
    sendCancelToRenderer();
  });
}

function setupMicPermissionIpc(): void {
  guardedIpc.handle(IPC.MIC_CHECK_SYSTEM_PERMISSION, () => {
    return systemPreferences.getMediaAccessStatus('microphone');
  });
}

function setupWindowControlIpc(): void {
  guardedIpc.on(IPC.WINDOW_MINIMIZE, () => mainWindow?.minimize());
  guardedIpc.on(IPC.WINDOW_CLOSE, () => mainWindow?.hide());
  guardedIpc.on(IPC.APP_QUIT, () => app.quit());
  guardedIpc.on(IPC.APP_SHOW_SETTINGS, () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

const ALLOWED_PERMISSIONS = new Set(['media', 'clipboard-sanitized-write']);
const reportedPermissionDenials = new Set<string>();

function isAppUrl(url: string): boolean {
  if (!devServerUrl) return url.startsWith('file://');
  try {
    return new URL(url).origin === new URL(devServerUrl).origin;
  } catch {
    return false;
  }
}

function isAppContents(contents: WebContents | null, requestingUrl: string): boolean {
  if (!contents) return isAppUrl(requestingUrl);
  return [mainWindow, overlayWindow].some((win) => win !== null && !win.isDestroyed() && win.webContents === contents);
}

function decidePermission(contents: WebContents | null, requestingUrl: string, permission: string, wantsVideo: boolean): boolean {
  const allowed = ALLOWED_PERMISSIONS.has(permission) && !wantsVideo && isAppContents(contents, requestingUrl);
  if (!allowed) {
    const denial = wantsVideo ? `${permission} (video)` : permission;
    if (!reportedPermissionDenials.has(denial)) {
      reportedPermissionDenials.add(denial);
      log.warn('Permission denied: %s', denial);
    }
  }
  return allowed;
}

app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => {
    const devNavigation = devServerUrl !== undefined && (isAppUrl(event.url) || event.url.startsWith('devtools://'));
    if (devNavigation) return;
    event.preventDefault();
    log.warn('Blocked navigation away from the app');
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

app.on('ready', () => {
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    decidePermission(contents, requestingOrigin, permission, details.mediaType === 'video'));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const wantsVideo = 'mediaTypes' in details && (details.mediaTypes ?? []).includes('video');
    callback(decidePermission(contents, details.requestingUrl, permission, wantsVideo));
  });

  // Resolve recordings directory early so the protocol handler can validate paths.
  const recordingsDir = path.resolve(path.join(app.getPath('userData'), 'recordings'));

  // Serve local audio files via recording:// with proper Range request support.
  // The HTML5 audio element requires Range responses (HTTP 206) for buffering/seeking.
  // Uses streaming (fs.createReadStream) instead of loading entire file into memory —
  // buffer-based Response hangs in Electron's custom protocol for files over ~1 MB.
  protocol.handle('recording', async (request) => {
    const filePath = decodeURIComponent(request.url.replace('recording:///', ''));

    // Prevent path traversal — only serve files inside the recordings directory.
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(recordingsDir + path.sep) && resolved !== recordingsDir) {
      log.warn('recording:// blocked path traversal attempt:', filePath);
      return new Response('Forbidden', { status: 403 });
    }

    try {
      const stat = await fs.promises.stat(filePath);
      const fileSize = stat.size;
      const rangeHeader = request.headers.get('range');

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          const start = parseInt(match[1], 10);
          const end = match[2] ? parseInt(match[2], 10) : fileSize - 1;
          const chunkSize = end - start + 1;
          const stream = fs.createReadStream(filePath, { start, end });
          return new Response(Readable.toWeb(stream) as ReadableStream, {
            status: 206,
            headers: {
              'Content-Type': 'audio/webm',
              'Content-Range': `bytes ${start}-${end}/${fileSize}`,
              'Content-Length': String(chunkSize),
              'Accept-Ranges': 'bytes',
            },
          });
        }
      }

      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as ReadableStream, {
        status: 200,
        headers: {
          'Content-Type': 'audio/webm',
          'Content-Length': String(fileSize),
          'Accept-Ranges': 'bytes',
        },
      });
    } catch (err) {
      log.error('recording:// protocol error for', filePath, err);
      return new Response('Not found', { status: 404 });
    }
  });

  // Detect first launch after installation (marker created by NSIS installer)
  const installMarkerPath = path.join(app.getPath('userData'), '.install-marker');
  let installerAutoStart: boolean | null = null;
  try {
    if (fs.existsSync(installMarkerPath)) {
      const marker = fs.readFileSync(installMarkerPath, 'utf8').trim();
      fs.unlinkSync(installMarkerPath);
      if (marker === 'autostart=1') installerAutoStart = true;
      if (marker === 'autostart=0') installerAutoStart = false;
      isPostInstallLaunch = true;
      log.info('Post-install launch detected (marker: %s) — will show main window', marker);
    }
  } catch (err) {
    log.warn('Failed to check/remove install marker:', err);
  }
  if (process.argv.includes(POST_INSTALL_FLAG)) {
    isPostInstallLaunch = true;
    log.info('Post-install relaunch — will show main window');
  }

  mainWindow = createMainWindow();
  overlayWindow = createOverlayWindow();

  fs.mkdirSync(recordingsDir, { recursive: true });
  historyService = new HistoryService(path.join(app.getPath('userData'), 'history.db'));
  historyService.setRecordingsDir(recordingsDir);

  migrateApiKeys(store);

  if (installerAutoStart !== null) {
    store.set('general.autoStart', installerAutoStart);
  }
  const autoStartEnabled = store.get('general.autoStart') === true;
  syncAutoStart(autoStartEnabled);

  const launchedAtStartup = process.argv.includes('--autostart');
  if (launchedAtStartup) {
    log.info('Launched at Windows startup — starting minimized to tray');
  }

  trayManager.create(mainWindow, {
    onCheckForUpdates: () => updateService.checkForUpdates(true),
    onInstallUpdate: () => updateService.quitAndInstall(),
    onAutoStartToggle: (enabled) => {
      store.set('general.autoStart', enabled);
      syncAutoStart(enabled);
      broadcastSettings(store);
    },
    onAudioCuesToggle: (enabled) => {
      store.set('audio.soundEnabled', enabled);
      broadcastSettings(store);
    },
    onMuteOthersToggle: (enabled) => {
      store.set('audio.muteOthersWhileRecording', enabled);
      audioMuteService.setEnabled(enabled);
      broadcastSettings(store);
    },
    // Escape hatch for a widget stranded where the user can't see it (powered-off
    // display that Windows still enumerates, exotic DPI layouts): center on primary
    // and force recomposition. Safe to call at any time.
    onResetWidgetPosition: () => {
      log.info('tray: reset widget position requested');
      reclampOverlay(true);
      recoverOverlayCompositor();
    },
  });
  trayManager.setAutoStart(autoStartEnabled);
  trayManager.setAudioCues(
    (store.get('audio.soundEnabled') as boolean | undefined) ?? DEFAULT_SETTINGS.audio.soundEnabled,
  );
  trayManager.setMuteOthers(
    (store.get('audio.muteOthersWhileRecording') as boolean | undefined)
      ?? DEFAULT_SETTINGS.audio.muteOthersWhileRecording,
  );

  // Spawn helper + restore dirty snapshot if previous run crashed mid-mute.
  audioMuteService.init().catch((err) => log.warn('AudioMuteService init failed:', err));

  updateService.onStatusChange((state) => {
    trayManager.setUpdateState(state);
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      // Force-show the window so the ForceUpdateModal is visible
      if (state.status === 'downloaded') {
        mainWindow.show();
        mainWindow.focus();
      }
      if (state.status === 'up-to-date' && state.manual) {
        mainWindow.show();
        mainWindow.focus();
      }
    }
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(IPC.UPDATE_STATUS_CHANGED, state);
    }
  });

  registerIpcHandlers(store, transcriptionService, broadcastState, pasteService, aiService, hotkeyService, liveOverlayWindow, historyService, () => currentState, updateService, (enabled) => {
    syncAutoStart(enabled);
    trayManager.setAutoStart(enabled);
  }, (enabled) => {
    trayManager.setAudioCues(enabled);
  });

  updateService.start();
  setupRecordingIpc();
  setupMicPermissionIpc();
  setupWindowControlIpc();

  const hotkey = store.get('hotkey');
  const shortcuts = { ...DEFAULT_SETTINGS.hotkey.shortcuts, ...(hotkey?.shortcuts ?? {}) };
  const mode = hotkey?.mode ?? DEFAULT_SETTINGS.hotkey.mode;
  hotkeyService.start(shortcuts, mode, {
    onCancel: sendCancelToRenderer,
    onShowWindow: showOrHideMainWindow,
  });

  // When a monitor is disconnected or resolution changes, re-clamp the overlay widget.
  // On display-removed: center on primary display (old position is meaningless).
  // On display-metrics-changed / display-added: clamp to nearest visible area (same display, just resized).
  const reclampOverlay = (center: boolean) => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    const { x, y } = overlayWindow.getBounds();
    const [width, height] = activeOverlaySize(store);

    if (center) {
      const primary = screen.getPrimaryDisplay().workArea;
      const cx = Math.round(primary.x + (primary.width - width) / 2);
      const cy = Math.round(primary.y + (primary.height - height) / 2);
      placeOverlay(overlayWindow, store, cx, cy);
      store.set('widget.x', cx);
      store.set('widget.y', cy);
    } else {
      const clamped = clampToVisibleArea(x, y, width, height);
      if (clamped.x !== x || clamped.y !== y) {
        placeOverlay(overlayWindow, store, clamped.x, clamped.y);
        store.set('widget.x', clamped.x);
        store.set('widget.y', clamped.y);
      }
    }
  };
  const reclampMainWindow = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const bounds = calcWindowBounds();
    mainWindow.setBounds(bounds);
  };

  // Force overlay renderer to recover its GPU compositor after a display config change.
  // Transparent always-on-top windows on Windows can silently lose their GPU context on
  // monitor disconnect/sleep, leaving webContents alive but the surface blank. A hide/show
  // cycle (only when widget should currently be visible) forces re-composition.
  const recoverOverlayCompositor = () => {
    if (!overlayWindow || overlayWindow.isDestroyed()) return;
    overlayWindow.webContents.invalidate();
    const activeWidget = (store.get('widget') ?? DEFAULT_SETTINGS.widget).activeWidget;
    const shouldBeVisible = activeWidget === 'voicebar' || currentState !== 'idle';
    log.info('overlay: compositor recovery (invalidate%s)', shouldBeVisible ? ' + hide/show' : '');
    if (shouldBeVisible) {
      overlayWindow.hide();
      overlayWindow.showInactive();
    }
  };

  // At Windows logon (auto-start) the overlay is created while DWM/GPU are still
  // settling — the transparent window's first composited frame can be silently lost,
  // and no display event ever follows a plain boot to trigger the recovery below.
  overlayWindow?.webContents.once('did-finish-load', () => {
    setTimeout(recoverOverlayCompositor, 2000);
  });

  // Sleep/resume and the lock screen can freeze the transparent window's GPU surface
  // without emitting any display-metrics event.
  powerMonitor.on('resume', () => {
    log.info('power: resumed from sleep — recovering overlay compositor');
    hotkeyService.resetPressedKeys();
    recoverOverlayCompositor();
  });
  // Keys released on the secure desktop never reach uiohook; forget them on both edges.
  powerMonitor.on('lock-screen', () => hotkeyService.resetPressedKeys());
  powerMonitor.on('unlock-screen', () => {
    log.info('power: screen unlocked — recovering overlay compositor');
    hotkeyService.resetPressedKeys();
    recoverOverlayCompositor();
  });

  // Chromium restarts a crashed GPU process automatically, but the transparent overlay's
  // surface may come back blank — recompose once the new GPU process has settled.
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU') {
      log.warn('GPU process gone (reason=%s) — scheduling overlay compositor recovery', details.reason);
      setTimeout(recoverOverlayCompositor, 1500);
      return;
    }
    // Chromium's Audio Service runs as a Utility process — a crash there silently kills
    // every AudioContext in the renderers, so keep a trace of it in the log.
    log.warn('child process gone: type=%s name=%s reason=%s exitCode=%s',
      details.type, details.name ?? details.serviceName ?? '?', details.reason, details.exitCode);
  });

  screen.on('display-added', () => {
    log.info('display-added — reclamping overlay and main window');
    reclampOverlay(false);
    reclampMainWindow();
    recoverOverlayCompositor();
  });
  screen.on('display-removed', () => {
    log.info('display-removed — centering overlay on primary');
    reclampOverlay(true);
    reclampMainWindow();
    recoverOverlayCompositor();
  });
  screen.on('display-metrics-changed', () => {
    log.info('display-metrics-changed — reclamping overlay');
    reclampOverlay(false);
    reclampMainWindow();
    recoverOverlayCompositor();
  });

  // Preload local transcription model in background (eliminates 2-3s delay on first use)
  transcriptionService.preloadModel().catch((err) => {
    log.warn('Model preload failed (non-critical):', err.message);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = createMainWindow();
  }
});

app.on('before-quit', () => {
  isQuitting = true;
  if (overlayHideTimeout) { clearTimeout(overlayHideTimeout); overlayHideTimeout = null; }
  if (pttSafetyTimeout) { clearTimeout(pttSafetyTimeout); pttSafetyTimeout = null; }
  hotkeyService.stop();
  trayManager.destroy();
  historyService?.close();
  pasteService.destroy();
  updateService.stop();
  // Closing stdin lets the helper restore on EOF without us needing to await stop()
  audioMuteService.shutdown();
});
