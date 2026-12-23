/**
 * Keeping the refreshed model catalogue on disk (Task 109).
 *
 * `aipp models refresh` downloads the configured document, converts it and
 * writes it to the aipp home; the gateway reads it at start. Nothing here
 * runs on its own: the gateway never contacts the catalogue endpoint.
 *
 * Two checksums, with different jobs:
 *
 * - `sha256` over the records, kept inside the file. It shows a file that
 *   was cut short or edited by hand and is then not used. It does not show
 *   who wrote the file: anyone who can write the aipp home can write a
 *   matching checksum.
 * - `sourceSha256` over the downloaded bytes. `models.catalogue.sha256` pins
 *   it: a refresh whose download has another checksum is refused. The
 *   publisher signs nothing, so a pin is the only way to accept exactly the
 *   document the owner reviewed.
 */

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  catalogueFileSchema,
  type CatalogueFile,
  type CatalogueModel,
} from './catalogue.js';
import { fromModelsDev } from './models-dev.js';
import { loadCatalogue } from './shipped.js';
import type { Catalogue } from './catalogue.js';

/** File name of the refreshed catalogue inside the aipp home. */
export const CATALOGUE_FILE = 'model-catalogue.json';

/** A download larger than this is refused (the document is about 8 MiB). */
export const CATALOGUE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A refresh that would leave fewer than this share of the models in use is
 * refused: a document that lost most of its models is broken, not news.
 */
export const CATALOGUE_MIN_KEPT_RATIO = 0.5;

/** The formats `aipp models refresh` can read. */
export type CatalogueFormat = 'models-dev' | 'aipp';

/** A refreshed file: a catalogue file plus its checksums. */
export interface StoredCatalogue extends CatalogueFile {
  /** SHA-256 over the records, see {@link recordsChecksum}. */
  sha256: string;
  /** SHA-256 over the downloaded bytes. */
  sourceSha256: string;
}

/** SHA-256 (hex) over the records in their stored order. */
export function recordsChecksum(models: readonly CatalogueModel[]): string {
  return createHash('sha256').update(JSON.stringify(models)).digest('hex');
}

/** What reading the refreshed file found. */
export type LoadedCatalogue =
  | { state: 'absent' }
  | { state: 'ok'; file: StoredCatalogue }
  | { state: 'invalid'; reason: string };

/** Read and check the refreshed catalogue file. */
export function loadStoredCatalogue(path: string): LoadedCatalogue {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { state: 'absent' };
    }
    return { state: 'invalid', reason: `cannot be read: ${String(err)}` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'invalid', reason: 'is not JSON' };
  }
  const { sha256, sourceSha256, ...rest } = (raw ?? {}) as Record<
    string,
    unknown
  >;
  const parsed = catalogueFileSchema.safeParse(rest);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      state: 'invalid',
      reason: `does not have the catalogue format (${first.path.join('.') || 'file'}: ${first.message})`,
    };
  }
  if (typeof sha256 !== 'string' || typeof sourceSha256 !== 'string') {
    return { state: 'invalid', reason: 'has no checksum' };
  }
  if (recordsChecksum(parsed.data.models) !== sha256) {
    return {
      state: 'invalid',
      reason: 'does not match its checksum (cut short or edited)',
    };
  }
  return { state: 'ok', file: { ...parsed.data, sha256, sourceSha256 } };
}

/** Write the refreshed catalogue; the old file stays until the new is whole. */
export function saveStoredCatalogue(path: string, file: StoredCatalogue): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(file) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** The fetch a refresh uses: the egress-guarded fetch in production. */
export type CatalogueFetch = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string> },
) => Promise<{
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** A refresh was refused; the catalogue in use is unchanged. */
export class CatalogueRefreshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogueRefreshError';
  }
}

/**
 * Download and convert the catalogue. Nothing is written here.
 *
 * @param options.url The configured endpoint (`models.catalogue.refreshUrl`).
 * @param options.pin `models.catalogue.sha256`, if the owner pinned one.
 * @param options.currentCount Models in the catalogue in use, for the
 *   shrink check; 0 skips it.
 * @throws CatalogueRefreshError on a failed download, a checksum that is
 *   not the pinned one, a document of the wrong shape, or one that lost
 *   most of its models.
 */
export async function fetchCatalogue(options: {
  url: string;
  format: CatalogueFormat;
  pin?: string;
  currentCount: number;
  now: Date;
  fetch: CatalogueFetch;
}): Promise<StoredCatalogue> {
  let bytes: Buffer;
  try {
    const res = await options.fetch(options.url, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (res.status !== 200) {
      // Redirects are not followed: a 3xx lands here too.
      throw new CatalogueRefreshError(
        `the catalogue endpoint returned HTTP ${res.status}`,
      );
    }
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (err instanceof CatalogueRefreshError) {
      throw err;
    }
    throw new CatalogueRefreshError(
      `the download failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (bytes.length > CATALOGUE_MAX_BYTES) {
    throw new CatalogueRefreshError(
      `the download is ${bytes.length} bytes, over the ${CATALOGUE_MAX_BYTES} limit`,
    );
  }
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  if (options.pin && options.pin.toLowerCase() !== sourceSha256) {
    throw new CatalogueRefreshError(
      `the download has SHA-256 ${sourceSha256}, not the pinned ` +
        `${options.pin.toLowerCase()} (models.catalogue.sha256)`,
    );
  }
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CatalogueRefreshError('the download is not JSON');
  }
  let file: CatalogueFile;
  try {
    if (options.format === 'models-dev') {
      file = fromModelsDev(doc, options.now.toISOString(), options.url);
    } else {
      const parsed = catalogueFileSchema.parse(doc);
      // The time of this download, not the one the document claims.
      file = {
        ...parsed,
        generatedAt: options.now.toISOString(),
        source: options.url,
      };
    }
  } catch (err) {
    throw new CatalogueRefreshError(
      `the download is not a ${options.format} catalogue: ` +
        (err instanceof Error ? err.message.slice(0, 300) : String(err)),
    );
  }
  if (file.models.length < options.currentCount * CATALOGUE_MIN_KEPT_RATIO) {
    throw new CatalogueRefreshError(
      `the download holds ${file.models.length} models, under half of the ` +
        `${options.currentCount} in use; it was not accepted`,
    );
  }
  return { ...file, sha256: recordsChecksum(file.models), sourceSha256 };
}

/**
 * The catalogue in effect: shipped, then the refreshed file at `path` if it
 * is whole, then the owner's records. A refreshed file that fails its
 * checks is left out and reported in `problems`.
 */
export function catalogueInEffect(
  path: string,
  overrides: readonly unknown[] = [],
): { catalogue: Catalogue; stored: LoadedCatalogue } {
  const stored = loadStoredCatalogue(path);
  const {
    sha256: _a,
    sourceSha256: _b,
    ...file
  } = stored.state === 'ok' ? stored.file : ({} as Partial<StoredCatalogue>);
  const catalogue = loadCatalogue({
    ...(stored.state === 'ok' ? { refreshed: file } : {}),
    overrides,
  });
  if (stored.state !== 'invalid') {
    return { catalogue, stored };
  }
  return {
    catalogue: {
      ...catalogue,
      problems: [
        ...catalogue.problems,
        {
          layer: 'refreshed',
          message: `the refreshed model catalogue ${stored.reason} and was ignored`,
        },
      ],
    },
    stored,
  };
}
