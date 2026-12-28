import type { OneDriveRecord } from './onedrive-format';
import type { RemoteResponse } from './remote';

/** Immutable revisions stored in separate CRDT map keys. Byte strings themselves
 * are not mergeable. Every device picks the same one of several concurrent heads,
 * and the others stay in the history until the next write names them as parents.
 */
export interface DocumentRevision {
  version: 1;
  id: string;
  path: string;
  parents: string[];
  created: number;
  deleted: boolean;
  file?: OneDriveRecord;
}

export function validateDocumentPath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('//') ||
      path.split('/').some(part => part === '.' || part === '..') || path.includes('\\') || path.includes(String.fromCharCode(0))) {
    throw new Error('Invalid document path.');
  }
}

export function readLedger(root: Record<string, unknown>): DocumentRevision[] {
  const result: DocumentRevision[] = [];
  for (const [key, value] of Object.entries(root)) {
    if (!key.startsWith('rs_revision_')) { continue; }
    if (typeof value !== 'string') { throw new Error('An unrecognized document revision needs attention.'); }
    const record = JSON.parse(value) as DocumentRevision;
    if (record.version !== 1 || key !== 'rs_revision_' + record.id || typeof record.id !== 'string' ||
        !Array.isArray(record.parents) || !record.parents.every(id => typeof id === 'string') ||
        !Number.isFinite(record.created) || typeof record.deleted !== 'boolean' ||
        (!record.deleted && (record.file?.version !== 1 || typeof record.file.contentType !== 'string' || typeof record.file.data !== 'string'))) {
      throw new Error('An unrecognized document revision needs attention.');
    }
    validateDocumentPath(record.path);
    if (record.path.endsWith('/')) { throw new Error('A revision must name a document.'); }
    result.push(record);
  }
  const byId = new Map(result.map(record => [record.id, record]));
  for (const record of result) {
    if (record.parents.some(id => id === record.id || byId.has(id) && byId.get(id).path !== record.path)) {
      throw new Error('Document history references an unrelated revision.');
    }
  }
  // Do not turn a corrupt cycle into an apparently empty/deleted document.
  const complete = new Set<string>(), visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) { throw new Error('Document history contains a cycle.'); }
    if (complete.has(id)) { return; }
    visiting.add(id);
    for (const parent of byId.get(id)?.parents || []) { if (byId.has(parent)) { visit(parent); } }
    visiting.delete(id); complete.add(id);
  };
  for (const record of result) { visit(record.id); }
  return result;
}

/** Folder response in the shape Sync expects: the items map itself, with a revision that covers every item. */
export function folderListing(items: Record<string, { ETag: string }>, options: { ifNoneMatch?: string } = {}): RemoteResponse {
  const revision = Object.entries(items).map(([name, { ETag }]) => name + ':' + ETag).sort().join(',') || 'empty';
  if (options.ifNoneMatch === revision) { return { statusCode: 304, revision }; }
  return { statusCode: 200, revision, contentType: 'application/ld+json', body: items };
}

export function documentHeads(records: DocumentRevision[], path: string): DocumentRevision[] {
  const candidates = records.filter(record => record.path === path);
  const parents = new Set(candidates.flatMap(record => record.parents));
  return candidates.filter(record => !parents.has(record.id)).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The version that wins among concurrent ones: the last one made, but never a
 * deletion while somebody else edited the document. All devices choose alike.
 */
export function currentHead(heads: DocumentRevision[]): DocumentRevision | undefined {
  return [...heads].sort((a, b) => Number(a.deleted) - Number(b.deleted) || b.created - a.created || (a.id < b.id ? 1 : -1))[0];
}

/**
 * The winner and the heads with the same contents, for example because an
 * upload and its retry both arrived. There is nothing to choose between those.
 */
export function currentHeads(heads: DocumentRevision[]): DocumentRevision[] {
  const contents = ({ deleted, file }: DocumentRevision) => JSON.stringify([deleted, file?.contentType, file?.data]);
  const winner = currentHead(heads);
  return winner ? [winner, ...heads.filter(head => head !== winner && contents(head) === contents(winner))] : [];
}

/** A version and what it was based on, back to the first one. Versions that lost to another one are left out. */
function lineage(records: DocumentRevision[], heads: DocumentRevision[]): DocumentRevision[] {
  const byId = new Map(records.map(record => [record.id, record])), result: DocumentRevision[] = [];
  let current = currentHeads(heads);
  while (current.length) {
    result.push(...current);
    current = currentHeads([...new Set(current.flatMap(record => record.parents))].map(id => byId.get(id)).filter(Boolean));
  }
  return result;
}

/**
 * When this revision lost to a concurrent one: the last version before both.
 * Undefined when it is the current version, or when the current one builds on it.
 */
export function lostRevision(records: DocumentRevision[], path: string, id: string): { base?: DocumentRevision } | undefined {
  const history = records.filter(record => record.path === path);
  const lost = history.find(record => record.id === id);
  if (!lost) { return undefined; }
  const winning = lineage(history, documentHeads(history, path));
  if (winning.includes(lost)) { return undefined; }
  return { base: lineage(history, [lost]).find(record => winning.includes(record)) };
}

export function documentRevision(path: string, parents: DocumentRevision[], file?: OneDriveRecord): DocumentRevision {
  validateDocumentPath(path);
  if (path.endsWith('/')) { throw new Error('A revision must name a document.'); }
  return { version: 1, id: crypto.randomUUID(), path, parents: parents.map(record => record.id),
    created: Date.now(), deleted: file === undefined, ...(file ? { file } : {}) };
}
