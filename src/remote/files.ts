import { check, nonempty, object } from '../errors.js';
import { pathOf, type Transport } from './transport.js';
import type { PageOptions, RequestOptions, StoredFile, WireObject } from './types.js';

function file(row: WireObject): StoredFile {
  const value = object(row.metadata)
    ? { ...row.metadata, id: row.id, filename: row.metadata.filename ?? row.name }
    : row;
  check(
    nonempty(value.id) &&
      nonempty(value.filename) &&
      typeof value.bytes === 'number' &&
      typeof value.created_at === 'number',
    'Invalid file metadata',
    'PROTOCOL',
  );
  return value as StoredFile;
}
export class SessionFiles {
  constructor(private readonly http: Transport) {}
  private path(id: string, ...rest: string[]) {
    return pathOf(id, 'resources', 'files', ...rest);
  }
  async list(id: string, query: PageOptions = {}, options: RequestOptions = {}) {
    return this.http.page(this.path(id), query, options, file);
  }
  async upload(id: string, name: string, content: Blob, options: RequestOptions = {}) {
    check(nonempty(name) && !/[\\/\r\n]/u.test(name), 'Expected a file name');
    const form = new FormData();
    form.append('file', content, name);
    return file(await this.http.json(this.path(id), options, 'POST', form));
  }
  async get(id: string, fileId: string, options: RequestOptions = {}) {
    return file(await this.http.json(this.path(id, fileId), options));
  }
  async content(
    id: string,
    fileId: string,
    options: RequestOptions = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const response = await this.http.request(this.path(id, fileId, 'content'), options);
    check(response.body, 'Missing file stream', 'PROTOCOL');
    return response.body;
  }
  async delete(id: string, fileId: string, options: RequestOptions = {}): Promise<void> {
    const response = await this.http.request(this.path(id, fileId), options, 'DELETE');
    await response.body?.cancel();
  }
}
