const { randomUUID } = require('node:crypto');
const { DropboxFake } = require('../servers/dropbox-fake.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

const providers = ['https://api.dropboxapi.com/', 'https://content.dropboxapi.com/', 'https://www.dropbox.com/'];
const writes = ['/2/files/upload', '/2/files/delete', '/2/files/delete_v2'];
const provider = url => providers.find(address => url.startsWith(address));

const typeCompared = 'After an upload with an unknown outcome or a conflict, rs.js compares the content type of the file on the storage. ' +
  'Dropbox always answers application/octet-stream, so rs.js reports a conflict although the contents are the same.';
const noType = 'Dropbox does not store a content type, and rs.js guesses one from the contents.';

module.exports = {
  server: 'A fake of the Dropbox API v2, because Dropbox has no server to run locally',

  async start({ workerIndex }) {
    const port = 18700 + workerIndex;
    const fake = new DropboxFake();
    await fake.start(port);
    return { fake, origin: 'http://localhost:' + port };
  },
  async stop({ fake }) { await fake.stop(); },

  async createAccount({ fake }) {
    const email = 'u' + randomUUID().slice(0, 8) + '@example.test';
    fake.addAccount(email);
    return { email };
  },

  async prepare({ page }) {
    await page.addInitScript(() => { window.storageTestOptions = { apiKeys: { dropbox: 'storage-test-app' } }; });
  },

  async connect({ page, handle, account }) {
    await page.evaluate(() => { window.rs.dropbox.connect(); });
    await page.waitForURL(url => url.origin === 'https://www.dropbox.com');
    await page.getByLabel('Email').fill(account.email);
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.waitForURL(url => url.origin !== 'https://www.dropbox.com');
    await page.waitForFunction(() => window.driverReady && window.rs.remote.connected);
    // End the first access token early, so that every scenario also goes through a token refresh.
    handle.fake.expireToken(await page.evaluate(() => window.rs.dropbox.token));
  },

  // Also true for the login pages, because the harness only sends these requests to the fake.
  isStorage: url => !!provider(url),
  // Dropbox uses POST for reading too.
  isWrite: request => writes.includes(new URL(request.url()).pathname),
  rewrite: (url, { origin }) => origin + '/' + url.slice(provider(url).length),

  known: {
    ...sharedBugsExcept('name with a JavaScript object property'),
    'offline edits survive a reload': typeCompared,
    'reload in the middle of an upload': typeCompared,
    'the answer to an upload is lost: new file': typeCompared,
    'the answer to an upload is lost: edit': typeCompared,
    'both make the same edit: no lasting difference': typeCompared,
    'create, edit and delete while offline': typeCompared + ' Also, rs.js only asks Dropbox for changes once per page load, so the other browser sees nothing.',
    'ten folders deep, and gone after deleting the only file': 'Dropbox keeps empty folders, and rs.js neither removes nor hides them.',
    'one keeps editing and the other sees every change without a reload':
      'src/dropbox.ts hooks into rs.syncCycle, which is now called setupSyncCycle, so it asks for changes only once per page load.',
    'content type with parameters': noType,
    'plain text keeps its type, also when it contains JSON': noType,
    'names that differ only in capitals': 'To Dropbox, Readme.txt and readme.txt are the same file.',
    'name with quotes, backslash and angle brackets': 'Dropbox refuses names with a backslash.'
  }
};
