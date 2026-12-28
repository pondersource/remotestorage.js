const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');

// A fake of the part of Google Drive that src/googledrive.ts and
// src/googledrive-changes.ts use. It follows the public discovery documents
// (www.googleapis.com/discovery/v1/apis/drive/v2/rest, and v3 for the change
// feed) and Google's guide to resumable uploads.
//
// Google does not document these points, so they are assumptions:
// - If-Match is checked on every request that carries it: when an upload session
//   starts, when its bytes arrive, and on delete.
// - The MIME type is stored exactly as sent, with its parameters.
// - A folder's etag does not change when its children do, and only the child
//   appears in the change feed.
//
// Not covered: uploads in chunks, multipart uploads, shared drives, revisions,
// Google Docs, quotas, expired tokens, limits on titles, and the delay before a
// change shows up in listings and in the change feed.

const FOLDER = 'application/vnd.google-apps.folder';
const GOOGLE = 'https://www.googleapis.com';
// Google may return fewer results than requested. Small pages exercise paging.
const PAGE = 5;

class ApiError extends Error {
  constructor(code, reason, message) { super(message); Object.assign(this, { code, reason }); }
}
const notFound = id => new ApiError(404, 'notFound', 'File not found: ' + id);
const invalid = message => new ApiError(400, 'invalid', message);

/** The files of one Google account. */
class Drive {
  constructor(email) {
    this.email = email;
    this.files = new Map();
    this.sessions = new Map();
    // The number of the latest change per file. Drive reports a file once, however often it changed.
    this.changes = new Map();
    this.lastChange = 1;
    this.root = this.insert({ title: 'My Drive', mimeType: FOLDER, parents: [] }).id;
  }

  /** Names need not be unique: every insert makes another file. */
  insert({ title = 'Untitled', mimeType, parents, trashed = false }, content) {
    const parent = parents ? parents[0]?.id : 'root';
    const file = { id: '1' + randomBytes(16).toString('base64url'), title, content, trashed, permissions: [], version: 0,
      mimeType: mimeType || 'application/octet-stream', parent: parent && this.get(parent).id, order: this.files.size };
    this.files.set(file.id, file);
    this.changed(file);
    return file;
  }

  get(id) {
    const file = this.files.get(id === 'root' ? this.root : id);
    if (!file) { throw notFound(id); }
    return file;
  }

  changed(file) {
    file.version++;
    file.etag = '"' + createHash('md5').update(file.id + file.version).digest('base64url') + '"';
    this.report(file.id);
  }

  report(id) {
    this.changes.delete(id);
    this.changes.set(id, ++this.lastChange);
  }

  children(id) { return [...this.files.values()].filter(file => file.parent === id); }

  /** Permanent, and including everything in a folder. */
  remove(file) {
    for (const child of this.children(file.id)) { this.remove(child); }
    this.files.delete(file.id);
    this.report(file.id);
  }

  /** Everything in a trashed folder counts as trashed too. */
  isTrashed(file) { return file.trashed || (!!file.parent && this.isTrashed(this.get(file.parent))); }

  resource(file) {
    const common = { kind: 'drive#file', id: file.id, etag: file.etag, title: file.title, mimeType: file.mimeType,
      version: String(file.version), labels: { trashed: this.isTrashed(file) }, permissions: file.permissions,
      parents: file.parent ? [{ kind: 'drive#parentReference', id: file.parent, isRoot: file.parent === this.root }] : [],
      alternateLink: 'https://drive.google.com/file/d/' + file.id + '/view' };
    if (file.mimeType === FOLDER) { return common; }
    return { ...common, fileSize: String(file.content.length), md5Checksum: createHash('md5').update(file.content).digest('hex'),
      downloadUrl: GOOGLE + '/drive/v2/files/' + file.id + '?alt=media&source=downloadUrl',
      webContentLink: 'https://drive.google.com/uc?id=' + file.id + '&export=download' };
  }
}

/** Partial responses: `fields=a,b(c,d)`. */
function select(value, fields) {
  if (!fields) { return value; }
  const parts = fields.match(/[^,(]+(\([^)]*\))?/g);
  const pick = object => Object.fromEntries(parts.flatMap(part => {
    const [, name, inner] = part.match(/^([^(]+)(?:\((.*)\))?$/);
    if (!(name in object)) { return []; }
    const child = object[name];
    return [[name, Array.isArray(child) ? child.map(item => select(item, inner)) : select(child, inner)]];
  }));
  return pick(value);
}

function checkMatch(request, file) {
  const expected = request.headers['if-match'];
  if (expected && expected !== '*' && expected !== file.etag) {
    throw new ApiError(412, 'conditionNotMet', 'Precondition Failed');
  }
}

function parseJson(body) {
  try { return JSON.parse(body.toString() || '{}'); } catch { throw new ApiError(400, 'parseError', 'Parse Error'); }
}

/** files.list. Trashed files are included unless the query leaves them out. */
function listFiles(drive, params) {
  const match = /^'([^']+)' in parents(?: and trashed ?= ?(true|false))?$/.exec(params.get('q') || '');
  if (!match) { throw invalid('The fake does not know this query: ' + params.get('q')); }
  const [, parent, trashed] = match;
  const token = params.get('pageToken');
  // Newest first. The token names the last file of the previous page, so files that arrive in between do no harm.
  const before = token === null ? Infinity : Number(token.replace(/^page-/, ''));
  if (Number.isNaN(before)) { throw invalid('Invalid Value'); }
  const found = drive.children(drive.get(parent).id).reverse()
    .filter(file => file.order < before && (!trashed || String(drive.isTrashed(file)) === trashed));
  const page = found.slice(0, Math.min(PAGE, Number(params.get('maxResults') || 100)));
  return { kind: 'drive#fileList', incompleteSearch: false, items: page.map(file => drive.resource(file)),
    ...(found.length > page.length ? { nextPageToken: 'page-' + page.at(-1).order } : {}) };
}

/** changes.list of API v3. */
function listChanges(drive, params) {
  const token = Number(params.get('pageToken') || NaN);
  if (!Number.isInteger(token)) { throw invalid('Invalid Value'); }
  const found = [...drive.changes].filter(([, number]) => number >= token);
  const page = found.slice(0, Math.min(PAGE, Number(params.get('pageSize') || 100)));
  return { kind: 'drive#changeList',
    changes: page.map(([fileId]) => ({ kind: 'drive#change', changeType: 'file', fileId, removed: !drive.files.has(fileId) })),
    ...(found.length > page.length ? { nextPageToken: String(found[page.length][1]) } : { newStartPageToken: String(drive.lastChange + 1) }) };
}

/** Opens an upload session. Nothing is stored until the bytes arrive at the address in Location. */
function openUpload(drive, request, id, body) {
  if (id) { checkMatch(request, drive.get(id)); }
  const session = randomBytes(12).toString('hex');
  drive.sessions.set(session, { id, metadata: parseJson(body) });
  return { status: 200, headers: { Location: GOOGLE + '/upload/drive/v2/files' + (id ? '/' + id : '') +
    '?uploadType=resumable&upload_id=' + session } };
}

function finishUpload(drive, request, sessionId, body) {
  const session = drive.sessions.get(sessionId);
  if (!session) { throw notFound(sessionId); }
  if (request.headers['content-range']) { throw invalid('The fake does not support uploads in chunks.'); }
  // A session that is complete answers with the file again and stores nothing.
  if (session.done) { return drive.resource(drive.get(session.done)); }
  const mimeType = session.metadata.mimeType || request.headers['content-type'];
  let file;
  if (session.id) {
    file = drive.get(session.id);
    checkMatch(request, file);
    Object.assign(file, { content: body, mimeType, title: session.metadata.title || file.title });
    drive.changed(file);
  } else { file = drive.insert({ ...session.metadata, mimeType }, body); }
  session.done = file.id;
  return drive.resource(file);
}

function insertPermission(drive, file, body) {
  const permission = parseJson(body);
  file.permissions.push({ kind: 'drive#permission', id: permission.type === 'anyone' ? 'anyoneWithLink' : randomBytes(6).toString('hex'), ...permission });
  drive.changed(file);
  return file.permissions.at(-1);
}

/** Returns the resource to send, or { status, headers, content } for an answer that is not JSON. */
function callApi(drive, request, url, body) {
  const params = url.searchParams;
  const path = url.pathname;
  const route = request.method + ' ' + path.replace(/\/files\/[^/]+/, '/files/ID');
  const id = decodeURIComponent(/\/files\/([^/]+)/.exec(path)?.[1] || '');
  if (path.startsWith('/upload/')) {
    if (params.get('uploadType') !== 'resumable') { throw invalid('The fake only supports resumable uploads.'); }
    if (request.method === 'PUT' && params.has('upload_id')) { return finishUpload(drive, request, params.get('upload_id'), body); }
  }
  switch (route) {
    case 'GET /drive/v2/about':
      return { kind: 'drive#about', rootFolderId: drive.root, user: { kind: 'drive#user', displayName: 'Test', emailAddress: drive.email } };
    case 'GET /drive/v2/files': return listFiles(drive, params);
    case 'GET /drive/v2/files/ID': {
      const file = drive.get(id);
      if (params.get('alt') !== 'media') { return drive.resource(file); }
      if (!file.content) { throw new ApiError(403, 'fileNotDownloadable', 'Only files with binary content can be downloaded.'); }
      return { status: 200, headers: { 'Content-Type': file.mimeType }, content: file.content };
    }
    case 'POST /drive/v2/files': {
      const metadata = parseJson(body);
      return drive.resource(drive.insert(metadata, metadata.mimeType === FOLDER ? undefined : Buffer.alloc(0)));
    }
    case 'POST /upload/drive/v2/files': return openUpload(drive, request, undefined, body);
    case 'PUT /upload/drive/v2/files/ID': return openUpload(drive, request, id, body);
    case 'DELETE /drive/v2/files/ID': {
      const file = drive.get(id);
      checkMatch(request, file);
      drive.remove(file);
      return { status: 204, headers: {} };
    }
    case 'POST /drive/v2/files/ID/permissions': return insertPermission(drive, drive.get(id), body);
    case 'GET /drive/v3/changes/startPageToken':
      return { kind: 'drive#startPageToken', startPageToken: String(drive.lastChange + 1) };
    case 'GET /drive/v3/changes': return listChanges(drive, params);
    default: throw notFound(route);
  }
}

/** The consent page. The person picks an account by typing its address. */
function consentPage(params) {
  const escape = text => text.replace(/[&"<>]/g, character => '&#' + character.charCodeAt(0) + ';');
  const hidden = [...params].map(([name, value]) => '<input type="hidden" name="' + escape(name) + '" value="' + escape(value) + '">');
  return '<!doctype html><title>Fake Google sign-in</title><form action="/o/oauth2/allow">' + hidden.join('') +
    '<label>Email <input name="email"></label> <button>Allow</button></form>';
}

async function startFake({ port, clientId }) {
  const accounts = new Map();
  const tokens = new Map();

  function signIn(url, response) {
    const params = url.searchParams;
    if (params.get('client_id') !== clientId || params.get('response_type') !== 'token') {
      response.writeHead(400).end('invalid_request');
    } else if (url.pathname === '/o/oauth2/auth') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(consentPage(params));
    } else {
      const token = 'ya29.' + randomBytes(20).toString('base64url');
      tokens.set(token, accounts.get(params.get('email')));
      const answer = new URLSearchParams({ access_token: token, token_type: 'Bearer', expires_in: '3599', scope: params.get('scope') });
      if (params.has('state')) { answer.set('state', params.get('state')); }
      response.writeHead(302, { Location: params.get('redirect_uri') + '#' + answer }).end();
    }
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost:' + port);
    if (url.pathname.startsWith('/o/oauth2/')) { signIn(url, response); return; }
    const cors = { 'Access-Control-Allow-Origin': request.headers.origin || '*', 'Access-Control-Expose-Headers': 'Location, ETag', 'Cache-Control': 'no-store' };
    try {
      const chunks = [];
      for await (const chunk of request) { chunks.push(chunk); }
      const drive = tokens.get((request.headers.authorization || '').replace(/^Bearer /, ''));
      if (!drive) { throw new ApiError(401, 'authError', 'Invalid Credentials'); }
      const answer = callApi(drive, request, url, Buffer.concat(chunks));
      if (answer.status) {
        response.writeHead(answer.status, { ...cors, ...answer.headers }).end(answer.content);
      } else {
        response.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=UTF-8' })
          .end(JSON.stringify(select(answer, url.searchParams.get('fields'))));
      }
    } catch (error) {
      const code = error.code >= 400 ? error.code : 500;
      const details = { domain: 'global', reason: error.reason || 'internalError', message: error.message };
      response.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=UTF-8' })
        .end(JSON.stringify({ error: { errors: [details], code, message: error.message } }));
    }
  });
  await new Promise((done, failed) => { server.once('error', failed); server.listen(port, 'localhost', done); });

  return {
    origin: 'http://localhost:' + port,
    createDrive(email) {
      const drive = new Drive(email);
      accounts.set(email, drive);
      return drive;
    },
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startFake, FOLDER };
