import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';

// A real login at the Community Solid Server with LWS. Needs its built checkout and `npm run test:storage:build`.
const directory = process.env.LWS_CSS_SERVER_DIR;
const bundle = resolve(process.env.RS_BUNDLE || 'test/storage/.build/remotestorage-all.js');
const user = { email: 'fixture@example.test', password: crypto.randomUUID() };

const page = (issuer, app) => `<!doctype html><title>notes</title><script src="/rs.js"></script><script>
window.routes = [];
addEventListener('popstate', () => routes.push(location.pathname + location.search + location.hash));
window.rs = new RemoteStorage({ modules: [{ name: 'notes', builder: client => ({ exports: {
  read: async () => (await client.getFile('a.txt')).data, write: text => client.storeFile('text/plain', 'a.txt', text) } }) }] });
rs.access.claim('notes', 'rw'); rs.caching.enable('/notes/'); rs.on('error', error => console.warn(error.message));
rs.on('features-loaded', () => {
  if (window.resumed) { return; }
  rs.lws.configureOpenID({ issuer: '${issuer}', clientId: '${app}/client.json', redirectUri: '${app}/callback', idTokenSigningAlg: 'ES256' });
  window.resumed = rs.lws.handleIncomingRedirect();
});</script>`;

async function listen(handler) {
  const server = createServer(handler).listen(0, 'localhost');
  await once(server, 'listening');
  return { server, origin: 'http://localhost:' + server.address().port };
}

test('a reload keeps the LWS sign-in', { skip: !directory || !existsSync(bundle), timeout: 180000 }, async t => {
  const free = await listen();
  const issuer = free.origin + '/', storage = issuer + 'alice/';
  await new Promise(done => { free.server.close(done); });
  const { server, origin: app } = await listen((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    const [type, body] = pathname === '/rs.js' ? ['text/javascript', readFileSync(bundle)]
      : pathname === '/client.json' ? ['application/ld+json', JSON.stringify({ '@context': 'https://www.w3.org/ns/solid/oidc-context.jsonld',
        client_id: app + '/client.json', client_name: 'notes', redirect_uris: [app + '/callback'], grant_types: ['authorization_code'],
        response_types: ['code'], scope: 'openid', token_endpoint_auth_method: 'none' })]
        : ['text/html', page(issuer, app)];
    response.writeHead(200, { 'Content-Type': type }).end(body);
  });
  const temporary = await mkdtemp(join(tmpdir(), 'rs-css-reload-'));
  await writeFile(join(temporary, 'seed.json'), JSON.stringify([{ ...user, pods: [{ name: 'alice' }] }]));
  const child = spawn(process.execPath, [resolve(directory, 'bin/server.js'), '-c', 'config/solid-lws.json', '-f', join(temporary, 'pods'),
    '-b', issuer, '-p', new URL(issuer).port, '--seedConfig', join(temporary, 'seed.json')], { cwd: resolve(directory), stdio: 'ignore' });
  let browser;
  t.after(async () => {
    await browser?.close();
    server.close(); server.closeAllConnections();
    if (child.exitCode === null) { const stopped = once(child, 'exit'); child.kill(); await stopped; }
    await rm(temporary, { recursive: true, force: true });
  });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  for (const deadline = Date.now() + 90000; ; await delay(200)) {
    assert.ok(child.exitCode === null && Date.now() < deadline, 'the server must start');
    if (await fetch(storage, { headers: { Accept: 'application/lws+cid' } }).then(({ ok }) => ok, () => false)) { break; }
  }

  const context = await browser.newContext(), tab = await context.newPage();
  const logins = [];
  tab.on('request', request => { if (request.isNavigationRequest() && request.url().startsWith(issuer + '.oidc/auth?')) { logins.push(request.url()); } });
  const connected = () => tab.waitForFunction(() => window.rs?.remote?.connected, null, { timeout: 20000 });
  const signedOut = async () => {
    await tab.waitForFunction(() => window.resumed && !new URL(location.href).searchParams.has('state'), null, { timeout: 20000 });
    await tab.evaluate(() => window.resumed);
    assert.equal(await tab.evaluate(() => rs.remote.connected), false);
  };
  const connect = () => tab.evaluate(address => {
    rs.lws.setStorageURL(address);
    rs.lws.connect().catch(error => { if (!error.redirecting) { console.warn(error.message); } });
  }, storage);

  const stored = text => tab.waitForFunction(async expected => {
    await rs.sync.sync().catch(() => undefined);
    return (await rs.remote.get('/notes/a.txt')).body === expected;
  }, text, { timeout: 20000 });

  await tab.goto(app + '/');
  await signedOut();
  assert.equal(logins.length, 0, 'someone who never signed in stays in the app');
  await connect();
  await tab.locator('input[type=email]').fill(user.email);
  await tab.locator('input[type=password]').fill(user.password);
  await tab.getByRole('button', { name: 'Log in', exact: true }).click();
  await tab.getByRole('button', { name: 'Authorize', exact: true }).click();
  await connected();
  await tab.evaluate(() => rs.notes.write('kept'));
  await stored('kept');

  await t.test('and comes back to the same place in the app', async () => {
    await tab.goto(app + '/list?tag=a#second');
    await connected();
    assert.equal(tab.url(), app + '/list?tag=a#second');
    assert.deepEqual(await tab.evaluate(() => window.routes), ['/list?tag=a#second']);
    assert.equal(await tab.evaluate(() => rs.notes.read()), 'kept');
    await tab.evaluate(() => rs.notes.write('changed'));
    await stored('changed');
    assert.equal(logins.length, 2);
    const saved = await tab.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    assert.doesNotMatch(saved, /eyJ/, 'no token may be stored');
  });

  await t.test('and works again after another reload', async () => {
    await tab.reload();
    await connected();
    assert.equal(logins.length, 3);
  });

  await t.test('but the app opens as usual when the server cannot be reached', async () => {
    await tab.route(issuer + '**', route => route.abort());
    await tab.reload();
    await signedOut();
    assert.equal(await tab.evaluate(() => rs.notes.read()), 'changed');
    await tab.unroute(issuer + '**');
    await tab.reload();
    await connected();
  });

  await t.test('until the login at the server ends, and then asks once', async () => {
    await context.clearCookies();
    let before = logins.length;
    await tab.reload();
    await tab.waitForFunction(() => window.rs && !JSON.parse(localStorage.getItem('remotestorage:lws')).subject, null, { timeout: 20000 });
    await signedOut();
    assert.equal(logins.length, before + 1);
    before = logins.length;
    await tab.reload();
    await signedOut();
    assert.equal(logins.length, before, 'no more silent attempts');
    await connect();
    await tab.locator('input[type=password]').waitFor();
    await tab.locator('input[type=email]').fill(user.email);
    await tab.locator('input[type=password]').fill(user.password);
    await tab.getByRole('button', { name: 'Log in', exact: true }).click();
    await tab.getByRole('button', { name: 'Authorize', exact: true }).click();
    await connected();
  });

  await t.test('and disconnecting ends it, after which the app can connect again', async () => {
    const disconnect = () => tab.evaluate(() => new Promise(done => { rs.on('disconnected', done); rs.disconnect(); }));
    await disconnect();
    const before = logins.length;
    await tab.reload();
    await signedOut();
    assert.equal(logins.length, before);
    // The user is still signed in at the server, so this needs no password.
    await connect();
    await tab.waitForURL(app + '/callback');
    await connected();
    // Without a reload in between.
    await disconnect();
    await tab.waitForFunction(() => rs.lws && !rs.remote.connected);
    await connect();
    await tab.waitForURL(app + '/callback?**');
    await connected();
  });
});
