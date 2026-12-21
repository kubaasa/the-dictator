export interface ValidationError {
  valid: false;
  error: string;
}

export function mapValidationError(err: unknown): ValidationError {
  const status = (err as { status?: number }).status;
  if (status === 401) return { valid: false, error: 'Invalid API key. Check that you copied it correctly.' };
  if (status === 403) return { valid: false, error: 'API key does not have permission. Generate a new one.' };
  return { valid: false, error: err instanceof Error ? err.message : 'Validation failed' };
}

export type RateLimitKind = 'RPD' | 'RPM' | 'ASH' | 'ASD';

export interface RateLimitInfo {
  kind: RateLimitKind | null;
  limit: number | null;
  retryAfterSeconds: number | null;
  freePlan: boolean;
}

export class RateLimitError extends Error {
  readonly status = 429;

  constructor(readonly info: RateLimitInfo, message: string) {
    super(message);
    this.name = 'RateLimitError';
  }
}

function parseWaitSeconds(message: string): number | null {
  const match = message.match(/try again in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?(?:([\d.]+)ms)?/i);
  if (!match || match.slice(1).every((part) => part === undefined)) return null;
  const [hours, minutes, seconds, millis] = match.slice(1).map((part) => Number(part ?? 0));
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

export function rateLimitInfo(err: unknown): RateLimitInfo | null {
  if (err instanceof RateLimitError) return err.info;
  const candidate = err as { status?: unknown; message?: unknown; headers?: { get?: (name: string) => string | null } } | null;
  if (candidate?.status !== 429) return null;

  const message = typeof candidate.message === 'string' ? candidate.message : '';
  const header = candidate.headers?.get?.('retry-after');
  const headerSeconds = header ? Number(header) : NaN;
  const kind = message.match(/\((RPD|RPM|ASH|ASD)\)/);
  const limit = message.match(/Limit (\d+)/);

  return {
    kind: kind ? (kind[1] as RateLimitKind) : null,
    limit: limit ? Number(limit[1]) : null,
    retryAfterSeconds: Number.isFinite(headerSeconds) && headerSeconds > 0 ? headerSeconds : parseWaitSeconds(message),
    freePlan: /Dev Tier/i.test(message),
  };
}

function formatWait(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest > 0 ? `${Math.floor(minutes / 60)} h ${rest} min` : `${Math.floor(minutes / 60)} h`;
}

export function rateLimitReason(info: RateLimitInfo): string {
  const plan = info.freePlan ? ' on the free plan' : '';
  const audioMinutes = info.limit === null ? null : Math.round(info.limit / 60);
  switch (info.kind) {
    case 'RPD':
      return info.limit === null ? 'Groq daily limit reached.' : `Groq daily limit reached (${info.limit} recordings a day${plan}).`;
    case 'RPM':
      return info.limit === null ? 'Groq per-minute limit reached.' : `Groq per-minute limit reached (${info.limit} recordings a minute${plan}).`;
    case 'ASH':
      return audioMinutes === null ? 'Groq hourly audio limit reached.' : `Groq hourly audio limit reached (${audioMinutes} min of audio an hour${plan}).`;
    case 'ASD':
      return audioMinutes === null ? 'Groq daily audio limit reached.' : `Groq daily audio limit reached (${audioMinutes} min of audio a day${plan}).`;
    default:
      return 'Groq rate limit reached.';
  }
}

export function describeRateLimit(info: RateLimitInfo): string {
  const reason = rateLimitReason(info);
  if (info.retryAfterSeconds === null) return `${reason} Try again later.`;
  const wait = formatWait(info.retryAfterSeconds);
  return info.kind === 'RPD' || info.kind === 'RPM' ? `${reason} Next one in ${wait}.` : `${reason} Try again in ${wait}.`;
}
