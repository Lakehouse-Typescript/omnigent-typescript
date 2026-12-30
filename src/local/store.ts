import { createRequire } from 'node:module';
import { closeSync, openSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { check, integer, OmnigentError } from '../errors.js';
import type { ArtifactReceipt } from './artifacts.js';
import type { State, EventData, LocalEvent, Message, Session } from './types.js';

export function snapshot(state: State): Session {
  const { active: _active, revision: _revision, ...session } = state;
  return structuredClone(session);
}

// Each revision owns exactly one event. The conditional update is also the
// claim on a pending approval when independent processes race to resolve it.
export class Store {
  private readonly db: DatabaseSync;
  private readonly persistent: boolean;
  constructor(filename = ':memory:') {
    this.persistent = filename !== ':memory:';
    if (this.persistent) {
      check(filename.length > 0 && !filename.startsWith('file:'), 'Use a filesystem path for the database');
      closeSync(openSync(filename, 'a', 0o600));
    }
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    this.db = new sqlite.DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS omni_sessions(
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated INTEGER NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS omni_events(
        session TEXT REFERENCES omni_sessions(id), seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(session,seq)
      );
      CREATE TABLE IF NOT EXISTS omni_history(
        session TEXT REFERENCES omni_sessions(id), seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(session,seq)
      );
      CREATE TABLE IF NOT EXISTS omni_artifacts(
        id INTEGER PRIMARY KEY, session TEXT REFERENCES omni_sessions(id), body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS omni_artifact_session ON omni_artifacts(session,id);
      CREATE INDEX IF NOT EXISTS omni_updated ON omni_sessions(updated DESC, id);
    `);
  }

  // A second process can cancel a turn while a provider is silent.
  monitor(state: State, controller: AbortController) {
    if (!this.persistent) {
      return;
    }
    const read = this.db.prepare('SELECT revision FROM omni_sessions WHERE id=?');
    return setInterval(() => {
      try {
        if (state.status === 'running' && read.get(state.id)?.revision !== state.revision) {
          controller.abort(new OmnigentError('CANCELLED', 'Turn interrupted by another process'));
        }
      } catch (error) {
        controller.abort(error);
      }
    }, 150);
  }

  read(id: string): State {
    const row = this.db.prepare('SELECT body FROM omni_sessions WHERE id=?').get(id);
    check(row, 'Unknown session: ' + id, 'NOT_FOUND');
    return JSON.parse(String(row.body)) as State;
  }
  list(): Session[] {
    return this.db
      .prepare('SELECT body FROM omni_sessions ORDER BY updated DESC,id')
      .all()
      .map((row) => snapshot(JSON.parse(String(row.body)) as State));
  }
  history(id: string): Message[] {
    this.read(id);
    return this.db
      .prepare('SELECT body FROM omni_history WHERE session=? ORDER BY seq')
      .all(id)
      .flatMap((row) => JSON.parse(String(row.body)) as Message[]);
  }
  artifacts(id: string): ArtifactReceipt[] {
    this.read(id);
    return this.db
      .prepare('SELECT body FROM omni_artifacts WHERE session=? ORDER BY id')
      .all(id)
      .map((row) => JSON.parse(String(row.body)) as ArtifactReceipt);
  }
  events(id: string, after = 0, limit = 1000): LocalEvent[] {
    integer(after, 'after');
    integer(limit, 'limit', 1, 10000);
    this.read(id);
    return this.db
      .prepare('SELECT body FROM omni_events WHERE session=? AND seq>? ORDER BY seq LIMIT ?')
      .all(id, after, limit)
      .map((row) => JSON.parse(String(row.body)) as LocalEvent);
  }

  save(
    state: State,
    data: EventData,
    {
      history,
      turnId = state.active?.id,
      parent,
    }: { history?: Message[]; turnId?: string; parent?: State } = {},
  ): LocalEvent {
    const revision = state.revision + 1;
    const updatedAt = Date.now();
    const event: LocalEvent = {
      ...data,
      sessionId: state.id,
      turnId,
      sequence: revision,
      timestamp: updatedAt,
    };
    const body = JSON.stringify({ ...state, updatedAt, revision });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (state.revision === 0) {
        this.db
          .prepare('INSERT INTO omni_sessions(id,revision,updated,body) VALUES (?,?,?,?)')
          .run(state.id, revision, updatedAt, body);
      } else {
        const result = this.db
          .prepare('UPDATE omni_sessions SET revision=?,updated=?,body=? WHERE id=? AND revision=?')
          .run(revision, updatedAt, body, state.id, state.revision);
        check(result.changes === 1, 'This session changed in another turn', 'CONFLICT');
      }
      if (parent) {
        check(this.read(parent.id).revision === parent.revision, 'Session changed during fork', 'CONFLICT');
        this.db
          .prepare(
            'INSERT INTO omni_artifacts(session,body) SELECT ?,body FROM omni_artifacts WHERE session=? ORDER BY id',
          )
          .run(state.id, parent.id);
      }
      if (data.type === 'tool.completed' && data.artifact) {
        this.db
          .prepare('INSERT INTO omni_artifacts(session,body) VALUES (?,?)')
          .run(state.id, JSON.stringify(data.artifact));
      }
      if (history?.length) {
        this.db
          .prepare('INSERT INTO omni_history VALUES (?,?,?)')
          .run(state.id, revision, JSON.stringify(history));
      }
      this.db
        .prepare('INSERT INTO omni_events VALUES (?,?,?)')
        .run(state.id, revision, JSON.stringify(event));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    state.revision = revision;
    state.updatedAt = updatedAt;
    return structuredClone(event);
  }
  close(): void {
    this.db.close();
  }
}
