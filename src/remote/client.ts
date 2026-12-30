import { check, nonempty, object } from '../errors.js';
import { SessionFiles } from './files.js';
import { collect, message, openStream, send } from './stream.js';
import { paginate, pathOf, segment, Transport } from './transport.js';
import type {
  Ack,
  ClientOptions,
  CreateOptions,
  ElicitationResult,
  ForkOptions,
  Input,
  Item,
  JournalEntry,
  JournalInput,
  ListOptions,
  PageOptions,
  ReadOptions,
  Registration,
  RemoteSession,
  RequestOptions,
  SendOptions,
  ServerEvent,
  SessionInput,
  UpdateOptions,
  WireObject,
} from './types.js';

function session(row: WireObject): RemoteSession {
  check(
    nonempty(row.id) &&
      nonempty(row.agent_id) &&
      nonempty(row.status) &&
      typeof row.created_at === 'number',
    'Invalid session snapshot',
    'PROTOCOL',
  );
  return row as RemoteSession;
}
function registration(row: WireObject): Registration {
  check(nonempty(row.id) && nonempty(row.name), 'Invalid registration', 'PROTOCOL');
  return row as Registration;
}
function item(row: WireObject): Item {
  check(nonempty(row.type), 'Missing item type', 'PROTOCOL');
  return row as Item;
}
function entry(row: WireObject): JournalEntry {
  check(
    nonempty(row.id) && nonempty(row.kind) && typeof row.position === 'number' && object(row.content),
    'Invalid journal entry',
    'PROTOCOL',
  );
  return row as JournalEntry;
}
function ack(row: WireObject): Ack {
  check(typeof row.queued === 'boolean', 'Invalid acknowledgement', 'PROTOCOL');
  return row as Ack;
}
export class Sessions {
  readonly files: SessionFiles;
  private readonly running = new Set<string>();
  constructor(private readonly http: Transport) {
    this.files = new SessionFiles(http);
  }

  async create(body: CreateOptions, options: RequestOptions = {}) {
    check(nonempty(body.agent_id), 'Expected a registered ID');
    return session(await this.http.json('/v1/sessions', options, 'POST', body));
  }
  async uploadBundle(
    bundle: Blob,
    metadata: Omit<CreateOptions, 'agent_id'> = {},
    options: RequestOptions = {},
  ) {
    const form = new FormData();
    form.append('metadata', JSON.stringify(metadata));
    form.append('bundle', bundle, 'bundle.tar.gz');
    const row = await this.http.json('/v1/sessions', options, 'POST', form);
    check(nonempty(row.session_id), 'Missing session ID', 'PROTOCOL');
    return this.get(row.session_id, options);
  }
  async get(id: string, options: ReadOptions = {}) {
    const { signal, timeoutMs, ...query } = options;
    return session(await this.http.json(pathOf(id), { signal, timeoutMs }, 'GET', undefined, query));
  }
  async update(id: string, changes: UpdateOptions, options: RequestOptions = {}) {
    return session(await this.http.json(pathOf(id), options, 'PATCH', changes));
  }
  async fork(id: string, body: ForkOptions = {}, options: RequestOptions = {}) {
    return session(await this.http.json(pathOf(id, 'fork'), options, 'POST', body));
  }
  async delete(id: string, options: RequestOptions = {}): Promise<void> {
    const response = await this.http.request(pathOf(id), options, 'DELETE');
    await response.body?.cancel();
  }
  list(query: ListOptions = {}, options: RequestOptions = {}) {
    return this.http.page('/v1/sessions', query, options, session);
  }
  iterate(query: Omit<ListOptions, 'before'> = {}, options: RequestOptions = {}) {
    return paginate((after) => this.list({ ...query, after }, options), query.after);
  }
  async children(
    id: string,
    query: PageOptions & { descendants?: boolean; max_depth?: number } = {},
    options: RequestOptions = {},
  ) {
    return this.http.page(
      pathOf(id, 'child_sessions'),
      query,
      options,
      (row) => row as WireObject & { id: string },
    );
  }
  async items(id: string, query: PageOptions & { type?: string } = {}, options: RequestOptions = {}) {
    return this.http.page(pathOf(id, 'items'), query, options, item);
  }
  history(
    id: string,
    query: Omit<PageOptions, 'before'> & { type?: string } = {},
    options: RequestOptions = {},
  ) {
    return paginate((after) => this.items(id, { ...query, after }, options), query.after);
  }
  async journal(
    id: string,
    query: PageOptions & { kind?: JournalEntry['kind']; step?: string } = {},
    options: RequestOptions = {},
  ) {
    return this.http.page(pathOf(id, 'journal'), query, options, entry);
  }
  async append(id: string, body: JournalInput, options: RequestOptions = {}) {
    check(
      nonempty(body.idempotency_key) && body.idempotency_key.length <= 128,
      'Expected a journal idempotency key of up to 128 characters',
    );
    return entry(await this.http.json(pathOf(id, 'journal'), options, 'POST', body));
  }
  async post(id: string, event: SessionInput, options: RequestOptions = {}) {
    check(nonempty(event.type) && object(event.data), 'Expected a session event');
    return ack(await this.http.json(pathOf(id, 'events'), options, 'POST', event));
  }
  async postMessage(id: string, input: Input, options: RequestOptions = {}) {
    return this.post(id, message(input), options);
  }
  interrupt(id: string, options: RequestOptions = {}) {
    return this.post(id, { type: 'interrupt', data: {} }, options);
  }
  compact(id: string, options: RequestOptions = {}) {
    return this.post(id, { type: 'compact', data: {} }, options);
  }
  async resolve(id: string, approvalId: string, result: ElicitationResult, options: RequestOptions = {}) {
    check(['accept', 'decline', 'cancel'].includes(result.action), 'Invalid elicitation decision');
    return ack(
      await this.http.json(pathOf(id, 'elicitations', approvalId, 'resolve'), options, 'POST', result),
    );
  }
  async *stream(
    id: string,
    options: RequestOptions & { idle?: boolean } = {},
  ): AsyncGenerator<ServerEvent> {
    yield* await openStream(this.http, id, options);
  }
  async *send(id: string, input: Input, options: SendOptions = {}): AsyncGenerator<ServerEvent> {
    check(!this.running.has(id), 'A turn is already active on this client', 'BUSY');
    this.running.add(id);
    try {
      yield* send(this.http, id, input, options);
    } finally {
      this.running.delete(id);
    }
  }
  query(id: string, input: Input, options: SendOptions = {}) {
    return collect(this.send(id, input, options), options);
  }
}

export class OmnigentClient {
  readonly sessions: Sessions;
  private readonly http: Transport;
  constructor(options: ClientOptions = {}) {
    this.http = new Transport(options);
    this.sessions = new Sessions(this.http);
  }
  async health(options: RequestOptions = {}) {
    const result = await this.http.json('/health', options);
    check(nonempty(result.status), 'Invalid health response', 'PROTOCOL');
    return result.status;
  }
  async version(options: RequestOptions = {}) {
    const result = await this.http.json('/api/version', options);
    check(nonempty(result.version), 'Invalid version response', 'PROTOCOL');
    return result.version;
  }
  registrations(query: PageOptions & { scope?: 'user' } = {}, options: RequestOptions = {}) {
    return this.http.page('/v1/agents', query, options, registration);
  }
  async registration(id: string, options: RequestOptions = {}) {
    return registration(await this.http.json('/v1/agents/' + segment(id), options));
  }
}
