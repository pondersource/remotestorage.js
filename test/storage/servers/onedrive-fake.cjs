const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');

/**
 * A fake of the parts of Microsoft Graph and the Microsoft sign-in service that
 * src/onedrive.ts uses, kept in memory. It follows
 * https://github.com/microsoftgraph/microsoft-graph-docs-contrib
 * (concepts/onedrive-addressing-driveitems.md, concepts/errors.md and
 * api-reference/v1.0: resources/driveitem.md, api/driveitem-*.md).
 *
 * Requests arrive as /<real host>/<real path>, see `rewrite` in backends/onedrive.cjs.
 *
 * Not covered: throttling, quota, upload sessions, delta queries, sharing, moves,
 * expiry of download links, token renewal and delays between Microsoft's servers.
 * The documentation does not say what a PUT with If-Match does when the file is
 * gone. The fake answers 412, as HTTP (RFC 9110) prescribes.
 */
const GRAPH = 'https://graph.microsoft.com/v1.0';
const DOWNLOADS = 'public.dm.files.1drv.com';
const CONSUMERS = '9188040d-6c67-4c5b-b112-36a304b66dad'; // The tenant of all personal Microsoft accounts.
const SCOPE = 'Files.ReadWrite.AppFolder';
// Graph pages at 200 items. A small page makes ordinary tests go through @odata.nextLink.
const PAGE_SIZE = 5;
// From Microsoft's support page "Restrictions and limitations in OneDrive and SharePoint".
const MAX_PATH = 400;
const REFUSED_NAMES = /^(\.lock|con|prn|aux|nul|com\d|lpt\d|desktop\.ini)$|_vti_|^~|^\s|\s$|["*:<>?/\\|]/i;

class GraphError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}
const notFound = () => new GraphError(404, 'itemNotFound');

/** The app folder of one account. */
class Drive {
  constructor() {
    this.cid = randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase();
    this.items = new Map();
    this.downloads = new Map();
    this.root = this.add(undefined, 'rs.js storage tests', { children: new Map() });
  }

  add(parent, name, content) {
    // Ids of personal accounts contain an exclamation mark.
    const item = { id: this.cid + '!' + (this.items.size + 101), guid: randomUUID().toUpperCase(), name, parent, change: 1, contentChange: 1, ...content };
    this.items.set(item.id, item);
    // Names keep their capitals, but two names that differ only in capitals are the same name.
    parent?.children.set(name.toLowerCase(), item);
    this.touchParents(item);
    return item;
  }

  /** The cTag of a folder follows everything below it. Its eTag does not. */
  touchParents(item) {
    for (let folder = item.parent; folder; folder = folder.parent) { folder.contentChange++; }
  }

  byId(id) {
    const item = this.items.get(id);
    if (!item || item.deleted) { throw notFound(); }
    return item;
  }

  /** The item at a path below `item`, or undefined. */
  find(item, names) {
    for (const name of names) { item = item?.children?.get(name.toLowerCase()); }
    return item;
  }

  checkName(parent, name, isFolder) {
    let length = '/Apps'.length + name.length + 1;
    for (let folder = parent; folder; folder = folder.parent) { length += folder.name.length + 1; }
    if (!name || name.length > 255 || length > MAX_PATH || REFUSED_NAMES.test(name) || (isFolder && name.endsWith('.'))) {
      throw new GraphError(400, 'invalidRequest');
    }
  }

  createFolder(parent, { name, folder, '@microsoft.graph.conflictBehavior': behavior }) {
    if (!folder || behavior !== 'fail') { throw new GraphError(501, 'notSupported'); }
    this.checkName(parent, name, true);
    if (this.find(parent, [name])) { throw new GraphError(409, 'nameAlreadyExists'); }
    return this.add(parent, name, { children: new Map() });
  }

  upload(start, names, body, { ifMatch, behavior = 'replace' }) {
    const parent = this.find(start, names.slice(0, -1));
    const name = names.at(-1);
    if (!parent?.children) { throw new GraphError(409, 'invalidRequest'); }
    this.checkName(parent, name, false);
    const item = this.find(parent, [name]);
    if (ifMatch) { this.checkMatch(item, ifMatch); }
    if (!item) { return { status: 201, item: this.add(parent, name, { body }) }; }
    if (behavior === 'fail' || item.children) { throw new GraphError(409, 'nameAlreadyExists'); }
    item.body = body;
    item.change++;
    item.contentChange++;
    this.touchParents(item);
    return { status: 200, item };
  }

  delete(item, ifMatch) {
    if (ifMatch) { this.checkMatch(item, ifMatch); }
    // Deleting the last file of a folder leaves the folder.
    item.parent.children.delete(item.name.toLowerCase());
    const mark = target => { target.deleted = true; target.children?.forEach(mark); };
    mark(item);
    this.touchParents(item);
  }

  eTag(item) { return '"{' + item.guid + '},' + item.change + '"'; }
  cTag(item) { return '"c:{' + item.guid + '},' + item.contentChange + '"'; }

  checkMatch(item, ifMatch) {
    if (!/^("[^"]*"|\*)$/.test(ifMatch)) { throw new GraphError(400, 'invalidRequest'); }
    if (!item || ![this.eTag(item), this.cTag(item), '*'].includes(ifMatch)) { throw new GraphError(412, 'resourceModified'); }
  }

  describe(item) {
    const result = { id: item.id, name: item.name, eTag: this.eTag(item), cTag: this.cTag(item) };
    if (item.parent) { result.parentReference = { id: item.parent.id }; }
    if (item.children) { return { ...result, folder: { childCount: item.children.size } }; }
    const ticket = randomUUID();
    this.downloads.set(ticket, item);
    return { ...result, size: item.body.length, file: {}, '@microsoft.graph.downloadUrl': 'https://' + DOWNLOADS + '/' + this.cid + '/' + ticket };
  }

  children(folder, skip = '') {
    if (!folder.children) { throw new GraphError(400, 'invalidRequest'); }
    const rest = [...folder.children].filter(([key]) => key > skip).sort(([a], [b]) => a < b ? -1 : 1);
    const page = rest.slice(0, PAGE_SIZE);
    const result = { value: page.map(([, item]) => this.describe(item)) };
    if (rest.length > PAGE_SIZE) {
      result['@odata.nextLink'] = GRAPH + '/me/drive/items/' + encodeURIComponent(folder.id) +
        '/children?$skiptoken=' + encodeURIComponent(page.at(-1)[0]);
    }
    return result;
  }
}

/** The authorization code flow with PKCE, as MSAL uses it. Tokens are not signed: a browser app does not check that. */
class SignIn {
  constructor() {
    this.accounts = new Map();
    this.codes = new Map();
    this.tokens = new Map();
  }

  createAccount() {
    const account = { email: 'u' + randomUUID().slice(0, 8) + '@outlook.test', oid: randomUUID(), drive: new Drive() };
    this.accounts.set(account.email, account);
    return account;
  }

  /** The page where a person picks an account. It opens in the popup. */
  page(params) {
    if (params.get('response_type') !== 'code' || params.get('code_challenge_method') !== 'S256' || !params.get('scope').includes(SCOPE)) {
      throw new GraphError(400, 'invalid_request');
    }
    const hidden = ['client_id', 'redirect_uri', 'state', 'nonce', 'code_challenge']
      .map(name => `<input type="hidden" name="${name}" value="${params.get(name).replace(/[&"<]/g, character => `&#${character.charCodeAt(0)};`)}">`);
    return '<!doctype html><title>Sign in</title><form action="/consumers/fake-sign-in">' + hidden.join('') +
      '<label>Email <input name="email"></label><button>Next</button></form>';
  }

  /** Back to the app, with the code in the fragment. */
  redirect(params) {
    if (!this.accounts.has(params.get('email'))) { throw new GraphError(400, 'invalid_request'); }
    const code = randomUUID();
    this.codes.set(code, params);
    return params.get('redirect_uri') + '#' + new URLSearchParams({ code, state: params.get('state') });
  }

  exchange(form) {
    const request = this.codes.get(form.get('code'));
    this.codes.delete(form.get('code'));
    const challenge = createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
    if (!request || request.get('code_challenge') !== challenge || request.get('client_id') !== form.get('client_id') ||
      request.get('redirect_uri') !== form.get('redirect_uri')) { throw new GraphError(400, 'invalid_grant'); }
    const account = this.accounts.get(request.get('email'));
    const token = randomUUID();
    this.tokens.set(token, account);
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { ver: '2.0', iss: 'https://login.microsoftonline.com/' + CONSUMERS + '/v2.0', aud: form.get('client_id'),
      sub: account.oid, oid: account.oid, tid: CONSUMERS, preferred_username: account.email, name: 'Storage Test',
      nonce: request.get('nonce'), iat: now, nbf: now, exp: now + 3600 };
    return { token_type: 'Bearer', scope: SCOPE, expires_in: 3600, access_token: token, refresh_token: randomUUID(),
      id_token: encode({ alg: 'none', typ: 'JWT' }) + '.' + encode(claims) + '.',
      client_info: encode({ uid: account.oid, utid: CONSUMERS }) };
  }
}

function graph(signIn, { method, url, headers, body }) {
  const drive = signIn.tokens.get((headers.authorization || '').replace(/^Bearer /, ''))?.drive;
  if (!drive) { throw new GraphError(401, 'unauthenticated'); }
  const path = url.pathname.replace(/^\/v1\.0/, '');
  if (method === 'GET' && path === '/me/drive/special/approot') { return { status: 200, json: drive.describe(drive.root) }; }

  // /me/drive/items/{id}, with an optional ":/path/below/it" and an optional "/children" or "/content".
  const match = path.match(/^\/me\/drive\/items\/([^/:]+)(?::\/([^:]+?)(?::(\/content|\/children))?|(\/children))?$/);
  if (!match) { throw new GraphError(501, 'notSupported'); }
  const start = drive.byId(decodeURIComponent(match[1]));
  const names = match[2] ? match[2].split('/').map(decodeURIComponent) : [];
  const action = method + ' ' + (match[3] || match[4] || '');
  if (action === 'PUT /content' && names.length) {
    const { status, item } = drive.upload(start, names, body, {
      ifMatch: headers['if-match'], behavior: url.searchParams.get('@microsoft.graph.conflictBehavior') || undefined });
    return { status, json: drive.describe(item) };
  }
  const item = drive.find(start, names);
  if (!item) { throw notFound(); }
  switch (action) {
  case 'GET ': return { status: 200, json: drive.describe(item) };
  case 'GET /children': return { status: 200, json: drive.children(item, url.searchParams.get('$skiptoken') || undefined) };
  case 'POST /children': return { status: 201, json: drive.describe(drive.createFolder(item, JSON.parse(body))) };
  case 'DELETE ': drive.delete(item, headers['if-match']); return { status: 204 };
  default: throw new GraphError(501, 'notSupported');
  }
}

function download(signIn, { method, url, headers }) {
  // The link carries its own permission and does not support a CORS preflight.
  if (method !== 'GET' || headers.authorization) { throw new GraphError(400, 'invalidRequest'); }
  const [, cid, ticket] = url.pathname.split('/');
  const drive = [...signIn.accounts.values()].find(account => account.drive.cid === cid)?.drive;
  const item = drive?.downloads.get(ticket);
  if (!item || item.deleted) { throw notFound(); }
  return { status: 200, body: item.body, type: 'application/octet-stream' };
}

function login(signIn, { method, url, body }) {
  switch (method + ' ' + url.pathname) {
  case 'GET /consumers/oauth2/v2.0/authorize': return { status: 200, body: signIn.page(url.searchParams), type: 'text/html' };
  case 'GET /consumers/fake-sign-in': return { status: 302, location: signIn.redirect(url.searchParams) };
  case 'POST /consumers/oauth2/v2.0/token': return { status: 200, json: signIn.exchange(new URLSearchParams(body.toString())) };
  // MSAL knows the OpenID configuration and instance discovery of this host by heart and does not ask for them.
  default: throw new GraphError(404, 'invalid_request');
  }
}

const hosts = { 'graph.microsoft.com': graph, 'login.microsoftonline.com': login, [DOWNLOADS]: download };

async function startOneDrive(port) {
  const signIn = new SignIn();
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    const url = new URL('https:/' + request.url);
    let answer;
    try {
      answer = hosts[url.hostname](signIn, { method: request.method, url, headers: request.headers, body: Buffer.concat(chunks) });
    } catch (error) {
      if (!(error instanceof GraphError)) { console.error(error); }
      const code = error.code || 'generalException';
      answer = { status: error.status || 500, json: url.hostname.startsWith('login.') ? { error: code } : { error: { code, message: code } } };
    }
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    if (answer.location) { headers.Location = answer.location; }
    if (answer.json) { headers['Content-Type'] = 'application/json'; }
    if (answer.type) { headers['Content-Type'] = answer.type; }
    response.writeHead(answer.status, headers).end(answer.json ? JSON.stringify(answer.json) : answer.body);
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', done); });
  return {
    origin: 'http://127.0.0.1:' + port,
    hosts: Object.keys(hosts),
    createAccount: () => signIn.createAccount(),
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startOneDrive };
