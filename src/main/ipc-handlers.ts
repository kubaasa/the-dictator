import { BrowserWindow, shell, clipboard, app, screen, net } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { types } from 'node:util';
import * as Sentry from '@sentry/electron/main';
import logger, { dictatedText, setDiagnosticLogging } from './services/logger';
import { guardedIpc } from './ipc-guard';
import { IPC, TRANSCRIPTION_ENGINES, AI_PROVIDERS, API_KEY_PROVIDERS, WIDGET_TYPES, OVERLAY_POSITIONS, HOTKEY_MODES } from '../shared/constants';

const log = logger.scope('IPC');
import type {
  ApiKeyProvider, AppSettings, RendererSettings, SettingsPatch, RecordingState, WidgetType, RecordingEntry, VocabularyEntry,
} from '../shared/types';
import { TranscriptionService, decodeWav, encodeWavFast, ipcBufferToFloat32, type TranscriptionResult } from './services/transcription.service';
import { describeRateLimit, rateLimitReason, RateLimitError } from './services/api-errors';
import { PasteService } from './services/paste.service';
import { AIService } from './services/ai.service';
import { HotkeyService } from './services/hotkey.service';
import { HistoryService } from './services/history.service';
import { UpdateService } from './services/update.service';
import { deleteApiKey, getApiKey, setApiKey, stripApiKeyFields, toRendererSettings } from './services/secure-storage';
import {
  measureSpeech, isNoiseTag, isCreditsOnly, isLowConfidence, isNoSpeech, hasEmptyTailWindow, cutTrailingSilence, stripTrailingCredits, countWords,
  MIN_SPEECH_SECONDS, CREDITS_MAX_SPEECH_SECONDS, type NoSpeechStats,
} from './services/transcript-filter';
import { applyVocabularyReplacements, selectTriggeredEntries } from './services/vocabulary';
import { stripUnsafeChars, textForPasteTarget } from './services/paste-text';
import { formatBareNumber } from './services/bare-number';
import Store from 'electron-store';
import { DEFAULT_SETTINGS, LEGACY_PROMPT_TAIL, PROMPT_PLAIN_TEXT_TAIL } from '../shared/types';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;
function sanitizeId(id: string): string {
  if (!id || !SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid recording ID: "${id}"`);
  }
  return id;
}

function formatApiError(err: unknown): string {
  if (err instanceof RateLimitError) return describeRateLimit(err.info);
  const status = (err as { status?: number }).status;

  // Anthropic SDK: err.error.error.message — clean inner message
  const innerMsg =
    (err as { error?: { error?: { message?: string } } })?.error?.error?.message
    // OpenAI SDK: err.error.message
    ?? (err as { error?: { message?: string } })?.error?.message;

  if (status === 401 || status === 403) {
    const detail = innerMsg ?? 'Invalid credentials';
    return `${detail}. Delete the API key and add a new one.`;
  }

  if (innerMsg) return innerMsg;
  if (err instanceof Error) return err.message;
  return String(err);
}

function failureReason(err: unknown): string {
  return err instanceof RateLimitError ? rateLimitReason(err.info) : formatApiError(err);
}

function withSavedNote(message: string): string {
  return `${message}${/[.!?]$/.test(message) ? '' : '.'} The recording is saved in History.`;
}

interface RetryPayload {
  pcm: ArrayBuffer | Buffer;
  compressed?: ArrayBuffer;
}

function describeError(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return typeof status === 'number' ? `${name} status=${status}: ${message}` : `${name}: ${message}`;
}

const CLIPBOARD_WRITE_ATTEMPTS = 3;
const CLIPBOARD_RETRY_DELAY_MS = 30;

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

async function writeClipboardVerified(text: string): Promise<boolean> {
  for (let attempt = 1; attempt <= CLIPBOARD_WRITE_ATTEMPTS; attempt++) {
    await clipboard.writeText(text);
    if (normalizeNewlines(await clipboard.readText()) === normalizeNewlines(text)) return true;
    log.warn('Clipboard read-back mismatch (attempt %d/%d)', attempt, CLIPBOARD_WRITE_ATTEMPTS);
    await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_RETRY_DELAY_MS));
  }
  return false;
}

function replaceLegacyPromptTail(prompt: unknown): string | null {
  if (typeof prompt !== 'string' || !prompt.trimEnd().endsWith(LEGACY_PROMPT_TAIL)) return null;
  return prompt.replace(LEGACY_PROMPT_TAIL, PROMPT_PLAIN_TEXT_TAIL);
}

function formatNoSpeech(stats: NoSpeechStats | null): string {
  return stats ? `${stats.max.toFixed(2)}/${stats.mean.toFixed(2)}` : 'n/a';
}

function runVocabulary(text: string, vocabulary: VocabularyEntry[], pass: number): string {
  const result = applyVocabularyReplacements(text, vocabulary);
  if (result.applied > 0) {
    log.info('Vocabulary pass %d: %d replacement(s) applied: %s', pass, result.applied, dictatedText(result.summary));
  }
  return result.text;
}

export function getOverlaySize(widget: WidgetType): [number, number] {
  if (widget === 'maxi') return [520, 170];
  return [210, 62];
}

export function activeOverlaySize(store: Store<AppSettings>): [number, number] {
  return getOverlaySize((store.get('widget') ?? DEFAULT_SETTINGS.widget).activeWidget);
}

export function placeOverlay(win: BrowserWindow, store: Store<AppSettings>, x: number, y: number): void {
  const [width, height] = activeOverlaySize(store);
  win.setBounds({ x, y, width, height });
}

export function clampToVisibleArea(x: number, y: number, w: number, h: number): { x: number; y: number } {
  const display = screen.getDisplayNearestPoint({ x, y });
  const { x: wx, y: wy, width: ww, height: wh } = display.workArea;

  return {
    x: Math.max(wx, Math.min(x, wx + ww - w)),
    y: Math.max(wy, Math.min(y, wy + wh - h)),
  };
}

export function broadcastSettings(store: Store<AppSettings>): RendererSettings {
  const settings = toRendererSettings(store.store);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(IPC.SETTINGS_ON_CHANGE, settings);
  }
  return settings;
}

function validateApiKey(provider: ApiKeyProvider, apiKey: string): Promise<{ valid: boolean; error?: string }> {
  if (provider === 'groq') return TranscriptionService.validateGroqApiKey(apiKey);
  if (provider === 'openai') return AIService.validateOpenAIKey(apiKey);
  return AIService.validateAnthropicKey(apiKey);
}

const MIN_SAMPLE_RATE = 8_000;
const MAX_SAMPLE_RATE = 192_000;
const MAX_RECORDING_SECONDS = 60 * 60;
const MAX_COMPRESSED_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_CLOUD_WAV_BYTES = 20 * 1024 * 1024;
const WAV_BYTES_PER_SAMPLE = 2;
const ACCIDENTAL_TAP_SECONDS = 0.5;
const MAX_MIGRATED_ENTRIES = 10_000;
const MAX_ENTRY_TEXT_LENGTH = 100_000;
const MAX_PROMPT_LENGTH = 4000;
const MAX_ID_LENGTH = 200;

const OPTIONAL_SETTINGS_FIELDS: Record<string, readonly string[]> = {
  audio: ['deviceLabel'],
  widget: ['x', 'y'],
};

function stripUnknownFields(settings: SettingsPatch): void {
  for (const [section, value] of Object.entries(settings)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const known = new Set([
      ...Object.keys(DEFAULT_SETTINGS[section as keyof AppSettings]),
      ...(OPTIONAL_SETTINGS_FIELDS[section] ?? []),
    ]);
    for (const field of Object.keys(value)) {
      if (!known.has(field)) delete (value as Record<string, unknown>)[field];
    }
  }
}

const TRANSCRIPTION_TIMEOUT_MIN_MS = 30_000;
const TRANSCRIPTION_TIMEOUT_MAX_MS = 120_000;
const AI_TIMEOUT_MS = 30_000;

function expectObject(name: string, value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid value for "${name}": expected object`);
  }
}

function expectArray(name: string, value: unknown): void {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid value for "${name}": expected array`);
  }
}

function expectBoolean(name: string, value: unknown): void {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid value for "${name}": expected boolean`);
  }
}

function expectString(name: string, value: unknown, maxLength: number): void {
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new Error(`Invalid value for "${name}": expected string of at most ${maxLength} characters`);
  }
}

function expectOneOf(name: string, value: unknown, allowed: readonly string[]): void {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new Error(`Invalid value for "${name}": "${String(value)}"`);
  }
}

async function wrapHandler<T extends object>(
  name: string,
  fn: () => Promise<T> | T,
  errorFallback: Record<string, unknown> = {},
) {
  try {
    return { success: true as const, ...(await fn()) };
  } catch (err) {
    log.error(`${name} failed:`, err);
    return {
      success: false as const,
      error: err instanceof Error ? err.message : String(err),
      ...errorFallback,
    };
  }
}

export function registerIpcHandlers(
  store: Store<AppSettings>,
  transcriptionService: TranscriptionService,
  broadcastState: (state: RecordingState) => void,
  pasteService: PasteService,
  aiService: AIService,
  hotkeyService: HotkeyService,
  getOverlayWindow: () => BrowserWindow | null,
  historyService: HistoryService,
  getCurrentState: () => RecordingState,
  updateService: UpdateService,
  onAutoStartChanged: (enabled: boolean) => void,
  onAudioCuesChanged: (enabled: boolean) => void,
): void {
  const recordingsDir = path.join(app.getPath('userData'), 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });

  // Transcriptions run one at a time; later buffers wait here instead of being rejected.
  let transcriptionQueue: Promise<unknown> = Promise.resolve();

  // How long the widgets show the paste confirmation before the state returns to idle
  const DONE_STATE_MS = 1500;

  // Deduplicated idle-transition timeout — prevents stale setTimeout callbacks
  // from resetting state after a new recording has already started
  let idleTransitionTimeout: ReturnType<typeof setTimeout> | null = null;
  function scheduleIdle(delay: number): void {
    if (idleTransitionTimeout) clearTimeout(idleTransitionTimeout);
    idleTransitionTimeout = setTimeout(() => {
      idleTransitionTimeout = null;
      // Armed only from 'error'/'done'. If the state moved on before firing (e.g. a
      // new recording started inside the delay window), broadcasting 'idle' now would
      // hide the widget mid-session while the mic keeps recording.
      const state = getCurrentState();
      if (state !== 'error' && state !== 'done') {
        log.warn('stale idle timer skipped (state=%s)', state);
        return;
      }
      broadcastState('idle');
    }, delay);
  }

  const micLive = (): boolean => {
    const state = getCurrentState();
    return state === 'initializing' || state === 'recording';
  };

  function setTranscriptionState(state: RecordingState, idleAfterMs?: number): void {
    if (micLive()) {
      log.info('state %s skipped — a newer recording is live', state);
      return;
    }
    broadcastState(state);
    if (idleAfterMs !== undefined) scheduleIdle(idleAfterMs);
  }

  function notifyOverlayError(message: string): void {
    if (micLive()) return;
    const overlay = getOverlayWindow();
    if (overlay) overlay.webContents.send(IPC.TRANSCRIPTION_ERROR, message);
  }

  async function finalizeText(rawText: string, entryId: string, vocabEntries: VocabularyEntry[]): Promise<string> {
    const { text: speechText, stripped } = stripTrailingCredits(rawText);
    if (stripped) {
      log.warn('Dropped trailing credits hallucination (id=%s): "%s"', entryId, dictatedText(stripped));
    }
    // Vocabulary runs before AI so the model sees the intended spellings instead of
    // "correcting" the trigger phrase; a second pass only if the model rewrote the text.
    const vocabText = runVocabulary(speechText, vocabEntries, 1);
    const bareNumber = formatBareNumber(vocabText);
    if (bareNumber !== null) {
      if (bareNumber !== vocabText) {
        log.info('Bare number written as digits (id=%s): "%s" -> "%s"', entryId, dictatedText(vocabText), dictatedText(bareNumber));
      }
      return bareNumber;
    }
    let text: string;
    try {
      let aiTimeoutId: ReturnType<typeof setTimeout>;
      text = await Promise.race([
        aiService.process(vocabText).then((result) => {
          clearTimeout(aiTimeoutId);
          return result;
        }),
        new Promise<never>((_, reject) => {
          aiTimeoutId = setTimeout(() => reject(new Error('AI processing timed out')), AI_TIMEOUT_MS);
        }),
      ]);
    } catch (aiErr) {
      log.warn('AI processing failed, using raw text:', aiErr);
      text = vocabText;
      const aiMsg = formatApiError(aiErr);
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC.NOTIFICATION_ERROR, `AI processing failed: ${aiMsg} Using raw transcription.`);
      }
    }
    if (text !== vocabText) {
      text = runVocabulary(text, selectTriggeredEntries(speechText, vocabEntries), 2);
    }
    return stripUnsafeChars(text);
  }

  async function saveFailedRecording(
    id: string, payload: RetryPayload, sampleRate: number, durationSeconds: number, reason: string,
  ): Promise<boolean> {
    try {
      const bytes = payload.compressed
        ? Buffer.from(payload.compressed)
        : encodeWavFast(ipcBufferToFloat32(payload.pcm), sampleRate);
      if (bytes.length > MAX_COMPRESSED_AUDIO_BYTES) {
        log.warn('Failed recording not kept (id=%s): %s MB is over the limit', id, (bytes.length / (1024 * 1024)).toFixed(1));
        return false;
      }
      const filePath = path.join(recordingsDir, `${id}.${payload.compressed ? 'webm' : 'wav'}`);
      await fs.promises.writeFile(filePath, bytes);
      historyService.add({
        id, date: new Date().toISOString(), text: '', wordCount: 0, rawWordCount: 0, durationSeconds, audioPath: filePath, error: reason,
      });
      log.info('Failed recording kept for retry (id=%s file=%s)', id, path.basename(filePath));
      return true;
    } catch (saveErr) {
      log.warn('Could not keep the failed recording (id=%s): %s', id, describeError(saveErr));
      return false;
    }
  }

  async function retryFailedRecording(id: string): Promise<{ success: true; data: RecordingEntry } | { success: false; error: string }> {
    try {
      const entry = historyService.getById(id);
      if (!entry || entry.error === undefined) throw new Error('This recording is already transcribed.');
      const audioPath = entry.audioPath ? path.resolve(entry.audioPath) : '';
      if (!audioPath.startsWith(path.resolve(recordingsDir) + path.sep) || !fs.existsSync(audioPath)) {
        throw new Error('The audio of this recording is no longer available.');
      }
      const isWav = audioPath.toLowerCase().endsWith('.wav');
      const engine = (store.get('transcription.engine') as string) ?? 'local';
      if (!isWav && engine !== 'cloud') throw new Error('This recording can be retried only with the Cloud engine.');

      const file = await fs.promises.readFile(audioPath);
      const timeoutMs = Math.min(TRANSCRIPTION_TIMEOUT_MAX_MS, Math.max(TRANSCRIPTION_TIMEOUT_MIN_MS, entry.durationSeconds * 3000));
      const abort = new AbortController();
      const timeoutId = setTimeout(() => abort.abort(), timeoutMs);
      let whisper: TranscriptionResult;
      try {
        if (isWav) {
          const { samples, sampleRate } = decodeWav(file);
          whisper = await transcriptionService.transcribeFromBuffer(
            Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength), sampleRate, undefined, abort.signal,
          );
        } else {
          whisper = await transcriptionService.transcribeGroqFromCompressed(file, abort.signal);
        }
      } catch (transcribeErr) {
        if (abort.signal.aborted) throw new Error(`Transcription timed out after ${Math.round(timeoutMs / 1000)}s`);
        throw transcribeErr;
      } finally {
        clearTimeout(timeoutId);
      }

      const rawText = whisper.text;
      if (!rawText || isNoiseTag(rawText) || isNoSpeech(whisper.noSpeech)) throw new Error('No speech detected in this recording.');
      const text = await finalizeText(rawText, id, (store.get('vocabulary') as VocabularyEntry[]) ?? []);
      const aiEnabled = (store.get('dictation.aiPostProcessing') as boolean) ?? true;
      const promptLabel = aiService.getPromptLabel();
      const transcribed: RecordingEntry = {
        ...entry,
        text,
        rawText,
        wordCount: countWords(text),
        rawWordCount: countWords(rawText),
        mode: aiEnabled && promptLabel !== 'default' ? promptLabel : undefined,
        error: undefined,
      };
      historyService.add(transcribed);
      log.info(
        'Retry transcribed (id=%s chars=%d audio=%ss avgLogprob=%s model=%s)',
        id, text.length, entry.durationSeconds.toFixed(1), whisper.avgLogprob === null ? 'n/a' : whisper.avgLogprob.toFixed(3), whisper.model ?? 'local',
      );
      return { success: true, data: transcribed };
    } catch (err) {
      log.warn('Retry failed (id=%s): %s', id, describeError(err));
      return { success: false, error: formatApiError(err) };
    }
  }

  guardedIpc.handle(IPC.SETTINGS_GET, () => {
    const hotkey = store.get('hotkey') as Record<string, unknown>;
    if (hotkey && !hotkey.shortcuts && typeof hotkey.shortcut === 'string') {
      const migrated = {
        shortcuts: {
          toggleRecording: hotkey.shortcut as string,
          cancelRecording: DEFAULT_SETTINGS.hotkey.shortcuts.cancelRecording,
          pushToTalk: DEFAULT_SETTINGS.hotkey.shortcuts.pushToTalk,
          showWindow: DEFAULT_SETTINGS.hotkey.shortcuts.showWindow,
        },
        mode: hotkey.mode ?? DEFAULT_SETTINGS.hotkey.mode,
      };
      store.set('hotkey', migrated);
    }

    const shortcuts = (hotkey?.shortcuts ?? {}) as Record<string, unknown>;
    if (hotkey?.shortcuts && !shortcuts.showWindow) {
      store.set('hotkey.shortcuts.showWindow', DEFAULT_SETTINGS.hotkey.shortcuts.showWindow);
    }
    if (hotkey?.shortcuts && !shortcuts.pushToTalk) {
      store.set('hotkey.shortcuts.pushToTalk', DEFAULT_SETTINGS.hotkey.shortcuts.pushToTalk);
    }

    const dictation = store.get('dictation') as Record<string, unknown>;
    if (dictation && ('modePrompts' in dictation || 'currentMode' in dictation)) {
      const migrated = {
        aiPostProcessing: dictation.aiPostProcessing ?? DEFAULT_SETTINGS.dictation.aiPostProcessing,
        customPrompt: dictation.customPrompt ?? DEFAULT_SETTINGS.dictation.customPrompt,
        savedPrompts: dictation.savedPrompts ?? DEFAULT_SETTINGS.dictation.savedPrompts,
        selectedPromptId: dictation.selectedPromptId ?? DEFAULT_SETTINGS.dictation.selectedPromptId,
        autoPaste: dictation.autoPaste ?? DEFAULT_SETTINGS.dictation.autoPaste,
      };
      store.set('dictation', migrated);
    }

    const dictationNow = store.get('dictation') as Record<string, unknown> | undefined;
    if (dictationNow) {
      const migratedPrompt = replaceLegacyPromptTail(dictationNow.customPrompt);
      if (migratedPrompt !== null) store.set('dictation.customPrompt', migratedPrompt);
      if (Array.isArray(dictationNow.savedPrompts)) {
        let changed = false;
        const migratedPrompts = dictationNow.savedPrompts.map((prompt: unknown) => {
          const content = replaceLegacyPromptTail((prompt as { content?: unknown } | null)?.content);
          if (content === null) return prompt;
          changed = true;
          return { ...(prompt as object), content };
        });
        if (changed) store.set('dictation.savedPrompts', migratedPrompts);
      }
    }

    const vocab = store.get('vocabulary') as unknown[];
    if (Array.isArray(vocab) && vocab.length > 0 && typeof vocab[0] === 'string') {
      const migrated = (vocab as string[]).map((word, i) => ({
        id: `migrated-${i}-${Date.now()}`,
        input: word,
      }));
      store.set('vocabulary', migrated);
    }

    return toRendererSettings(store.store);
  });

  guardedIpc.handle(IPC.SETTINGS_SET, (_event, settings: SettingsPatch) => {
    const ALLOWED_KEYS = new Set<string>([
      'transcription', 'ai', 'hotkey', 'dictation', 'audio', 'vocabulary', 'widget', 'general',
    ]);

    for (const key of Object.keys(settings)) {
      if (!ALLOWED_KEYS.has(key)) {
        throw new Error(`Unknown settings key: "${key}"`);
      }
    }
    stripUnknownFields(settings);

    if (settings.transcription !== undefined) expectObject('transcription', settings.transcription);
    if (settings.ai !== undefined) expectObject('ai', settings.ai);
    if (settings.hotkey !== undefined) expectObject('hotkey', settings.hotkey);
    if (settings.dictation !== undefined) expectObject('dictation', settings.dictation);
    if (settings.dictation?.savedPrompts !== undefined) {
      expectArray('savedPrompts', settings.dictation.savedPrompts);
      if (settings.dictation.savedPrompts.length > 5) {
        throw new Error('Saved prompts limit exceeded: maximum 5 prompts');
      }
      for (const prompt of settings.dictation.savedPrompts) {
        if (typeof prompt !== 'object' || prompt === null) {
          throw new Error('Invalid saved prompt: expected object');
        }
        if (typeof prompt.id !== 'string' || typeof prompt.name !== 'string' || typeof prompt.content !== 'string') {
          throw new Error('Invalid saved prompt: "id", "name", and "content" must be strings');
        }
        if (!prompt.name.trim()) {
          throw new Error('Invalid saved prompt: "name" cannot be empty');
        }
        if (prompt.id.length > MAX_ID_LENGTH || prompt.name.length > MAX_ID_LENGTH) {
          throw new Error(`Invalid saved prompt: "id" and "name" must be at most ${MAX_ID_LENGTH} characters`);
        }
        if (prompt.content.length > 4000) {
          throw new Error('Invalid saved prompt: "content" exceeds 4000 characters');
        }
      }
    }
    if (settings.dictation?.customPrompt !== undefined) {
      if (typeof settings.dictation.customPrompt !== 'string') {
        throw new Error('Invalid value for "customPrompt": expected string');
      }
      if (settings.dictation.customPrompt.length > 4000) {
        throw new Error('Custom prompt exceeds 4000 characters');
      }
    }
    if (settings.vocabulary !== undefined) {
      expectArray('vocabulary', settings.vocabulary);
      if (settings.vocabulary.length > 500) {
        throw new Error('Vocabulary limit exceeded: maximum 500 entries');
      }
      for (const entry of settings.vocabulary) {
        if (typeof entry !== 'object' || entry === null || typeof entry.input !== 'string') {
          throw new Error('Invalid vocabulary entry: each must have "input" string');
        }
        if (typeof entry.id !== 'string' || entry.id.length > MAX_ID_LENGTH) {
          throw new Error(`Invalid vocabulary entry: "id" must be a string of at most ${MAX_ID_LENGTH} characters`);
        }
        if (!entry.input.trim()) {
          throw new Error('Invalid vocabulary entry: "input" cannot be empty');
        }
        if (entry.input.length > 200) {
          throw new Error('Invalid vocabulary entry: "input" exceeds 200 characters');
        }
        if (entry.replacement !== undefined && typeof entry.replacement !== 'string') {
          throw new Error('Invalid vocabulary entry: "replacement" must be a string');
        }
        if (typeof entry.replacement === 'string' && entry.replacement.length > 200) {
          throw new Error('Invalid vocabulary entry: "replacement" exceeds 200 characters');
        }
      }
    }
    if (settings.widget !== undefined) expectObject('widget', settings.widget);
    if (settings.general !== undefined) expectObject('general', settings.general);
    if (settings.audio !== undefined) expectObject('audio', settings.audio);

    // Fields below are persisted before they are used, so a bad value would survive into the
    // next launch (a non-string shortcut makes HotkeyService.start throw inside app 'ready').
    if (settings.hotkey?.shortcuts !== undefined) {
      expectObject('hotkey.shortcuts', settings.hotkey.shortcuts);
      for (const [action, shortcut] of Object.entries(settings.hotkey.shortcuts)) {
        if (!(action in DEFAULT_SETTINGS.hotkey.shortcuts)) {
          throw new Error(`Unknown shortcut action: "${action}"`);
        }
        if (typeof shortcut !== 'string' || shortcut.length > 100) {
          throw new Error(`Invalid shortcut for "${action}": expected string`);
        }
      }
    }
    if (settings.hotkey?.mode !== undefined) expectOneOf('hotkey.mode', settings.hotkey.mode, HOTKEY_MODES);
    const transcription = settings.transcription;
    if (transcription?.engine !== undefined) expectOneOf('transcription.engine', transcription.engine, TRANSCRIPTION_ENGINES);
    for (const field of ['localModelSize', 'language', 'preferredCloudLanguage'] as const) {
      if (transcription?.[field] !== undefined) expectString(`transcription.${field}`, transcription[field], 100);
    }
    const ai = settings.ai;
    if (ai?.provider !== undefined) expectOneOf('ai.provider', ai.provider, AI_PROVIDERS);
    for (const field of ['openaiModel', 'anthropicModel'] as const) {
      if (ai?.[field] !== undefined) expectString(`ai.${field}`, ai[field], 100);
    }
    const dictation = settings.dictation;
    for (const field of ['aiPostProcessing', 'autoPaste'] as const) {
      if (dictation?.[field] !== undefined) expectBoolean(`dictation.${field}`, dictation[field]);
    }
    if (dictation?.selectedPromptId !== undefined) expectString('dictation.selectedPromptId', dictation.selectedPromptId, 100);
    const audio = settings.audio;
    for (const field of ['soundEnabled', 'callMode', 'muteOthersWhileRecording'] as const) {
      if (audio?.[field] !== undefined) expectBoolean(`audio.${field}`, audio[field]);
    }
    if (audio?.deviceLabel !== undefined) expectString('audio.deviceLabel', audio.deviceLabel, 200);
    if (settings.widget?.activeWidget !== undefined) expectOneOf('widget.activeWidget', settings.widget.activeWidget, WIDGET_TYPES);
    const general = settings.general;
    if (general?.overlayPosition !== undefined) expectOneOf('general.overlayPosition', general.overlayPosition, OVERLAY_POSITIONS);
    for (const field of ['autoStart', 'minimizeToTray', 'firstRunComplete', 'widgetTooltipShown', 'diagnosticLogging'] as const) {
      if (general?.[field] !== undefined) expectBoolean(`general.${field}`, general[field]);
    }
    if (settings.ai?.temperature !== undefined) {
      const t = settings.ai.temperature;
      if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) {
        throw new Error('Invalid value for "ai.temperature": expected number between 0 and 2');
      }
    }
    if (settings.audio?.deviceId !== undefined) expectString('audio.deviceId', settings.audio.deviceId, 500);
    if (settings.widget) {
      for (const axis of ['x', 'y'] as const) {
        const v = settings.widget[axis];
        if (v === undefined) continue;
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`Invalid value for "widget.${axis}": expected finite number`);
        }
        settings.widget[axis] = Math.round(v);
      }
    }

    stripApiKeyFields(settings);
    for (const [key, value] of Object.entries(settings)) {
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        store.set(key, { ...(store.get(key) as object), ...value });
      } else {
        store.set(key, value);
      }
    }
    const rendererSettings = broadcastSettings(store);

    if (settings.hotkey) {
      const hotkey = store.get('hotkey');
      hotkeyService.updateShortcuts(hotkey.shortcuts);
      hotkeyService.setMode(hotkey.mode);
    }

    if (settings.widget) {
      const overlayWindow = getOverlayWindow();
      if (overlayWindow) {
        const widget = store.get('widget');
        const [w, h] = getOverlaySize(widget.activeWidget);

        const { x, y } = overlayWindow.getBounds();
        const clamped = clampToVisibleArea(x, y, w, h);
        const wasHidden = !overlayWindow.isVisible();
        overlayWindow.setBounds({ x: clamped.x, y: clamped.y, width: w, height: h });

        if (widget.activeWidget === 'maxi') {
          if (getCurrentState() === 'idle') overlayWindow.hide();
        } else if (wasHidden) {
          // Show invisible first so the renderer can re-render, then fade in
          overlayWindow.setOpacity(0);
          overlayWindow.show();
          setTimeout(() => { if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.setOpacity(1); }, 120);
        }
      }
    }

    if (settings.general?.autoStart !== undefined) {
      onAutoStartChanged(store.get('general.autoStart') as boolean);
    }

    if (settings.general?.diagnosticLogging !== undefined) {
      setDiagnosticLogging(store.get('general.diagnosticLogging') === true);
    }

    if (settings.audio?.soundEnabled !== undefined) {
      onAudioCuesChanged(store.get('audio.soundEnabled') as boolean);
    }

    return rendererSettings;
  });

  guardedIpc.handle(IPC.TRANSCRIPTION_CHECK_READY, () => {
    const engine = (store.get('transcription.engine') as string) ?? 'local';
    let readyError: string | undefined;
    let errorType: 'missing-api-key' | 'model-not-downloaded' | 'no-internet' | undefined;
    if (engine === 'cloud') {
      if (!net.isOnline()) {
        readyError = 'No internet connection. Switch to local engine or check your connection.';
        errorType = 'no-internet';
      } else {
        const groqKey = getApiKey(store, 'transcription.groqApiKey');
        if (!groqKey) {
          readyError = 'Groq API key is not configured.';
          errorType = 'missing-api-key';
        }
      }
    } else {
      if (!transcriptionService.isModelDownloaded()) {
        readyError = 'Transcription model is not downloaded.';
        errorType = 'model-not-downloaded';
      }
    }
    if (readyError) {
      broadcastState('error');
      hotkeyService.notifyRecordingStopped();
      // Send error message to overlay so MaxiWidget can display it
      const overlay = getOverlayWindow();
      if (overlay) overlay.webContents.send(IPC.TRANSCRIPTION_ERROR, readyError);
      scheduleIdle(2500);
      return { ready: false, error: readyError, errorType };
    }
    return { ready: true };
  });

  async function transcribeBuffer(event: IpcMainInvokeEvent, audioBuffer: ArrayBuffer, sampleRate: number, recordingId?: string, compressedAudio?: ArrayBuffer, compressedIsPartial?: boolean): Promise<void> {
    // Validate before any work: a bad id used to be caught only after the text had already
    // been pasted, and a non-positive sampleRate turns every duration into Infinity.
    let entryId: string;
    try {
      entryId = sanitizeId(recordingId ?? Date.now().toString());
      if (!Number.isFinite(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
        throw new Error(`Invalid sampleRate: ${String(sampleRate)}`);
      }
      if (!types.isArrayBuffer(audioBuffer) || audioBuffer.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) {
        throw new Error('Invalid audio buffer');
      }
      if (audioBuffer.byteLength / Float32Array.BYTES_PER_ELEMENT / sampleRate > MAX_RECORDING_SECONDS) {
        throw new Error('Recording is longer than 60 minutes and cannot be transcribed.');
      }
      if (compressedAudio != null && (!types.isArrayBuffer(compressedAudio) || compressedAudio.byteLength > MAX_COMPRESSED_AUDIO_BYTES)) {
        throw new Error('Invalid compressed audio');
      }
      if (compressedIsPartial != null && typeof compressedIsPartial !== 'boolean') {
        throw new Error('Invalid compressed audio flag');
      }
    } catch (argErr) {
      log.warn('Transcription request rejected: %s', describeError(argErr));
      setTranscriptionState('error', 1500);
      event.sender.send(IPC.TRANSCRIPTION_ERROR, formatApiError(argErr));
      return;
    }

    const engine = (store.get('transcription.engine') as string) ?? 'local';
    const language = (store.get('transcription.language') as string) ?? 'auto';
    const aiEnabled = (store.get('dictation.aiPostProcessing') as boolean) ?? true;
    const aiProvider = (store.get('ai.provider') as string) ?? 'openai';
    Sentry.setTag('transcription.engine', engine);
    Sentry.setTag('transcription.language', language);
    Sentry.setTag('ai.enabled', String(aiEnabled));
    Sentry.setTag('ai.provider', aiEnabled ? aiProvider : 'none');

    // Silence detection: skip transcription if audio is below speech threshold.
    // Prevents Whisper hallucinations like [muzyka], [music], [cisza] on silence.
    const samples = new Float32Array(audioBuffer);
    if (samples.length === 0) {
      log.warn('Empty audio buffer received — skipping transcription');
      const emptyMsg = 'Recording was empty. No audio captured, try again.';
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC.NOTIFICATION_ERROR, emptyMsg);
      }
      notifyOverlayError(emptyMsg);
      setTranscriptionState('error', 2500);
      return;
    }
    const metrics = measureSpeech(samples, sampleRate);
    if (metrics.speechSeconds < MIN_SPEECH_SECONDS) {
      if (metrics.durationSeconds < ACCIDENTAL_TAP_SECONDS) {
        log.info(
          'Recording of %ss without speech discarded as an accidental tap (id=%s rms=%s peak=%s)',
          metrics.durationSeconds.toFixed(2), entryId, metrics.rms.toFixed(4), metrics.peak.toFixed(3),
        );
        setTranscriptionState('idle');
        return;
      }
      log.info(
        'Audio below speech threshold (id=%s rms=%s peak=%s speech=%ss of %ss thr=%s) — skipping transcription',
        entryId, metrics.rms.toFixed(4), metrics.peak.toFixed(3), metrics.speechSeconds.toFixed(2), metrics.durationSeconds.toFixed(1),
        metrics.speechThreshold.toFixed(4),
      );
      const quietMsg = 'Audio too quiet, nothing to transcribe. Check your microphone.';
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC.NOTIFICATION_ERROR, quietMsg);
      }
      notifyOverlayError(quietMsg);
      setTranscriptionState('error', 2500);
      return;
    }

    setTranscriptionState('transcribing');
    aiService.warmup().catch((err) => { log.warn('AI warmup failed:', err); });
    let sentAs = 'nothing yet';
    let retryPayload: RetryPayload | null = null;
    try {
      // Adaptive timeout: max(30s, audioDuration * 3), capped at 120s
      const audioDurationSec = samples.length / sampleRate;
      const adaptiveTimeout = Math.min(
        TRANSCRIPTION_TIMEOUT_MAX_MS,
        Math.max(TRANSCRIPTION_TIMEOUT_MIN_MS, audioDurationSec * 3000),
      );

      const emptyTailWindow = hasEmptyTailWindow(metrics);
      const hasWebm = engine === 'cloud' && (compressedAudio?.byteLength ?? 0) > 0;
      let whisperInput: ArrayBuffer | Buffer = audioBuffer;
      let whisperCompressed = compressedAudio;
      if (!emptyTailWindow && hasWebm && compressedIsPartial === true) {
        const wavBytes = samples.length * WAV_BYTES_PER_SAMPLE;
        if (wavBytes > MAX_CLOUD_WAV_BYTES) {
          log.warn(
            'Mic was reacquired during recording (id=%s) but WAV would be %s MB, sending the WebM that starts after the swap',
            entryId, (wavBytes / (1024 * 1024)).toFixed(1),
          );
        } else {
          whisperCompressed = undefined;
          log.info('Mic was reacquired during recording (id=%s), sending WAV so the audio before the swap is kept', entryId);
        }
      }
      if (emptyTailWindow) {
        const kept = cutTrailingSilence(samples, sampleRate, metrics);
        const wavBytes = kept.length * WAV_BYTES_PER_SAMPLE;
        if (hasWebm && wavBytes > MAX_CLOUD_WAV_BYTES) {
          log.warn(
            'Trailing silence %ss after %ss of audio (id=%s) kept: WAV would be %s MB, sending the uncut WebM',
            metrics.trailingSilenceSeconds.toFixed(1), metrics.durationSeconds.toFixed(1), entryId, (wavBytes / (1024 * 1024)).toFixed(1),
          );
        } else {
          whisperInput = Buffer.from(kept.buffer, kept.byteOffset, kept.byteLength);
          whisperCompressed = undefined;
          if (hasWebm) {
            log.info(
              'Trailing silence %ss after %ss of audio (id=%s) — cut to %ss, sending WAV instead of WebM',
              metrics.trailingSilenceSeconds.toFixed(1), metrics.durationSeconds.toFixed(1), entryId, (kept.length / sampleRate).toFixed(1),
            );
          }
        }
      }

      sentAs = hasWebm && whisperCompressed
        ? `webm ${(whisperCompressed.byteLength / (1024 * 1024)).toFixed(1)} MB`
        : `pcm ${(whisperInput.byteLength / (1024 * 1024)).toFixed(1)} MB`;

      retryPayload = { pcm: whisperInput, compressed: hasWebm ? whisperCompressed : undefined };
      const abort = new AbortController();
      const timeoutId = setTimeout(() => abort.abort(), adaptiveTimeout);
      let whisper: TranscriptionResult;
      try {
        whisper = await transcriptionService.transcribeFromBuffer(
          whisperInput, sampleRate, whisperCompressed, abort.signal,
        );
      } catch (transcribeErr) {
        if (abort.signal.aborted) throw new Error(`Transcription timed out after ${Math.round(adaptiveTimeout / 1000)}s`);
        throw transcribeErr;
      } finally {
        clearTimeout(timeoutId);
      }
      retryPayload = null;
      const { text: rawText, avgLogprob, noSpeech } = whisper;

      const vocabEntries = (store.get('vocabulary') as VocabularyEntry[]) ?? [];
      const silent = !!rawText && isNoSpeech(noSpeech);
      const lowConfidence = !silent && !!rawText && isLowConfidence(rawText, avgLogprob);
      const vocabularyHit = lowConfidence && selectTriggeredEntries(rawText, vocabEntries).length > 0;
      if (vocabularyHit) {
        log.info(
          'Low-confidence transcript kept — vocabulary hit (id=%s avgLogprob=%s): "%s"',
          entryId, avgLogprob === null ? 'n/a' : avgLogprob.toFixed(3), dictatedText(rawText),
        );
      }
      if (lowConfidence && !vocabularyHit) {
        log.warn(
          'Low-confidence transcript rejected (id=%s avgLogprob=%s speech=%ss longestRun=%ss noSpeech=%s): "%s"',
          entryId, avgLogprob === null ? 'n/a' : avgLogprob.toFixed(3),
          metrics.speechSeconds.toFixed(2), metrics.longestSpeechRunSeconds.toFixed(2), formatNoSpeech(noSpeech), dictatedText(rawText),
        );
        const unclearMsg = `Speech was too unclear to transcribe reliably. Rejected: "${rawText}"`;
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send(IPC.NOTIFICATION_ERROR, unclearMsg);
        }
        notifyOverlayError(unclearMsg);
        setTranscriptionState('error', 2500);
        return;
      }

      const creditsLike = !!rawText && isCreditsOnly(rawText);
      if (creditsLike && !silent && metrics.speechSeconds >= CREDITS_MAX_SPEECH_SECONDS) {
        log.info('Credits-like transcript kept (id=%s speech=%ss): "%s"', entryId, metrics.speechSeconds.toFixed(2), dictatedText(rawText));
      }
      if (!rawText || isNoiseTag(rawText) || silent || (creditsLike && metrics.speechSeconds < CREDITS_MAX_SPEECH_SECONDS)) {
        log.info(
          'Whisper returned empty or hallucinated text: "%s" (id=%s speech=%ss longestRun=%ss noSpeech=%s) — skipping',
          dictatedText(rawText ?? ''), entryId, metrics.speechSeconds.toFixed(2), metrics.longestSpeechRunSeconds.toFixed(2), formatNoSpeech(noSpeech),
        );
        if (creditsLike || (silent && !isNoiseTag(rawText))) {
          setTranscriptionState('idle');
          return;
        }
        const noSpeechMsg = 'No speech detected. The recording contained only silence or background noise.';
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send(IPC.NOTIFICATION_ERROR, noSpeechMsg);
        }
        notifyOverlayError(noSpeechMsg);
        setTranscriptionState('error', 2500);
        return;
      }

      setTranscriptionState('processing');
      const text = await finalizeText(rawText, entryId, vocabEntries);

      // Capture the focused window FIRST — before any Electron UI operations
      // (broadcastState, clipboard, scheduleIdle) that may shift OS focus.
      const autoPaste = (store.get('dictation.autoPaste') as boolean) ?? true;
      if (autoPaste) {
        await pasteService.captureTarget();
      } else {
        pasteService.clearTarget();
      }
      const appName = pasteService.getAppName() ?? undefined;

      const overlay = getOverlayWindow();
      if (overlay) overlay.webContents.send(IPC.TRANSCRIPTION_RESULT, { text, appName });
      setTranscriptionState('done', DONE_STATE_MS);
      // words/s of the raw transcript vs audio length: normal dictation lands around 1.6–2.0,
      // a value well below ~1.3 on a long recording means Whisper dropped part of the speech.
      const rawWords = countWords(rawText);
      log.info(
        'Transcription done. id=%s autoPaste=%s, chars=%d, audio=%ss, speech=%ss, longestRun=%ss, trailingSilence=%ss, rawWords=%d, wps=%s, avgLogprob=%s, noSpeech=%s, thr=%s, model=%s',
        entryId, autoPaste, text.length, audioDurationSec.toFixed(1), metrics.speechSeconds.toFixed(1), metrics.longestSpeechRunSeconds.toFixed(2),
        metrics.trailingSilenceSeconds.toFixed(1), rawWords, (rawWords / audioDurationSec).toFixed(2),
        avgLogprob === null ? 'n/a' : avgLogprob.toFixed(3), formatNoSpeech(noSpeech), metrics.speechThreshold.toFixed(4),
        whisper.model ?? 'local',
      );

      const clipboardOk = await writeClipboardVerified(textForPasteTarget(text, pasteService.getTargetWindowClass()));

      if (!clipboardOk) {
        log.warn('Clipboard write not confirmed after %d attempts — skipping auto-paste', CLIPBOARD_WRITE_ATTEMPTS);
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send(IPC.NOTIFICATION_ERROR, 'Could not place the text in the clipboard. Copy it from History.');
        }
      } else if (autoPaste && pasteService.hasTarget()) {
        try {
          await pasteService.simulatePaste();
        } catch (pasteErr) {
          log.warn('Paste failed:', pasteErr);
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send(IPC.NOTIFICATION_ERROR, 'Auto-paste failed. Text is in your clipboard, use Ctrl+V.');
          }
        }
      } else if (autoPaste) {
        log.info('No paste target captured — text is in clipboard');
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents.send(IPC.NOTIFICATION_ERROR, 'Could not detect the target window. Text copied to clipboard, use Ctrl+V.');
        }
      }

      const durationSeconds = samples.length / sampleRate;
      const wordCount = countWords(text);
      const rawWordCount = rawWords;
      const promptLabel = aiService.getPromptLabel();
      const entry: RecordingEntry = {
        id: entryId,
        date: new Date().toISOString(),
        text,
        rawText,
        wordCount,
        rawWordCount,
        durationSeconds,
        appName,
        mode: aiEnabled && promptLabel !== 'default' ? promptLabel : undefined,
      };
      try {
        historyService.add(entry);
      } catch (dbErr) {
        log.error('Failed to save recording to history DB:', dbErr);
      }

      event.sender.send(IPC.TRANSCRIPTION_RESULT, { id: entryId, text, appName, durationSeconds });
    } catch (err) {
      log.warn(
        'Dictation failed (id=%s engine=%s audio=%ss sent=%s): %s',
        entryId, engine, metrics.durationSeconds.toFixed(1), sentAs, describeError(err),
      );
      const saved = retryPayload !== null
        && await saveFailedRecording(entryId, retryPayload, sampleRate, metrics.durationSeconds, failureReason(err));
      const msg = saved ? withSavedNote(formatApiError(err)) : formatApiError(err);
      setTranscriptionState('error', 1500);
      event.sender.send(IPC.TRANSCRIPTION_ERROR, msg);
      const overlay = getOverlayWindow();
      if (overlay) overlay.webContents.send(IPC.TRANSCRIPTION_ERROR, msg);
    }
  }

  // A recording stopped while the previous one is still transcribing used to be rejected,
  // which dropped the audio with no history row and no visible error.
  guardedIpc.handle(IPC.TRANSCRIPTION_START_BUFFER, (event, audioBuffer: ArrayBuffer, sampleRate: number, recordingId?: string, compressedAudio?: ArrayBuffer, compressedIsPartial?: boolean) => {
    const run = transcriptionQueue.then(() => transcribeBuffer(event, audioBuffer, sampleRate, recordingId, compressedAudio, compressedIsPartial));
    transcriptionQueue = run.catch(() => undefined);
    return run;
  });

  guardedIpc.handle(IPC.AUDIO_SAVE, async (_event, id: string, audioBuffer: ArrayBuffer) => {
    const safeId = sanitizeId(id);
    if (!types.isArrayBuffer(audioBuffer) || audioBuffer.byteLength > MAX_COMPRESSED_AUDIO_BYTES) {
      throw new Error('Invalid audio buffer');
    }
    const filePath = path.join(recordingsDir, `${safeId}.webm`);
    await fs.promises.writeFile(filePath, Buffer.from(audioBuffer));
    historyService.updateAudioPath(safeId, filePath);
    return filePath;
  });

  guardedIpc.handle(IPC.HISTORY_GET_STATS, () =>
    wrapHandler('HISTORY_GET_STATS', () => ({ data: historyService.getStats() }), { data: null }),
  );

  guardedIpc.handle(IPC.HISTORY_GET_COUNT, () =>
    wrapHandler('HISTORY_GET_COUNT', () => ({ count: historyService.getCount() }), { count: 0 }),
  );

  guardedIpc.handle(IPC.HISTORY_GET_ALL, (_event, limit?: number, offset?: number) => {
    // A negative LIMIT means "no limit" to SQLite; non-integers fail at bind time.
    const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit as number, 1), 1000) : 50;
    const safeOffset = Number.isInteger(offset) ? Math.max(offset as number, 0) : 0;
    return wrapHandler('HISTORY_GET_ALL', () => ({ data: historyService.getAll(safeLimit, safeOffset) }), { data: [] });
  });

  guardedIpc.handle(IPC.HISTORY_DELETE, (_event, id: string) => {
    if (!id || typeof id !== 'string' || id.length > MAX_ID_LENGTH) {
      return { success: false, error: 'Invalid recording ID' };
    }
    return wrapHandler('HISTORY_DELETE', () => historyService.delete(id));
  });

  guardedIpc.handle(IPC.HISTORY_RETRY, (_event, id: string) => {
    if (!id || typeof id !== 'string' || id.length > MAX_ID_LENGTH) {
      return { success: false, error: 'Invalid recording ID' };
    }
    const run = transcriptionQueue.then(() => retryFailedRecording(id));
    transcriptionQueue = run.catch(() => undefined);
    return run;
  });

  guardedIpc.handle(IPC.HISTORY_SEARCH, (_event, query: string) =>
    wrapHandler(
      'HISTORY_SEARCH',
      () => ({ data: typeof query === 'string' ? historyService.search(query) : historyService.getAll() }),
      { data: [] },
    ),
  );

  guardedIpc.handle(IPC.HISTORY_CLEAR_ALL, () =>
    wrapHandler('HISTORY_CLEAR_ALL', () => historyService.clearAll()),
  );

  guardedIpc.handle(IPC.HISTORY_MIGRATE, (_event, entries: unknown) => {
    if (!Array.isArray(entries) || entries.length > MAX_MIGRATED_ENTRIES) {
      return { success: false, error: `Expected an array of at most ${MAX_MIGRATED_ENTRIES} entries` };
    }
    return wrapHandler('HISTORY_MIGRATE', () => {
      let added = 0;
      let skipped = 0;
      for (const entry of entries) {
        try {
          const e = entry as Record<string, unknown>;
          if (typeof e.id !== 'string' || typeof e.date !== 'string' || typeof e.text !== 'string') {
            throw new Error('entry must have string "id", "date" and "text"');
          }
          if (e.id.length > MAX_ID_LENGTH || e.text.length > MAX_ENTRY_TEXT_LENGTH) {
            throw new Error('entry "id" or "text" is too long');
          }
          const wordCount = typeof e.wordCount === 'number' ? e.wordCount : countWords(e.text);
          const migrated: RecordingEntry = {
            id: e.id,
            date: e.date,
            text: e.text,
            rawText: typeof e.rawText === 'string' ? e.rawText : e.text,
            wordCount,
            rawWordCount: typeof e.rawWordCount === 'number' ? e.rawWordCount : wordCount,
            durationSeconds: typeof e.durationSeconds === 'number' ? e.durationSeconds : 0,
            appName: typeof e.appName === 'string' ? e.appName : undefined,
            audioPath: typeof e.audioPath === 'string' ? e.audioPath : undefined,
            mode: typeof e.mode === 'string' ? e.mode : undefined,
          };
          historyService.add(migrated);
          added++;
        } catch (entryErr) {
          log.warn('HISTORY_MIGRATE skipped invalid entry:', entryErr);
          skipped++;
        }
      }
      return { added, skipped };
    });
  });

  guardedIpc.handle(IPC.AI_GET_OPENAI_MODELS, () =>
    wrapHandler('AI_GET_OPENAI_MODELS', async () => ({ models: await aiService.getOpenAIModels() }), { models: [] }),
  );

  guardedIpc.handle(IPC.AI_ENHANCE_PROMPT, (_event, rawPrompt: string) =>
    wrapHandler('AI_ENHANCE_PROMPT', async () => {
      expectString('prompt', rawPrompt, MAX_PROMPT_LENGTH);
      return { result: await aiService.enhancePrompt(rawPrompt) };
    }),
  );

  guardedIpc.handle(IPC.AI_GENERATE_PROMPT_NAME, (_event, promptContent: string) =>
    wrapHandler('AI_GENERATE_PROMPT_NAME', async () => {
      expectString('prompt', promptContent, MAX_PROMPT_LENGTH);
      return { name: await aiService.generatePromptName(promptContent) };
    }),
  );

  guardedIpc.on(IPC.APP_OPEN_MODELS_FOLDER, () => {
    shell.openPath(transcriptionService.getModelsCacheDir());
  });

  guardedIpc.handle(IPC.MODEL_STATUS, () => {
    return { downloaded: transcriptionService.isModelDownloaded() };
  });

  guardedIpc.handle(IPC.MODEL_ALL_DOWNLOADED, () => {
    return transcriptionService.getDownloadedModels();
  });

  guardedIpc.handle(IPC.MODEL_DOWNLOAD, async (event) => {
    try {
      await transcriptionService.downloadModel((pct) => {
        event.sender.send(IPC.MODEL_DOWNLOAD_PROGRESS, pct);
      });
      event.sender.send(IPC.MODEL_DOWNLOAD_DONE);
    } catch (err) {
      // AbortError = user cancelled — not an error worth showing
      const isAbort = err instanceof Error && err.name === 'AbortError';
      if (!isAbort) {
        event.sender.send(IPC.MODEL_DOWNLOAD_ERROR, err instanceof Error ? err.message : String(err));
      }
    }
  });

  guardedIpc.on(IPC.MODEL_DOWNLOAD_CANCEL, () => {
    transcriptionService.cancelDownload();
  });

  let dragInterval: ReturnType<typeof setInterval> | null = null;
  let dragOffset = { x: 0, y: 0 };
  let dragPos: { x: number; y: number } | null = null;
  let cancelGlobalMouseUp: (() => void) | null = null;

  function stopDrag() {
    if (dragInterval) { clearInterval(dragInterval); dragInterval = null; }
    if (cancelGlobalMouseUp) { cancelGlobalMouseUp(); cancelGlobalMouseUp = null; }
    const overlay = getOverlayWindow();
    if (overlay) {
      const { x, y } = dragPos ?? overlay.getBounds();
      const [width, height] = activeOverlaySize(store);
      const clamped = clampToVisibleArea(x, y, width, height);
      placeOverlay(overlay, store, clamped.x, clamped.y);
      store.set('widget.x', clamped.x);
      store.set('widget.y', clamped.y);
    }
    dragPos = null;
  }

  guardedIpc.on(IPC.WIDGET_DRAG_START, (_event, offsetX: number, offsetY: number) => {
    stopDrag(); // clear any previous drag that didn't end cleanly

    // setBounds throws on non-integer arguments, and here it would do so every 16 ms
    // inside a timer; fractional offsets show up under display scaling.
    if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
      log.warn('WIDGET_DRAG_START: ignoring invalid offsets (%s, %s)', offsetX, offsetY);
      return;
    }
    dragOffset = { x: Math.round(offsetX), y: Math.round(offsetY) };
    dragInterval = setInterval(() => {
      const overlay = getOverlayWindow();
      if (!overlay) return;
      const cursor = screen.getCursorScreenPoint();
      dragPos = { x: cursor.x - dragOffset.x, y: cursor.y - dragOffset.y };
      placeOverlay(overlay, store, dragPos.x, dragPos.y);
    }, 16);

    // Fallback: if mouseup fires outside the overlay window (renderer never sees it),
    // uiohook catches it globally and stops the drag.
    cancelGlobalMouseUp = hotkeyService.onGlobalMouseUp(stopDrag);
  });

  guardedIpc.on(IPC.WIDGET_DRAG_END, stopDrag);

  guardedIpc.handle(IPC.UPDATE_CHECK, () => updateService.checkForUpdates(true));
  guardedIpc.handle(IPC.UPDATE_GET_INFO, () => updateService.getUpdateInfo());
  guardedIpc.handle(IPC.UPDATE_INSTALL, () => updateService.quitAndInstall());

  guardedIpc.handle(IPC.API_KEY_SAVE, async (_event, provider: ApiKeyProvider, apiKey: string) => {
    expectOneOf('provider', provider, API_KEY_PROVIDERS);
    if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 500) {
      return { valid: false, error: 'No API key provided' };
    }
    const key = apiKey.trim();
    const result = await validateApiKey(provider, key);
    if (result.valid) {
      setApiKey(store, provider, key);
      broadcastSettings(store);
    }
    return result;
  });

  guardedIpc.handle(IPC.API_KEY_DELETE, (_event, provider: ApiKeyProvider) => {
    expectOneOf('provider', provider, API_KEY_PROVIDERS);
    deleteApiKey(store, provider);
    broadcastSettings(store);
  });

  guardedIpc.on(IPC.SHELL_OPEN_EXTERNAL, (_event, url: string) => {
    if (typeof url === 'string' && url.startsWith('ms-settings:')) {
      shell.openExternal(url);
      return;
    }
    const allowed = ['console.groq.com', 'groq.com', 'github.com'];
    try {
      // Host alone is not enough: file://github.com/share/x.exe has an allowed hostname
      // and would resolve to a UNC path.
      const { protocol, hostname } = new URL(url);
      if (protocol === 'https:' && allowed.some((d) => hostname === d || hostname.endsWith('.' + d))) {
        shell.openExternal(url);
      } else {
        logger.warn('SHELL_OPEN_EXTERNAL: blocked URL "%s"', url);
      }
    } catch (err) { logger.warn('SHELL_OPEN_EXTERNAL: invalid URL "%s":', url, err); }
  });
}
