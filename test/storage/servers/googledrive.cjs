const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { freshServerModule } = require('../servers.cjs');

// google-drive-mock with what these tests need around it:
// - Google's sign-in page, and a Drive of its own for every account. The mock has
//   one Drive per process and fixed tokens.
// - Sharing a file with a link (permissions.insert), which the mock does not have.
// - Pages of 5 results. Google may return fewer than requested, and this makes
//   ordinary tests go through paging.
//
// The mock's author compares it with the real Google Drive. Not covered: shared
// drives, Google Docs, quotas, expired tokens, and the delay before a change
// shows up in listings and in the change feed.

const FOLDER = 'application/vnd.google-apps.folder';
const GOOGLE = 'https://www.googleapis.com';
const PAGE = '5';
const TOKEN = 'mock';

/** The consent page. The person picks an account by typing its address. */
function consentPage(params) {
  const escape = text => text.replace(/[&"<>]/g, character => '&#' + character.charCodeAt(0) + ';');
  const hidden = [...params].map(([name, value]) => '<input type="hidden" name="' + escape(name) + '" value="' + escape(value) + '">');
  return '<!doctype html><title>Google sign-in for tests</title><form action="/o/oauth2/allow">' + hidden.join('') +
    '<label>Email <input name="email"></label> <button>Allow</button></form>';
}

async function startGoogleDrive({ port, clientId }) {
  const origin = 'http://localhost:' + port;
  const drives = new Map(); // by email address
  const tokens = new Map();

  function newToken(email) {
    const token = 'ya29.' + randomBytes(20).toString('base64url');
    tokens.set(token, drives.get(email));
    return token;
  }

  function signIn(url, response) {
    const params = url.searchParams;
    if (params.get('client_id') !== clientId || params.get('response_type') !== 'token') {
      response.writeHead(400).end('invalid_request');
    } else if (url.pathname === '/o/oauth2/auth') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(consentPage(params));
    } else {
      const answer = new URLSearchParams({ access_token: newToken(params.get('email')), token_type: 'Bearer', expires_in: '3599', scope: params.get('scope') });
      if (params.has('state')) { answer.set('state', params.get('state')); }
      response.writeHead(302, { Location: params.get('redirect_uri') + '#' + answer }).end();
    }
  }

  const server = http.createServer((request, response) => {
    const url = new URL(request.url, origin);
    if (url.pathname.startsWith('/o/oauth2/')) { signIn(url, response); return; }
    const drive = tokens.get((request.headers.authorization || '').replace(/^Bearer /, ''));
    if (request.method === 'POST' && url.pathname.endsWith('/permissions')) {
      response.writeHead(drive ? 200 : 401, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' })
        .end(drive ? '{"kind":"drive#permission","id":"anyoneWithLink","type":"anyone","role":"reader","withLink":true}' : '{}');
      return;
    }
    for (const size of ['maxResults', 'pageSize']) { if (url.searchParams.has(size)) { url.searchParams.set(size, PAGE); } }
    request.url = url.pathname + url.search;
    if (drive) { request.headers.authorization = 'Bearer ' + TOKEN; }
    // Without a known token any Drive will do: they all refuse the request.
    (drive || freshApp())(request, response);
  });
  const freshApp = () => freshServerModule('google-drive-mock').createApp({ apiEndpoint: GOOGLE, tokens: { [TOKEN]: ['drive.file'] } });
  await new Promise((done, failed) => { server.once('error', failed); server.listen(port, 'localhost', done); });

  return {
    origin,
    /** A new account. Returns a function that calls its API. */
    createDrive(email) {
      drives.set(email, freshApp());
      const token = newToken(email);
      return async (method, path, { type = 'application/json', body } = {}) => {
        const response = await fetch(origin + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': type },
          body: type === 'application/json' && body ? JSON.stringify(body) : body });
        if (!response.ok) { throw new Error(method + ' ' + path + ': ' + response.status + ' ' + await response.text()); }
        return response.json();
      };
    },
    close: () => new Promise(done => { server.close(done); server.closeAllConnections(); })
  };
}

module.exports = { startGoogleDrive, FOLDER };
