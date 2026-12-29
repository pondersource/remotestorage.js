// Provisional rs.js convention, not an LWS protocol requirement.
const INDEX_MEDIA_TYPE = 'application/vnd.remotestorage.lws-index+json';
type Send = (url: string, init?: RequestInit) => Promise<Response>;
type Index = { url: string; revision: string; entries: Record<string, string> };

/** These paths are only keys in the index, and never become part of a URL. So names can hold any character. */
function validPath(path: string): void {
  if (!path.startsWith('/') || path.endsWith('/') || path.slice(1).split('/').some(part => ['', '.', '..'].includes(part))) {
    throw new Error('Invalid rs.js path in the LWS index.');
  }
}

function links(header: string, relation: string, base: string): string[] {
  const found = [];
  for (const match of (header || '').matchAll(/<([^>]*)>((?:[^"<,]|"(?:[^"\\]|\\.)*")*)/g)) {
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/i.exec(match[2]);
    if ((rel?.[1] || rel?.[2] || '').split(/\s+/).includes(relation)) { found.push(new URL(match[1], base).href); }
  }
  return [...new Set<string>(found)];
}

/** A pod-side CAS index for rs.js names and server-assigned LWS resource IDs.
 * No access tokens or file contents are stored in the index. An ambiguous index
 * (two with files) or an interrupted non-idempotent POST fails closed rather than being retried.
 */
class LWSPathMap {
  cache: Index;
  private indexes: string[] = [];
  private writes: Promise<unknown> = Promise.resolve();
  private storage: string;
  private root: string;
  private send: Send;
  /** Whether a member is an index, for those that a HEAD request answered. That never changes. */
  private known = new Map<string, boolean>();
  private changes = 0;
  private loading: Promise<Index>;
  private slug: (name: string) => string;
  private exactFormats: boolean;
  /**
   * `slug`: some servers accept only an identifier of their own form, and not a name.
   * `exactFormats`: the listing always has the media type that a member was stored with.
   */
  constructor(storage: string, root: string, send: Send, { slug = (name: string): string => name, exactFormats = false } = {}) {
    this.storage = storage; this.root = root; this.send = send; this.slug = slug; this.exactFormats = exactFormats;
  }

  private resource(value: string, base = this.root): string {
    const url = new URL(value, base);
    if (typeof value !== 'string' || url.origin !== new URL(this.root).origin || url.username || url.password || url.hash) {
      throw new Error('Invalid resource URL in the LWS index.');
    }
    return url.href;
  }

  async rootItems(): Promise<any[]> {
    let url = this.root;
    const visited = new Set<string>(), items = [];
    while (url) {
      if (visited.has(url) || visited.size >= 1000) { throw new Error('Invalid LWS pagination loop.'); }
      visited.add(url);
      const response = await this.send(url, { headers: { Accept: 'application/lws+json' } });
      if (!response.ok) { throw new Error('Cannot read the LWS root (HTTP ' + response.status + ').'); }
      const page = await response.json();
      if (!Array.isArray(page.items) || new URL(page.id, url).href !== this.root) { throw new Error('Invalid LWS root container.'); }
      for (const item of page.items) { items.push({ ...item, id: this.resource(item.id, url) }); }
      const next = links(response.headers.get('link'), 'next', url);
      if (next.length > 1) { throw new Error('Ambiguous LWS next page.'); }
      url = next.length ? this.resource(next[0]) : undefined;
    }
    return items;
  }

  /** Undefined when the index is gone: another client can remove an empty duplicate at any time. */
  private async read(url: string): Promise<Index> {
    const response = await this.send(url, { headers: { Accept: INDEX_MEDIA_TYPE } });
    if (response.status === 404 || response.status === 410) { return undefined; }
    if (!response.ok) { throw new Error('Cannot read the rs.js LWS index (HTTP ' + response.status + ').'); }
    if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== INDEX_MEDIA_TYPE) {
      throw new Error('The LWS index returned an unexpected media type.');
    }
    const revision = response.headers.get('etag');
    if (!revision || revision.startsWith('W/')) { throw new Error('The LWS index needs an exposed strong ETag for safe sync.'); }
    const text = await response.text();
    if (text.length > 4 * 1024 * 1024) { throw new Error('The rs.js LWS index is too large.'); }
    const data = JSON.parse(text);
    if (data.version !== 1 || data.storage !== this.storage || !data.entries || Array.isArray(data.entries) || typeof data.entries !== 'object') {
      throw new Error('Invalid rs.js LWS index.');
    }
    const entries = Object.create(null), used = new Set<string>();
    for (const [path, value] of Object.entries(data.entries)) {
      validPath(path);
      const resource = this.resource(value as string);
      if (resource === url || resource === this.root || resource === this.storage || used.has(resource)) { throw new Error('Invalid or duplicate LWS index target.'); }
      used.add(resource); entries[path] = resource;
    }
    const names = Object.keys(entries);
    for (const name of names) {
      const parts = name.split('/');
      for (let i = 2; i < parts.length; i++) { if (entries[parts.slice(0, i).join('/')]) { throw new Error('File/folder collision in the LWS index.'); } }
    }
    return { url, revision, entries };
  }

  private async indexCandidates(items): Promise<string[]> {
    const candidates = new Set<string>();
    const unknown = [];
    for (const item of items) {
      const types = Array.isArray(item.type) ? item.type : [item.type];
      if (types.includes('Container') || types.includes('https://www.w3.org/ns/lws#Container')) { continue; }
      const type = item.format?.split(';')[0].trim().toLowerCase();
      if (type === INDEX_MEDIA_TYPE) { candidates.add(item.id); }
      else if (!type || (type === 'application/octet-stream' && !this.exactFormats)) {
        if (!this.known.has(item.id)) { unknown.push(item.id); } else if (this.known.get(item.id)) { candidates.add(item.id); }
      }
    }
    // Some container projections lose a member's stored media type. HEAD is
    // authoritative and avoids downloading arbitrary native/binary resources.
    let next = 0;
    const worker = async () => {
      while (next < unknown.length) {
        const url = unknown[next++];
        const response = await this.send(url, { method: 'HEAD' });
        if (response.status === 404) { continue; }
        if (!response.ok) { throw new Error('Cannot discover an LWS member media type (HTTP ' + response.status + ').'); }
        const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (!type) { throw new Error('The LWS member did not expose its media type.'); }
        this.known.set(url, type === INDEX_MEDIA_TYPE);
        if (type === INDEX_MEDIA_TYPE) { candidates.add(url); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, unknown.length) }, worker));
    return [...candidates];
  }

  /**
   * Two clients that write to an empty storage at the same moment both create an
   * index, but at most one of them gets files: a client only commits to an index
   * after a listing without another one. So every client uses the index with files,
   * or the first by URL when all are empty. Before a write the empty others go.
   * Nothing tells who created an index, so two with files are never merged.
   */
  load(writing = false): Promise<Index> {
    if (writing) { return this.reload(true); }
    // A sync round reads many files at once. One look at the index is enough for all of them.
    if (!this.loading) {
      const loading = this.reload(false).finally(() => { if (this.loading === loading) { this.loading = undefined; } });
      this.loading = loading;
    }
    return this.loading;
  }

  private async reload(writing: boolean): Promise<Index> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const changes = this.changes;
      const urls = await this.indexCandidates(await this.rootItems());
      const found = await Promise.all(urls.map(url => this.read(url)));
      if (found.includes(undefined)) { continue; }
      const filled = found.filter(index => Object.keys(index.entries).length);
      if (filled.length > 1) { throw new Error('Multiple rs.js LWS indexes with files were found. Resolve this setup conflict before syncing.'); }
      const chosen = filled[0] || found.sort((a, b) => a.url < b.url ? -1 : 1)[0];
      if (writing && !(await this.removeEmpty(found.filter(index => index !== chosen)))) { continue; }
      // This may be from before a change that was saved in the meantime.
      if (changes !== this.changes) { attempt--; continue; }
      this.indexes = urls;
      this.cache = chosen;
      return chosen;
    }
    throw new Error('The rs.js LWS indexes kept changing. Try syncing again.');
  }

  /** False when another client used one of them in the meantime. If-Match keeps that one. */
  private async removeEmpty(duplicates: Index[]): Promise<boolean> {
    for (const { url, revision } of duplicates) {
      const response = await this.send(url, { method: 'DELETE', headers: { 'If-Match': revision } });
      if (response.status === 412) { return false; }
      if (!response.ok && response.status !== 404 && response.status !== 410) {
        throw new Error('Cannot remove an empty duplicate of the rs.js LWS index (HTTP ' + response.status + ').');
      }
    }
    return true;
  }

  private body(entries: Record<string, string>): string {
    return JSON.stringify({ version: 1, storage: this.storage, entries });
  }

  private async created(response: Response, parent: string): Promise<string> {
    if (response.status !== 201 || !response.headers.get('location')) { throw new Error('LWS creation did not expose a Location header; the POST will not be retried.'); }
    const url = this.resource(response.headers.get('location'), parent);
    if (url === this.root || url === this.storage || url === this.cache?.url) { throw new Error('LWS creation returned an existing control resource.'); }
    return url;
  }

  /**
   * The index as last seen, once it has files. No other index can take its place then, and
   * If-Match tells when it is out of date, so a write can start from it without reading it again.
   * Not while there are empty duplicates, because a write has to remove those.
   */
  private filled(): Index {
    return this.indexes.length === 1 && Object.keys(this.cache?.entries || {}).length ? this.cache : undefined;
  }

  /** Whether a new file can be created without looking at the index first. */
  isNew(path: string): boolean { return !!this.filled() && !this.lookup(path); }

  private async ensure(again = false): Promise<Index> {
    const existing = (!again && this.filled()) || await this.load(true);
    if (existing) { return existing; }
    const response = await this.send(this.root, { method: 'POST', headers: { 'Content-Type': INDEX_MEDIA_TYPE, Slug: this.slug('remotestorage-index.json') }, body: this.body({}) });
    await this.created(response, this.root);
    // Scan again: another client may have created an index too, and then only one of them stays.
    const index = await this.load(true);
    if (!index) { throw new Error('The new rs.js LWS index could not be rediscovered.'); }
    return index;
  }

  private async change(path: string, expected: string, value?: string, loaded?: Index): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      // An index that became empty can have been removed as a duplicate.
      const current = (!attempt && (loaded || this.filled())) || (value ? await this.ensure(true) : await this.load(true));
      if (!current) { return false; }
      if (current.entries[path] !== expected) { return false; }
      if (value && Object.keys(current.entries).some(key => key.startsWith(path + '/') || path.startsWith(key + '/'))) { return false; }
      const entries = { ...current.entries };
      if (value) { entries[path] = value; } else { delete entries[path]; }
      const response = await this.send(current.url, { method: 'PUT',
        headers: { 'Content-Type': INDEX_MEDIA_TYPE, 'If-Match': current.revision }, body: this.body(entries) });
      if ([404, 410, 412].includes(response.status)) { continue; }
      if (!response.ok) { throw new Error('Could not commit the rs.js LWS index (HTTP ' + response.status + ').'); }
      // Synchronous BaseClient.getItemURL callers use the cache, so it must be complete here.
      this.changes++;
      this.loading = undefined;
      const revision = response.headers.get('etag');
      if (revision && !revision.startsWith('W/')) { this.cache = { url: current.url, revision, entries }; }
      else {
        const saved = await this.read(current.url);
        // Not every server checks If-Match and saves in one step, so two clients can both hear that
        // their version was saved. The one whose change is gone saves it again.
        if (saved && saved.entries[path] !== value) { this.cache = saved; continue; }
        // Without its files the index may no longer be the one in use.
        if (saved && Object.keys(saved.entries).length) { this.cache = saved; } else { await this.load(); }
      }
      return true;
    }
    throw new Error('The rs.js LWS index kept changing. Try syncing again.');
  }

  create(path: string, body: BodyInit, contentType: string, expected?: string): Promise<Response> {
    validPath(path);
    const operation = this.writes.then(async () => {
      const index = await this.ensure();
      if (index.entries[path] !== expected || Object.keys(index.entries).some(key => key.startsWith(path + '/') || path.startsWith(key + '/'))) { return new Response(null, { status: 412 }); }
      const response = await this.send(this.root, { method: 'POST', headers: { 'Content-Type': contentType, Slug: this.slug(encodeURIComponent(path.split('/').pop())) }, body });
      if (response.status !== 201) { return response; }
      const url = await this.created(response, this.root);
      // POST is intentionally never retried. On an indeterminate commit failure the
      // resource is retained, since a successful index write may have lost its response.
      if (!(await this.change(path, expected, url, index))) {
        const head = await this.send(url, { method: 'HEAD' });
        const etag = head.headers.get('etag');
        if (head.ok && etag && !etag.startsWith('W/')) { await this.send(url, { method: 'DELETE', headers: { 'If-Match': etag } }); }
        return new Response(null, { status: 412 });
      }
      return response;
    });
    this.writes = operation.catch(() => {});
    return operation;
  }

  async forget(path: string, url: string): Promise<void> {
    // Not at the same time as a new file, because both start from the index that they last saw.
    const operation = this.writes.then(() => this.change(path, url));
    this.writes = operation.catch(() => {});
    await operation;
  }

  /** True only when the root can be read and does not have this member. */
  async missing(url: string): Promise<boolean> {
    try { return !(await this.rootItems()).some(item => item.id === url); } catch { return false; }
  }

  lookup(path: string): string { return this.cache?.entries[path]; }
  isInternal(url: string): boolean { return this.indexes.includes(url) || Object.values(this.cache?.entries || {}).includes(url); }

  async listing(path: string): Promise<Record<string, any>> {
    const grouped = new Map<string, string[]>(), result = Object.create(null);
    const members = Object.entries(this.cache?.entries || {}).filter(([key]) => key.startsWith(path));
    const heads: Response[] = [];
    let next = 0;
    const worker = async () => {
      while (next < members.length) { const at = next++; heads[at] = await this.send(members[at][1], { method: 'HEAD' }); }
    };
    await Promise.all(Array.from({ length: Math.min(6, members.length) }, worker));
    for (const [at, [key, url]] of members.entries()) {
      const relative = key.slice(path.length), slash = relative.indexOf('/');
      const name = slash < 0 ? relative : relative.slice(0, slash + 1);
      const head = heads[at];
      if (head.status === 404) { continue; }
      if (!head.ok) { throw new Error('Cannot read mapped LWS member metadata (HTTP ' + head.status + ').'); }
      const revision = head.headers.get('etag');
      if (!revision) { throw new Error('Mapped LWS member ETag was not exposed.'); }
      if (slash < 0) {
        result[name] = { ETag: revision.replace(/^"|"$/g, ''), 'Content-Type': head.headers.get('content-type') };
      } else {
        if (!grouped.has(name)) { grouped.set(name, []); }
        grouped.get(name).push(JSON.stringify([key, url, revision]));
      }
    }
    for (const [name, revisions] of grouped) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revisions.sort().join('\n')));
      result[name] = { ETag: Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') };
    }
    return result;
  }
}

export = LWSPathMap;
