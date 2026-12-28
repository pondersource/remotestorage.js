const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { serverModule, startProcess } = require('../servers.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

// These pass here: rs.js builds the listing itself, and a notification lets it see
// the other version before it uploads, so the upload is never refused.
const stillBroken = sharedBugsExcept('name with a JavaScript object property', 'both edit the same file: the app hears about both versions',
  'one deletes while the other edits: the edit is not lost silently');

const password = 'storage-test-password';
const settle = 30000;

// Solid tells rs.js about changes over WebSockets, which the harness does not see.
// Playwright passes them through here, so that offline also means no notifications.
const connections = new WeakMap();

async function json(url, { data, headers } = {}) {
  const response = await fetch(url, { method: data ? 'POST' : 'GET',
    headers: { Accept: 'application/json', ...(data && { 'Content-Type': 'application/json' }), ...headers },
    body: data && JSON.stringify(data) });
  if (!response.ok) { throw new Error(url + ' answered ' + response.status + ': ' + await response.text()); }
  return response.json();
}

module.exports = {
  server: 'Community Solid Server, a real Solid server, with its data in memory',
  unavailable: () => serverModule.missing('@solid/community-server'),

  async start({ workerIndex }) {
    const port = 18200 + workerIndex;
    const origin = 'http://localhost:' + port;
    // The default configuration keeps everything in memory, so nothing is left behind.
    const stop = await startProcess(process.execPath,
      [join(serverModule.path('@solid/community-server'), 'bin/server.js'), '--port', String(port),
        '--baseUrl', origin + '/', '--loggingLevel', 'warn'], { url: origin });
    return { stop, origin };
  },
  stop: ({ stop }) => stop(),

  async createAccount({ origin }) {
    const name = 'u' + randomUUID().slice(0, 8);
    const email = name + '@example.test';
    const account = await json(origin + '/.account/account/', { data: {} });
    const headers = { Authorization: 'CSS-Account-Token ' + account.authorization };
    const { controls } = await json(origin + '/.account/', { headers });
    await json(controls.password.create, { headers, data: { email, password } });
    // rs.js finds the pod through the storage link in the profile.
    await json(controls.account.pod, { headers, data: { name, settings: { linkStorage: true } } });
    return { email };
  },

  /** Called for every tab, but the tabs of one browser share their sockets here. */
  async prepare({ context }) {
    if (connections.has(context)) { return; }
    const connection = { offline: false, sockets: new Set() };
    connections.set(context, connection);
    await context.routeWebSocket(/\/\.notifications\//, socket => {
      if (connection.offline) { void socket.close(); return; }
      connection.sockets.add({ page: socket, server: socket.connectToServer() });
    });
  },

  async goOffline(device) {
    const connection = connections.get(device.context);
    connection.offline = true;
    await device.setFault(async ({ route }) => { await route.abort('internetdisconnected'); return true; });
    for (const { page, server } of connection.sockets) {
      await page.close();
      await server.close();
    }
    connection.sockets.clear();
  },
  async goOnline(device) {
    connections.get(device.context).offline = false;
    await device.setFault(undefined);
  },

  async connect({ page, handle, account }) {
    await page.evaluate(issuer => {
      window.rs.solid.setAuthURL(issuer);
      // Not awaited: this navigates away from the page.
      void window.rs.solid.connect();
    }, handle.origin);
    await page.waitForURL(url => url.origin === handle.origin);
    const email = page.locator('#email');
    const authorize = page.getByRole('button', { name: 'Authorize', exact: true });
    // The server's own login cookie outlives a disconnect, so the second time only the consent page appears.
    await email.or(authorize).first().waitFor();
    if (await email.isVisible()) {
      await email.fill(account.email);
      await page.locator('#password').fill(password);
      await page.getByRole('button', { name: 'Log in', exact: true }).click();
    }
    await authorize.click();
    await page.waitForURL(url => url.origin !== handle.origin);
    await page.waitForFunction(() => window.driverReady && window.rs.solid.getPodURLs()?.length, null, { timeout: settle });
    await page.evaluate(() => {
      if (!window.rs.solid.getPodURL()) { window.rs.solid.setPodURL(window.rs.solid.getPodURLs()[0]); }
    });
    await page.waitForFunction(() => window.rs.remote.connected);
  },

  // Pods are /<name>/. Login and accounts live under paths that start with a dot.
  isStorage: (url, { origin }) => url.startsWith(origin + '/') &&
    (!url.startsWith(origin + '/.') || url.startsWith(origin + '/.notifications/')),
  // Subscribing to notifications is a POST, but it does not change any data.
  isWrite: request => ['PUT', 'POST', 'PATCH', 'DELETE'].includes(request.method()) &&
    !request.url().includes('/.notifications/'),

  known: {
    ...stillBroken,
    'name with quotes, backslash and angle brackets': 'rs.js sends an apostrophe as %27. The server ' +
      'expects a plain apostrophe in the address that the login proof is for, and answers 401.',
    'content type with parameters': 'Community Solid Server 7.3.1 drops the quotes around parameter values.',
    'ten folders deep, and gone after deleting the only file': 'rs.js leaves the empty folders on the pod. ' +
      'It also watches at most 8 paths, so a deletion this deep takes a minute to arrive.'
  }
};
