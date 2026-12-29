const http = require('node:http');
const { finished } = require('node:stream/promises');
const { createHash, randomUUID } = require('node:crypto');
const { freshServerModule } = require('../servers.cjs');

/**
 * microsoft-onedrive-mock with what these tests need around it:
 * - Microsoft's sign-in service, as MSAL uses it, and a drive of its own for
 *   every account. The mock has one drive per process and fixed tokens.
 * - `@microsoft.graph.conflictBehavior=fail` on an upload. Microsoft documents it
 *   (api-reference/v1.0/resources/driveitem.md in
 *   https://github.com/microsoftgraph/microsoft-graph-docs-contrib), and the mock
 *   overwrites the file instead.
 * - The names and path lengths that OneDrive refuses, for the mock allows most.
 * - Pages of 5 children, where Graph has 200, so that ordinary tests go through paging.
 *
 * Requests arrive as /<real host>/<real path>, see `rewrite` in backends/onedrive.cjs.
 *
 * The mock's author compares it with the real OneDrive. Not covered: throttling,
 * quota, expiry of download links, token renewal and delays between Microsoft's servers.
 */
const GRAPH = 'graph.microsoft.com';
const LOGIN = 'login.microsoftonline.com';
// Every account downloads from a host of its own, so that a link, which carries no token, leads to its drive.
const DOWNLOADS = '.my.microsoftpersonalcontent.com';
const CONSUMERS = '9188040d-6c67-4c5b-b112-36a304b66dad'; // The tenant of all personal Microsoft accounts.
const SCOPE = 'Files.ReadWrite.AppFolder';
const PAGE_SIZE = '5';
const TOKEN = 'valid-token'; // The mock's own.
const CONFLICT = '@microsoft.graph.conflictBehavior';
// From Microsoft's support page "Restrictions and limitations in OneDrive and SharePoint".
const MAX_PATH = 400;
const REFUSED_NAMES = /^(\.lock|con|prn|aux|nul|com\d|lpt\d|desktop\.ini)$|_vti_|^~|^\s|\s$|["*:<>?/\\|]/i;

class GraphError extends Error {
  constructor(status, code) { super(code); Object.assign(this, { status, code }); }
}

/** The app folder of one account. */
class Drive {
  constructor(origin) {
    this.origin = origin;
    this.host = randomUUID().slice(0, 8) + DOWNLOADS;
    this.app = freshServerModule('microsoft-onedrive-mock').createApp();
    this.app.set('trust proxy', true);
    this.turn = Promise.resolve();
  }

  async call(path) {
    const response = await fetch(this.origin + '/' + this.host + path, { headers: { Authorization: 'Bearer ' + TOKEN } });
    return response.ok ? response.json() : undefined;
  }

  async handle(request, response, url) {
    const write = request.method !== 'GET';
    if (!write) { return this.forward(request, response, url); }
    // One at a time, for the mock answers after a random delay and the checks here must still hold by then.
    const turn = this.turn.then(async () => {
      await this.check(request, url);
      this.forward(request, response, url);
      await finished(response).catch(() => undefined);
    });
    this.turn = turn.catch(() => undefined);
    return turn;
  }

  /** What the real OneDrive refuses, and the mock does not. */
  async check(request, url) {
    const [, id, path = '', action] = url.pathname.match(/^\/v1\.0\/me\/drive\/items\/([^/:]+)(?::\/([^:]+))?:?(\/\w+)?$/) || [];
    const names = path.split('/').filter(Boolean).map(decodeURIComponent);
    const folder = action === '/children' && request.method === 'POST';
    if (folder) { names.push(request.body.name); }
    if (!folder && !(action === '/content' && names.length)) { return; }
    const start = await this.call('/v1.0/me/drive/items/' + id);
    const above = start?.parentReference.path ? start.parentReference.path.replace('/drive/root:', '') + '/' + encodeURIComponent(start.name) : '';
    if (('/Apps/rs.js storage tests' + decodeURIComponent(above) + '//' + names.join('/')).length > MAX_PATH ||
      names.some(name => name.length > 255 || REFUSED_NAMES.test(name)) || (folder && names.at(-1).endsWith('.'))) {
      throw new GraphError(400, 'invalidRequest');
    }
    if (!folder && url.searchParams.get(CONFLICT) === 'fail' && await this.call(url.pathname.replace(/:\/content$/, ''))) {
      throw new GraphError(409, 'nameAlreadyExists');
    }
  }

  forward(request, response, url) {
    if (request.method === 'GET' && url.pathname.endsWith('/children')) { url.searchParams.set('$top', PAGE_SIZE); }
    request.url = url.pathname + url.search;
    // The mock builds download links from the host, and links to the next page from the original address.
    request.originalUrl = 'https://' + GRAPH + request.url;
    Object.assign(request.headers, { host: this.host, 'x-forwarded-proto': 'https' });
    this.app(request, response);
  }
}

/** The authorization code flow with PKCE, as MSAL uses it. Tokens are not signed: a browser app does not check that. */
class SignIn {
  constructor(origin) {
    this.origin = origin;
    this.accounts = new Map();
    this.codes = new Map();
    this.tokens = new Map();
  }

  createAccount() {
    const account = { email: 'u' + randomUUID().slice(0, 8) + '@outlook.test', oid: randomUUID(), drive: new Drive(this.origin) };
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

function login(signIn, { method, url, body }) {
  switch (method + ' ' + url.pathname) {
  case 'GET /consumers/oauth2/v2.0/authorize': return { status: 200, body: signIn.page(url.searchParams), type: 'text/html' };
  case 'GET /consumers/fake-sign-in': return { status: 302, location: signIn.redirect(url.searchParams) };
  case 'POST /consumers/oauth2/v2.0/token': return { status: 200, json: signIn.exchange(new URLSearchParams(body.toString())) };
  // MSAL knows the OpenID configuration and instance discovery of this host by heart and does not ask for them.
  default: throw new GraphError(404, 'invalid_request');
  }
}

async function startOneDrive(port) {
  const origin = 'http://127.0.0.1:' + port;
  const signIn = new SignIn(origin);
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) { chunks.push(chunk); }
    const body = Buffer.concat(chunks);
    const url = new URL('https:/' + request.url);
    let answer;
    try {
      if (url.hostname === LOGIN) { answer = login(signIn, { method: request.method, url, body }); }
      else {
        let drive = [...signIn.accounts.values()].find(account => account.drive.host === url.hostname)?.drive;
        if (url.hostname === GRAPH) {
          drive = signIn.tokens.get((request.headers.authorization || '').replace(/^Bearer /, ''))?.drive;
          request.headers.authorization = 'Bearer ' + TOKEN;
        }
        if (!drive) { throw new GraphError(401, 'InvalidAuthenticationToken'); }
        // The mock takes a body that was already read.
        request.rawBody = body;
        request.body = /^application\/json/.test(request.headers['content-type']) && !url.pathname.endsWith('/content') ? JSON.parse(body) : body;
        await drive.handle(request, response, url);
        return;
      }
    } catch (error) {
      if (!(error instanceof GraphError)) { console.error(error); }
      const code = error.code || 'generalException';
      answer = { status: error.status || 500, json: url.hostname === LOGIN ? { error: code } : { error: { code, message: code } } };
    }
    const headers = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    if (answer.location) { headers.Location = answer.location; }
    if (answer.json) { headers['Content-Type'] = 'application/json'; }
    if (answer.type) { headers['Content-Type'] = answer.type; }
    response.writeHead(answer.status, headers).end(answer.json ? JSON.stringify(answer.json) : answer.body);
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', done); });
  return {
    origin,
    isHost: name => name === GRAPH || name === LOGIN || name.endsWith(DOWNLOADS),
    createAccount: () => signIn.createAccount(),
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startOneDrive };
