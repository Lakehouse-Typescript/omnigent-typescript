import { check, integer, nonempty, object } from '../errors.js';

export type Artifact = {
  uri: string;
  size: number;
  eTag: string;
  format?: string;
  rows?: number;
  sha256?: string;
};

export type ArtifactResult = Artifact & { type: 'omnigent.artifact' };

export type ArtifactReceipt = ArtifactResult & {
  sessionId: string;
  turnId: string;
  callId: string;
  name: string;
};

/** Return a file reference to the model and record its version at tool completion. */
export function artifact(input: Artifact): ArtifactResult {
  return parseArtifact(input);
}

export function parseArtifact(input: unknown): ArtifactResult {
  check(object(input), 'Expected artifact metadata');
  const { uri, size, eTag, format, rows, sha256 } = input;
  check(
    nonempty(uri) && !/\s/u.test(uri) && URL.canParse(uri) && !/^data:/iu.test(uri),
    'Expected an absolute artifact URI with external content',
  );
  integer(size, 'size');
  check(typeof eTag === 'string' && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(eTag), 'Expected a strong ETag');
  const result: ArtifactResult = { type: 'omnigent.artifact', uri, size, eTag };
  if (format !== undefined) {
    check(nonempty(format), 'Expected an artifact format');
    result.format = format;
  }
  if (rows !== undefined) {
    integer(rows, 'rows');
    result.rows = rows;
  }
  if (sha256 !== undefined) {
    check(typeof sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(sha256), 'Expected a hex SHA-256 digest');
    result.sha256 = sha256;
  }
  return result;
}
