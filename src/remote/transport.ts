import { abortSignal, check, integer, nonempty, object } from '../errors.js';
import { base, checked, readJSON } from '../http.js';
import type { ClientOptions, Page, PageOptions, RequestOptions, WireObject } from './types.js';

export function pathOf(id: string, ...rest: string[]): string {
  return '/v1/sessions/' + [id, ...rest].map(segment).join('/');
}
export function segment(value: string): string {
  check(nonempty(value) && value !== '.' && value !== '..', 'Expected a path identifier');
  return encodeURIComponent(value);
}

export class Transport {
  private readonly root: string;
  private readonly headers: Headers;
  private readonly fetcher: typeof fetch;
  readonly timeoutMs: number;
  constructor(options: ClientOptions = {}) {
    this.root = base(options.baseUrl ?? 'http://127.0.0.1:6767');
    this.headers = new Headers(options.headers);
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30000;
    integer(this.timeoutMs, 'timeoutMs', 1, 2147483647);
  }

  async request(
    path: string,
    options: RequestOptions,
    method = 'GET',
    body?: object,
    query?: object,
    stream = false,
  ) {
    const url = new URL(this.root + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    const headers = new Headers(this.headers);
    headers.set('accept', stream ? 'text/event-stream' : 'application/json');
    const signal = abortSignal({
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? (stream ? undefined : this.timeoutMs),
    });
    signal.throwIfAborted();
    let data: RequestInit['body'];
    if (body instanceof FormData) {
      headers.delete('content-type');
      data = body;
    } else if (body !== undefined) {
      data = JSON.stringify(body);
      headers.set('content-type', 'application/json');
    }
    return checked(await this.fetcher(url, { method, headers, body: data, signal, redirect: 'error' }));
  }

  async json(
    path: string,
    options: RequestOptions = {},
    method = 'GET',
    body?: object,
    query?: object,
  ): Promise<WireObject> {
    return readJSON(await this.request(path, options, method, body, query));
  }

  async page<T extends WireObject>(
    path: string,
    query: PageOptions,
    options: RequestOptions,
    parse: (x: WireObject) => T,
  ): Promise<Page<T>> {
    if (query.limit !== undefined) {
      integer(query.limit, 'limit', 1, 1000);
    }
    check(query.before === undefined || query.after === undefined, 'Choose either before or after');
    const page = await this.json(path, options, 'GET', undefined, query);
    check(
      Array.isArray(page.data) && typeof page.has_more === 'boolean',
      'Expected a paginated list',
      'PROTOCOL',
    );
    const data = page.data.map((item) => {
      check(object(item) && nonempty(item.id), 'Missing item ID', 'PROTOCOL');
      return parse(item);
    });
    const first = page.first_id ?? data[0]?.id ?? null;
    const last = page.last_id ?? data.at(-1)?.id ?? null;
    check(
      (first === null || nonempty(first)) && (last === null || nonempty(last)),
      'Invalid pagination cursor',
      'PROTOCOL',
    );
    return { ...page, object: 'list', data, has_more: page.has_more, first_id: first, last_id: last };
  }
}

export async function* paginate<T>(
  load: (cursor?: string) => Promise<Page<T>>,
  after?: string,
): AsyncGenerator<T> {
  const seen = new Set<string>();
  let cursor = after;
  while (true) {
    if (cursor) {
      seen.add(cursor);
    }
    const page = await load(cursor);
    if (page.has_more) {
      check(
        page.data.length && nonempty(page.last_id) && !seen.has(page.last_id),
        'Missing or repeated page cursor',
        'PROTOCOL',
      );
    }
    yield* page.data;
    if (!page.has_more) {
      return;
    }
    cursor = page.last_id!;
  }
}
