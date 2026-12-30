export type ErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'BUSY'
  | 'CONFLICT'
  | 'APPROVAL_MISMATCH'
  | 'TOOL_DENIED'
  | 'TOOL_INPUT'
  | 'LIMIT'
  | 'PROTOCOL'
  | 'HTTP'
  | 'TURN_FAILED'
  | 'CANCELLED';

export class OmnigentError extends Error {
  override name = 'OmnigentError';
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
export class HttpError extends OmnigentError {
  override name = 'HttpError';
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly requestId: string | null,
    message: string,
  ) {
    super('HTTP', message);
  }
}

export function check(
  condition: unknown,
  message: string,
  code: ErrorCode = 'INVALID_INPUT',
): asserts condition {
  if (!condition) {
    throw new OmnigentError(code, message);
  }
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function integer(
  value: unknown,
  name: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): asserts value is number {
  check(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    `${name} must be an integer from ${min} to ${max}`,
  );
}
export function abortSignal(options: { signal?: AbortSignal; timeoutMs?: number }): AbortSignal {
  const signals: AbortSignal[] = [];
  if (options.signal) {
    signals.push(options.signal);
  }
  if (options.timeoutMs !== undefined) {
    integer(options.timeoutMs, 'timeoutMs', 1, 2147483647);
    signals.push(AbortSignal.timeout(options.timeoutMs));
  }
  return AbortSignal.any(signals);
}

// Stop waiting even when a user-supplied callback ignores cancellation.
export async function interruptible<T>(task: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    if (signal.aborted) {
      cancel();
    } else {
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
  try {
    return await Promise.race([task, aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
