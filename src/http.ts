import { check, HttpError, object, OmnigentError, nonempty } from './errors.js';

export function base(url: string): string {
  const target = new URL(url);
  check(
    ['http:', 'https:'].includes(target.protocol) &&
      !target.username &&
      !target.password &&
      !target.search &&
      !target.hash,
    'Expected an HTTP(S) base URL without credentials, query or fragment',
  );
  return target.href.replace(/\/+$/u, '');
}
export function parseJSON(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new OmnigentError('PROTOCOL', 'Invalid JSON from ' + source, { cause });
  }
}
async function textBody(response: Response, limit: number): Promise<string> {
  if (!response.body) {
    return '';
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0,
    body = '';
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= limit, 'Response exceeds byte limit', 'PROTOCOL');
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export async function checked(response: Response): Promise<Response> {
  if (response.ok) {
    return response;
  }
  let body: unknown;
  try {
    const text = await textBody(response, 1024 * 1024);
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } catch {
    body = undefined;
  }
  const detail = object(body) ? (body.error ?? body.detail ?? body.message) : body;
  const message = object(detail) ? detail.message : detail;
  throw new HttpError(
    response.status,
    body,
    response.headers.get('x-request-id'),
    `HTTP ${response.status}: ${nonempty(message) ? message.slice(0, 500) : response.statusText}`,
  );
}

export async function readJSON(response: Response): Promise<Record<string, unknown>> {
  const text = await textBody(response, 32 * 1024 * 1024);
  if (!text && response.status === 204) {
    return {};
  }
  const value = parseJSON(text, 'HTTP response');
  check(object(value), 'Expected a JSON object', 'PROTOCOL');
  return value;
}

// Scan bytes before decoding so CR, CRLF and split UTF-8 code points have
// identical behavior even when a transport splits every byte into its own chunk.
export async function* lines(
  body: ReadableStream<Uint8Array>,
  maxBytes = 8 * 1024 * 1024,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let skipLF = false;
  let length = 0;
  let text = '';
  for await (const chunk of body) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (skipLF) {
        skipLF = false;
        if (byte === 10) {
          start = i + 1;
          continue;
        }
      }
      if (byte !== 10 && byte !== 13) {
        continue;
      }
      check(length + i - start <= maxBytes, 'Stream line exceeds byte limit', 'PROTOCOL');
      text += decoder.decode(chunk.subarray(start, i), { stream: true });
      yield text;
      text = '';
      length = 0;
      skipLF = byte === 13;
      start = i + 1;
    }
    length += chunk.length - start;
    check(length <= maxBytes, 'Stream line exceeds byte limit', 'PROTOCOL');
    text += decoder.decode(chunk.subarray(start), { stream: true });
  }
  text += decoder.decode();
  if (text) {
    yield text;
  }
}

export interface Frame {
  event: string;
  data: string;
}
export async function* frames(body: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  let event = '',
    data: string[] = [];
  let size = 0;
  for await (const line of lines(body)) {
    if (!line) {
      if (data.length) {
        yield { event, data: data.join('\n') };
      }
      event = '';
      data = [];
      size = 0;
      continue;
    }
    if (line[0] === ':') {
      continue;
    }
    const colon = line.indexOf(':');
    const key = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /u, '');
    if (key === 'event') {
      event = value;
    }
    if (key === 'data') {
      size += Buffer.byteLength(value) + 1;
      check(size <= 8 * 1024 * 1024, 'SSE frame exceeds byte limit', 'PROTOCOL');
      data.push(value);
    }
  }
  check(!data.length, 'Incomplete SSE frame', 'PROTOCOL');
}

export async function streamBody(
  response: Response,
  kind: 'sse' | 'lines',
): Promise<ReadableStream<Uint8Array>> {
  await checked(response);
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (kind === 'sse' && type !== 'text/event-stream') {
    await response.body?.cancel();
    throw new OmnigentError('PROTOCOL', 'Expected text/event-stream');
  }
  check(response.body, 'Expected a streaming response', 'PROTOCOL');
  return response.body;
}
