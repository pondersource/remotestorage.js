// A small fake of the Dropbox API v2: only the calls that src/dropbox.ts makes.
// Routes, fields and error tags follow the public specification,
// https://github.com/dropbox/dropbox-api-spec. OAuth follows Dropbox's official
// JavaScript SDK (npm package `dropbox`, src/auth.js). The rules for file names
// come from the Dropbox backend of rclone, because the specification only says
// that malformed_path and disallowed_name exist.
//
// Not covered: rate limits (429, also for writes that overlap), storage quotas,
// upload sessions, shared folders, team accounts, opening a shared link, and
// Unicode normalisation of names.
const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');

// Dropbox may return up to 2000 entries at a time. A tiny page makes every test use cursors.
const PAGE_SIZE = 3;
const REFUSED_NAMES = ['desktop.ini', 'thumbs.db', '.ds_store', 'icon\r', '.dropbox', '.dropbox.attr'];
const TEMPORARY_NAME = /^(~\$|\.~|~.*\.tmp$)/;

const sha256 = data => createHash('sha256').update(data).digest();
const random = () => randomBytes(12).toString('base64url');
const parentOf = path => path.slice(0, path.lastIndexOf('/'));
const nameOf = path => path.slice(path.lastIndexOf('/') + 1);
const escapeHtml = text => text.replace(/[&<>"]/g, character => '&#' + character.charCodeAt(0) + ';');
// HTTP headers are ASCII, so Dropbox escapes everything else.
const headerJson = value => JSON.stringify(value)
  .replace(/[\u007f-\uffff]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));

/** An answer other than 200. A string body is sent as plain text, like Dropbox does for status 400. */
class Refusal extends Error {
  constructor(status, body) {
    super(typeof body === 'string' ? body : body.error_summary || body.error);
    Object.assign(this, { status, body });
  }
}

/** Dropbox writes the union value path/conflict/file as { .tag: path, path: { .tag: conflict, ... } }. */
function union([tag, ...rest]) {
  return rest.length ? { '.tag': tag, [tag]: union(rest) } : { '.tag': tag };
}

const refuse = (...tags) => new Refusal(409, { error_summary: tags.join('/') + '/...', error: union(tags) });

/** UploadError.path holds a struct, so its fields are not nested under another `path`. */
function refuseUpload(...tags) {
  return new Refusal(409, { error_summary: ['path', ...tags].join('/') + '/...',
    error: { '.tag': 'path', reason: union(tags), upload_session_id: random() } });
}

/** The documented content hash: SHA-256 over the SHA-256 of every block of 4 MB. */
function contentHash(body) {
  const blocks = [];
  for (let start = 0; start < body.length; start += 4 * 1024 * 1024) { blocks.push(sha256(body.subarray(start, start + 4 * 1024 * 1024))); }
  return sha256(Buffer.concat(blocks)).toString('hex');
}

function isMalformed(path) {
  return path.slice(1).split('/').some(name => !name || name.length > 255 || /[\0\x7f\\]| $/.test(name));
}

let lastRev = 0;

/** The files of one account. The key is the lower-case path, because Dropbox ignores case. */
class Account {
  constructor(email) {
    this.email = email;
    this.id = 'dbid:' + random();
    this.nodes = new Map();
    this.links = new Map();
    // Every change gets the next number. A cursor remembers how far a client has read.
    this.sequence = 0;
  }

  /** The file or folder that exists now. A deleted one stays in `nodes`, for listings. */
  find(path) {
    const node = this.nodes.get(path.toLowerCase());
    return node?.kind === 'deleted' ? undefined : node;
  }

  existing(path, errorField) {
    if (isMalformed(path)) { throw refuse(errorField, 'malformed_path'); }
    const node = this.find(path);
    if (!node) { throw refuse(errorField, 'not_found'); }
    return node;
  }

  record(path, node) {
    this.nodes.set(path.toLowerCase(), { ...node, path, sequence: ++this.sequence });
    return this.nodes.get(path.toLowerCase());
  }

  /** Create missing parent folders. Returns the path with the capitals that the parents already have. */
  makeParents(path) {
    const parent = parentOf(path);
    if (!parent) { return path; }
    const found = this.find(parent);
    if (found?.kind === 'file') { throw refuseUpload('conflict', 'file_ancestor'); }
    const folder = found || this.record(this.makeParents(parent), { kind: 'folder', id: 'id:' + random() });
    return folder.path + '/' + nameOf(path);
  }

  upload({ path, mode = 'add', autorename = false, strict_conflict: strict = false }, body) {
    if (isMalformed(path)) { throw refuseUpload('malformed_path'); }
    if (path.split('/').some(name => REFUSED_NAMES.includes(name.toLowerCase()) || TEMPORARY_NAME.test(name))) {
      throw refuseUpload('disallowed_name');
    }
    const tag = mode['.tag'] || mode;
    const old = this.find(path);
    const hash = contentHash(body);
    const same = old?.kind === 'file' && old.hash === hash;
    if (this.conflicts(old, { tag, rev: mode.update, same, strict })) {
      if (!autorename) { throw refuseUpload('conflict', old?.kind || 'file'); }
      return this.upload({ path: this.freeName(path, tag), mode: 'add' }, body);
    }
    // Dropbox does not write identical contents again, so the rev stays.
    if (same) { return old; }
    return this.record(old?.path || this.makeParents(path), { kind: 'file', id: old?.id || 'id:' + random(), body, hash,
      rev: '5f0a' + (++lastRev).toString(16).padStart(12, '0'), modified: new Date().toISOString().slice(0, 19) + 'Z' });
  }

  /** The rules in the documentation of WriteMode and CommitInfo.strict_conflict. */
  conflicts(old, { tag, rev, same, strict }) {
    if (!old) { return tag === 'update' && strict; }
    if (old.kind === 'folder') { return true; }
    if (tag === 'overwrite' || (tag === 'update' && old.rev === rev)) { return false; }
    return strict || !same;
  }

  freeName(path, tag) {
    const [, start, extension] = path.match(/^(.*?)(\.[^./]*)?$/s);
    for (let number = 2; ; number++) {
      const label = tag === 'update' ? 'conflicted copy' + (number > 2 ? ' ' + number : '') : number;
      const candidate = start + ' (' + label + ')' + (extension || '');
      if (!this.find(candidate)) { return candidate; }
    }
  }

  /** Returns what was deleted. Parent folders stay, also when they are empty now. */
  remove({ path, parent_rev: rev }) {
    const node = this.existing(path, 'path_lookup');
    if (rev && node.rev !== rev) { throw refuse('path_write', 'conflict', node.kind); }
    const inside = path.toLowerCase() + '/';
    for (const [key, child] of [...this.nodes]) {
      if (child.kind !== 'deleted' && (child === node || key.startsWith(inside))) {
        this.record(child.path, { kind: 'deleted' });
        this.links.delete(key);
      }
    }
    return node;
  }

  list({ path, recursive = false, include_deleted: deleted = false }) {
    if (path && this.existing(path, 'path').kind !== 'folder') { throw refuse('path', 'not_folder'); }
    return this.page({ path: path.toLowerCase(), recursive, deleted, after: 0, started: this.sequence });
  }

  continue({ cursor }) {
    let position;
    try { position = JSON.parse(Buffer.from(cursor, 'base64url')); } catch { throw refuse('reset'); }
    return this.page(position);
  }

  /** The next entries behind a cursor, oldest change first. Each path appears once, in its latest state. */
  page(position) {
    const inScope = key => position.recursive ? key === position.path || key.startsWith(position.path + '/') : parentOf(key) === position.path;
    // include_deleted is about the first listing. Later deletions are always reported.
    const visible = node => node.kind !== 'deleted' || position.deleted || node.sequence > position.started;
    const waiting = [...this.nodes].filter(([key, node]) => node.sequence > position.after && inScope(key) && visible(node))
      .map(([, node]) => node).sort((a, b) => a.sequence - b.sequence);
    const entries = waiting.slice(0, PAGE_SIZE);
    const more = waiting.length > PAGE_SIZE;
    const after = more ? entries.at(-1).sequence : this.sequence;
    return { entries: entries.map(metadata), cursor: Buffer.from(JSON.stringify({ ...position, after })).toString('base64url'), has_more: more };
  }

  share({ path }) {
    const node = this.existing(path, 'path');
    const key = path.toLowerCase();
    if (this.links.has(key)) {
      const refusal = refuse('shared_link_already_exists');
      refusal.body.error.shared_link_already_exists = { '.tag': 'metadata', metadata: this.links.get(key) };
      throw refusal;
    }
    const link = { ...metadata(node), url: 'https://www.dropbox.com/scl/fi/' + random() + '/' + encodeURIComponent(nameOf(node.path)) +
      '?rlkey=' + random() + '&dl=0' };
    this.links.set(key, link);
    return link;
  }

  sharedLinks({ path, direct_only: direct = false }) {
    this.existing(path, 'path');
    const key = path.toLowerCase();
    const links = [...this.links].filter(([shared]) => shared === key || (!direct && key.startsWith(shared + '/')));
    return { links: links.map(([, link]) => link), has_more: false };
  }

  info() {
    const name = this.email.split('@')[0];
    return { account_id: this.id, email: this.email, email_verified: true, disabled: false, locale: 'en', is_paired: false,
      referral_link: 'https://www.dropbox.com/referrals', account_type: { '.tag': 'basic' }, country: 'NL',
      name: { given_name: name, surname: 'Test', familiar_name: name, display_name: name + ' Test', abbreviated_name: 'T' },
      root_info: { '.tag': 'user', root_namespace_id: '1', home_namespace_id: '1' } };
  }
}

function metadata(node) {
  const common = { '.tag': node.kind, name: nameOf(node.path), path_lower: node.path.toLowerCase(), path_display: node.path };
  if (node.kind === 'deleted') { return common; }
  if (node.kind === 'folder') { return { ...common, id: node.id }; }
  return { ...common, id: node.id, client_modified: node.modified, server_modified: node.modified, rev: node.rev,
    size: node.body.length, is_downloadable: true, content_hash: node.hash };
}

/** Routes that always return a file leave out the '.tag'. */
function fileMetadata(node) {
  const result = metadata(node);
  delete result['.tag'];
  return result;
}

const rpcRoutes = {
  '/2/users/get_current_account': ['account_info.read', account => account.info()],
  '/2/files/list_folder': ['files.metadata.read', (account, input) => account.list(input)],
  '/2/files/list_folder/continue': ['files.metadata.read', (account, input) => account.continue(input)],
  '/2/files/get_metadata': ['files.metadata.read', (account, input) => metadata(account.existing(input.path, 'path'))],
  '/2/files/delete': ['files.content.write', (account, input) => metadata(account.remove(input))],
  '/2/files/delete_v2': ['files.content.write', (account, input) => ({ metadata: metadata(account.remove(input)) })],
  '/2/sharing/create_shared_link_with_settings': ['sharing.write', (account, input) => account.share(input)],
  '/2/sharing/list_shared_links': ['sharing.read', (account, input) => account.sharedLinks(input)]
};

/** Bad input gets status 400 with a plain text message, before the route runs. */
function parseInput(route, text) {
  const bad = reason => new Refusal(400, 'Error in call to API function "' + route.slice(3) + '": ' + reason);
  let input;
  try { input = JSON.parse(text || 'null') || {}; } catch { throw bad('could not decode input as JSON'); }
  const pattern = route.endsWith('/list_folder') ? /^(\/|$)/ : /^\//;
  if (!/get_current_account|continue/.test(route) && !pattern.test(input.path ?? '-')) { throw bad('path: did not match pattern'); }
  for (const rev of [input.parent_rev, input.mode?.update]) {
    if (rev !== undefined && !/^[0-9a-f]{9,}$/.test(rev)) { throw bad('rev: did not match pattern'); }
  }
  return input;
}

class DropboxFake {
  constructor() {
    this.accounts = new Map();
    this.codes = new Map();
    this.refreshTokens = new Map();
    this.accessTokens = new Map();
  }

  addAccount(email) { this.accounts.set(email, new Account(email)); }

  /** Access tokens last four hours. This one is over now, so that the app has to use its refresh token. */
  expireToken(token) { this.accessTokens.get(token).expired = true; }

  authorizePage(query) {
    const redirect = new URL(query.get('redirect_uri'));
    const valid = query.get('response_type') === 'code' && query.get('client_id') && query.get('code_challenge_method') === 'S256' &&
      (redirect.protocol === 'https:' || redirect.hostname === 'localhost');
    if (!valid) { throw new Refusal(400, 'Invalid authorization request'); }
    return '<!doctype html><title>Dropbox (fake)</title><form method="post" action="?' + escapeHtml(query.toString()) + '">' +
      '<label>Email <input name="email"></label> <button>Allow</button></form>';
  }

  /** The person pressed Allow. Returns where the browser goes next. */
  allow(query, email) {
    if (!this.accounts.has(email)) { throw new Refusal(400, 'Unknown account'); }
    const code = random();
    this.codes.set(code, { account: this.accounts.get(email), scope: query.get('scope'), client: query.get('client_id'),
      redirect: query.get('redirect_uri'), challenge: query.get('code_challenge'), offline: query.get('token_access_type') === 'offline' });
    const target = new URL(query.get('redirect_uri'));
    target.searchParams.set('code', code);
    if (query.has('state')) { target.searchParams.set('state', query.get('state')); }
    return target.href;
  }

  token(form) {
    const invalid = description => new Refusal(400, { error: 'invalid_grant', error_description: description });
    const issue = grant => {
      const token = 'sl.' + random();
      this.accessTokens.set(token, { ...grant, expired: false });
      return { access_token: token, token_type: 'bearer', expires_in: 14400 };
    };
    if (form.get('grant_type') === 'refresh_token') {
      const grant = this.refreshTokens.get(form.get('refresh_token'));
      if (!grant || grant.client !== form.get('client_id')) { throw invalid('refresh token is invalid or revoked'); }
      // Dropbox does not send a new refresh token here: the old one stays valid.
      return issue(grant);
    }
    if (form.get('grant_type') !== 'authorization_code') { throw new Refusal(400, { error: 'unsupported_grant_type' }); }
    const grant = this.codes.get(form.get('code'));
    this.codes.delete(form.get('code'));
    if (!grant) { throw invalid("code doesn't exist or has expired"); }
    if (grant.redirect !== form.get('redirect_uri')) { throw invalid('redirect_uri mismatch'); }
    if (grant.client !== form.get('client_id')) { throw invalid('client_id mismatch'); }
    if (sha256(form.get('code_verifier') || '').toString('base64url') !== grant.challenge) { throw invalid('invalid code verifier'); }
    const answer = { ...issue(grant), scope: grant.scope, account_id: grant.account.id, uid: '1' };
    if (grant.offline) {
      answer.refresh_token = random();
      this.refreshTokens.set(answer.refresh_token, grant);
    }
    return answer;
  }

  authenticate(request, scope) {
    const unauthorized = tag => new Refusal(401, { error_summary: tag + '/...', error: { '.tag': tag } });
    const grant = this.accessTokens.get(request.headers.authorization?.replace(/^Bearer /, ''));
    if (!grant) { throw unauthorized('invalid_access_token'); }
    if (grant.expired) { throw unauthorized('expired_access_token'); }
    if (!grant.scope.split(' ').includes(scope)) {
      const refusal = unauthorized('missing_scope');
      refusal.body.error.required_scope = scope;
      throw refusal;
    }
    return grant.account;
  }

  /** Returns [status, headers, body]. An object is sent as JSON. */
  handle(request, body) {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    const headers = request.headers;
    if (pathname === '/oauth2/authorize') {
      if (request.method === 'POST') { return [302, { Location: this.allow(searchParams, new URLSearchParams(body.toString()).get('email')) }, '']; }
      return [200, { 'Content-Type': 'text/html; charset=utf-8' }, this.authorizePage(searchParams)];
    }
    if (pathname === '/oauth2/token' && request.method === 'POST') { return [200, {}, this.token(new URLSearchParams(body.toString()))]; }

    if (pathname === '/2/files/download') {
      const account = this.authenticate(request, 'files.content.read');
      const node = account.existing(parseInput(pathname, headers['dropbox-api-arg']).path, 'path');
      if (node.kind !== 'file') { throw refuse('path', 'not_file'); }
      const etag = 'W/"' + node.rev + '"';
      if (headers['if-none-match'] === etag) { return [304, { ETag: etag }, '']; }
      // Dropbox does not keep the content type of an upload.
      return [200, { 'Content-Type': 'application/octet-stream', ETag: etag, 'Dropbox-API-Result': headerJson(fileMetadata(node)) }, node.body];
    }
    if (request.method !== 'POST') { throw new Refusal(405, 'Method not allowed'); }
    if (pathname === '/2/files/upload') {
      const account = this.authenticate(request, 'files.content.write');
      if (headers['content-type'] !== 'application/octet-stream') { throw new Refusal(400, 'Bad HTTP "Content-Type" header'); }
      return [200, {}, fileMetadata(account.upload(parseInput(pathname, headers['dropbox-api-arg']), body))];
    }
    const [scope, run] = rpcRoutes[pathname] || [];
    if (!run) { throw new Refusal(404, 'Unknown API function'); }
    const account = this.authenticate(request, scope);
    if (body.length && !/^application\/json(; ?charset=utf-8)?$/i.test(headers['content-type'])) { throw new Refusal(400, 'Bad HTTP "Content-Type" header'); }
    return [200, {}, run(account, parseInput(pathname, body.toString()))];
  }

  answer(request, response, body) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Dropbox-API-Result, ETag, Retry-After',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': request.headers['access-control-request-headers'] || '*' };
    if (request.method === 'OPTIONS') { response.writeHead(200, cors).end(); return; }
    let result;
    try { result = this.handle(request, body); } catch (error) {
      if (!(error instanceof Refusal)) { console.error('Dropbox fake:', error); }
      result = [error.status || 500, {}, error.body || error.message];
    }
    const [status, headers, data] = result;
    const raw = typeof data === 'string' || Buffer.isBuffer(data);
    response.writeHead(status, { 'Content-Type': raw ? 'text/plain; charset=utf-8' : 'application/json', 'Cache-Control': 'no-cache', ...cors, ...headers });
    response.end(raw ? data : JSON.stringify(data));
  }

  async start(port) {
    this.server = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => this.answer(request, response, Buffer.concat(chunks)));
    });
    await new Promise((done, failed) => {
      this.server.once('error', failed);
      this.server.listen(port, 'localhost', done);
    });
  }

  stop() { return new Promise(done => { this.server.close(done); this.server.closeAllConnections(); }); }
}

module.exports = { DropboxFake };
