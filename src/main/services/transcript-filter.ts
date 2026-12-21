export interface SpeechMetrics {
  durationSeconds: number;
  speechSeconds: number;
  longestSpeechRunSeconds: number;
  trailingSilenceSeconds: number;
  rms: number;
  peak: number;
  speechThreshold: number;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  avg_logprob: number;
  no_speech_prob?: number;
}

export interface NoSpeechStats {
  min: number;
  max: number;
  mean: number;
}

export const SPEECH_FRAME_RMS = 0.02;
export const QUIET_RECORDING_SPEECH_RATIO = 0.25;
export const QUIET_NOISE_FLOOR_QUANTILE = 0.1;
export const QUIET_SPEECH_LEVEL_QUANTILE = 0.95;
export const QUIET_NOISE_FLOOR_FACTOR = 4;
export const QUIET_SPEECH_LEVEL_FACTOR = 0.2;
export const QUIET_MIN_FRAME_RMS = 0.003;
export const QUIET_MIN_RUN_FRAMES = 3;
export const MIN_SPEECH_SECONDS = 0.1;
export const CREDITS_MAX_SPEECH_SECONDS = 1.0;
export const LOW_CONFIDENCE_LOGPROB = -0.8;
export const SHORT_COMMAND_MAX_WORDS = 2;
export const SHORT_COMMAND_LOGPROB = -0.9;
export const NO_SPEECH_PROB = 0.5;
export const WHISPER_WINDOW_SECONDS = 30;
export const EMPTY_TAIL_WINDOW_SILENCE_SECONDS = 1.0;
export const TRAILING_KEEP_SECONDS = 0.35;

const FRAME_SECONDS = 0.05;

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function noSpeechStats(segments: TranscriptSegment[] | undefined): NoSpeechStats | null {
  const probs = (segments ?? []).map((s) => s.no_speech_prob).filter((p): p is number => typeof p === 'number');
  if (probs.length === 0) return null;
  return {
    min: Math.min(...probs),
    max: Math.max(...probs),
    mean: probs.reduce((a, b) => a + b, 0) / probs.length,
  };
}

export function isNoSpeech(stats: NoSpeechStats | null): boolean {
  return stats !== null && stats.min >= NO_SPEECH_PROB;
}

export function meanSegmentLogprob(segments: TranscriptSegment[] | undefined): number | null {
  if (!segments || segments.length === 0) return null;
  let weighted = 0;
  let total = 0;
  for (const s of segments) {
    const span = Math.max(s.end - s.start, 0.01);
    weighted += s.avg_logprob * span;
    total += span;
  }
  return weighted / total;
}

export function isLowConfidence(text: string, avgLogprob: number | null): boolean {
  if (avgLogprob === null) return false;
  const threshold = countWords(text) <= SHORT_COMMAND_MAX_WORDS ? SHORT_COMMAND_LOGPROB : LOW_CONFIDENCE_LOGPROB;
  return avgLogprob < threshold;
}

export function hasEmptyTailWindow(metrics: Pick<SpeechMetrics, 'durationSeconds' | 'trailingSilenceSeconds'>): boolean {
  return metrics.durationSeconds > WHISPER_WINDOW_SECONDS && metrics.trailingSilenceSeconds >= EMPTY_TAIL_WINDOW_SILENCE_SECONDS;
}

export function cutTrailingSilence(samples: Float32Array, sampleRate: number, metrics: SpeechMetrics): Float32Array {
  const keepSeconds = metrics.durationSeconds - metrics.trailingSilenceSeconds + TRAILING_KEEP_SECONDS;
  return samples.subarray(0, Math.min(samples.length, Math.round(keepSeconds * sampleRate)));
}

interface FrameScan {
  speechFrames: number;
  longestRun: number;
  lastSpeechFrame: number;
}

function scanFrames(frameRms: Float64Array, threshold: number, minRun: number): FrameScan {
  let speechFrames = 0;
  let run = 0;
  let longestRun = 0;
  let lastSpeechFrame = 0;
  for (let i = 0; i < frameRms.length; i++) {
    if (frameRms[i] > threshold) {
      run++;
      lastSpeechFrame = i + 1;
      if (run === minRun) speechFrames += minRun;
      else if (run > minRun) speechFrames++;
      if (run >= minRun && run > longestRun) longestRun = run;
    } else {
      run = 0;
    }
  }
  return { speechFrames, longestRun, lastSpeechFrame };
}

function quantile(sorted: Float64Array, q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function quietSpeechThreshold(frameRms: Float64Array): number {
  const sorted = frameRms.slice().sort();
  return Math.max(
    QUIET_MIN_FRAME_RMS,
    QUIET_NOISE_FLOOR_FACTOR * quantile(sorted, QUIET_NOISE_FLOOR_QUANTILE),
    QUIET_SPEECH_LEVEL_FACTOR * quantile(sorted, QUIET_SPEECH_LEVEL_QUANTILE),
  );
}

export function measureSpeech(samples: Float32Array, sampleRate: number): SpeechMetrics {
  const frame = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frameRms = new Float64Array(Math.floor(samples.length / frame));
  let sumSquares = 0;
  let peak = 0;
  for (let start = 0; start < samples.length; start += frame) {
    const end = Math.min(start + frame, samples.length);
    let frameSum = 0;
    for (let i = start; i < end; i++) {
      const s = samples[i];
      frameSum += s * s;
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
    }
    sumSquares += frameSum;
    if (end - start === frame) frameRms[start / frame] = Math.sqrt(frameSum / frame);
  }

  let scan = scanFrames(frameRms, SPEECH_FRAME_RMS, 1);
  let speechThreshold = SPEECH_FRAME_RMS;
  if (frameRms.length > 0 && scan.speechFrames < frameRms.length * QUIET_RECORDING_SPEECH_RATIO) {
    const quietThreshold = quietSpeechThreshold(frameRms);
    if (quietThreshold < SPEECH_FRAME_RMS) {
      const quiet = scanFrames(frameRms, quietThreshold, QUIET_MIN_RUN_FRAMES);
      scan = {
        speechFrames: Math.max(scan.speechFrames, quiet.speechFrames),
        longestRun: Math.max(scan.longestRun, quiet.longestRun),
        lastSpeechFrame: Math.max(scan.lastSpeechFrame, quiet.lastSpeechFrame),
      };
      speechThreshold = quietThreshold;
    }
  }

  return {
    durationSeconds: samples.length / sampleRate,
    speechSeconds: scan.speechFrames * FRAME_SECONDS,
    longestSpeechRunSeconds: scan.longestRun * FRAME_SECONDS,
    trailingSilenceSeconds: (samples.length - scan.lastSpeechFrame * frame) / sampleRate,
    rms: samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0,
    peak,
    speechThreshold,
  };
}

const NOISE_TAG_RE = /^\s*[[(]?(muzyka|music|cisza|silence|szum|noise|applause|oklaski|śmiech|laughter)[\])]?\s*$/iu;

const GREETING_HEADS = [
  'dzień dobry',
  'dobry wieczór',
  'do widzenia',
  'do zobaczenia',
  'miłego dnia',
  'z poważaniem',
  'pozdrawiam serdecznie',
];

const GREETING_TAILS = [...GREETING_HEADS, 'witam', 'witajcie', 'cześć', 'dziękuję', 'dzięki', 'pozdrawiam'];

const GREETINGS_ONLY = `(?:${GREETING_HEADS.join('|')})(?:[,.!…]?\\s+(?:${GREETING_TAILS.join('|')}))*`;

const CREDIT_PHRASES = [
  GREETINGS_ONLY,
  'wsz(?:elkie|ystkie) prawa zastrzeżone',
  'napisy stworzone przez społeczność amara\\.org',
  'dzięku(?:ję|jemy) za (?:oglądanie|uwagę)',
  'zdjęcia i montaż[\\p{L}\\s]{0,30}',
  'dyskusja o (?:wyborach|odpowiedzi)[\\p{L}\\s-]{0,40}',
  'www\\.[\\w.-]+(?:\\s+www\\.[\\w.-]+)*',
  'thanks? (?:you )?for watching',
  'subtitles by the amara\\.org community',
  '[\\p{L}\\s,-]{0,40}\\d{1,2}\\.\\d{2}\\.(?:19|20)\\d{2}\\s*r?',
];

const CREDITS_ONLY_RE = new RegExp(`^\\s*(?:${CREDIT_PHRASES.join('|')})[.!…]?\\s*$`, 'iu');

const TRAILING_CREDITS_RE = new RegExp(
  '(\\s*(?<![\\p{L}\\p{N}])(?:wsz(?:elkie|ystkie) prawa zastrzeżone|dyskusja o wyborach[\\p{L}\\s-]{0,30}|napisy stworzone przez społeczność amara\\.org|dzięku(?:ję|jemy) za oglądanie)[.!…]?\\s*)$',
  'iu',
);

const MIN_WORDS_BEFORE_TRAILING_CREDITS = 3;

export function isNoiseTag(text: string): boolean {
  return NOISE_TAG_RE.test(text);
}

export function isCreditsOnly(text: string): boolean {
  return CREDITS_ONLY_RE.test(text);
}

export function stripTrailingCredits(text: string): { text: string; stripped: string | null } {
  const match = TRAILING_CREDITS_RE.exec(text);
  if (!match || match.index === 0) return { text, stripped: null };
  const head = text.slice(0, match.index).trimEnd();
  if (countWords(head) < MIN_WORDS_BEFORE_TRAILING_CREDITS) return { text, stripped: null };
  return { text: head, stripped: match[1].trim() };
}
