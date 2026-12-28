const { mkdtemp, rm } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { serverModule, startProcess } = require('../servers.cjs');
const { sharedBugs } = require('../known-bugs.cjs');

const password = 'storage-test-password';

module.exports = {
  server: 'Armadietto, a real remoteStorage server',
  unavailable: () => serverModule.missing('armadietto'),

  async start({ workerIndex }) {
    const port = 18100 + workerIndex;
    const origin = 'http://localhost:' + port;
    const data = await mkdtemp(join(tmpdir(), 'rs-armadietto-'));
    const stop = await startProcess(process.execPath,
      [join(__dirname, '../servers/armadietto.cjs'), serverModule.directory, String(port), data], { url: origin });
    return { stop, data, host: 'localhost:' + port, origin };
  },
  async stop({ stop, data }) {
    await stop();
    await rm(data, { recursive: true, force: true });
  },

  async createAccount({ origin }) {
    const name = 'u' + randomUUID().slice(0, 8);
    const response = await fetch(origin + '/signup', { method: 'POST',
      body: new URLSearchParams({ username: name, password, email: name + '@example.test' }) });
    if (!response.ok) { throw new Error('Armadietto signup failed: ' + response.status); }
    return { name };
  },

  async connect({ page, handle, account }) {
    await page.evaluate(address => window.rs.connect(address), account.name + '@' + handle.host);
    await page.waitForURL(url => url.origin === handle.origin);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.waitForURL(url => url.origin !== handle.origin);
    await page.waitForFunction(() => window.driverReady && window.rs.remote.connected);
  },

  isStorage: (url, { origin }) => url.startsWith(origin + '/storage/'),

  known: {
    ...sharedBugs,
    'name with a JavaScript object property': 'Armadietto 0.6.7 answers 412 to a new file named __proto__, as if it already existed.',
    'name with URL characters': 'Armadietto 0.6.7 returns percent-encoded names in folder listings.',
    'folder with an awkward name': 'Armadietto 0.6.7 returns percent-encoded names in folder listings.'
  },
  skip: {
    'name with quotes, backslash and angle brackets': 'Armadietto 0.6.7 does not accept this name.'
  }
};
