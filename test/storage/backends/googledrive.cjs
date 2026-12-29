const { randomUUID } = require('node:crypto');
const { startGoogleDrive, FOLDER } = require('../servers/googledrive.cjs');
const { serverModule } = require('../servers.cjs');

const clientId = 'storage-test.apps.googleusercontent.com';
const google = /^https:\/\/(www\.googleapis|accounts\.google)\.com(?=\/)/;

module.exports = {
  server: 'google-drive-mock 1.3.3, an open source copy of the Google Drive API. The sign-in page is ours. Google offers no local server.',

  unavailable: () => serverModule.missing('google-drive-mock'),
  start: ({ workerIndex }) => startGoogleDrive({ port: 18800 + workerIndex, clientId }),
  stop: handle => handle.close(),

  /** A Drive without remoteStorage data, but with the personal files that people have. */
  async createAccount(handle) {
    const email = randomUUID().slice(0, 8) + '@example.test';
    const call = handle.createDrive(email);
    const insert = (title, parent) => call('POST', '/upload/drive/v2/files?uploadType=multipart', { type: 'multipart/related; boundary=part',
      body: ['', 'Content-Type: application/json', '', JSON.stringify({ title, parents: parent && [{ id: parent }] }),
        '--part', 'Content-Type: text/plain', '', 'personal', '--part--'].join('\r\n').replace(/^/, '--part') });
    const oldFolder = await call('POST', '/drive/v2/files', { body: { title: 'remotestorage', mimeType: FOLDER } });
    await insert('old.txt', oldFolder.id);
    await call('POST', '/drive/v2/files/' + oldFolder.id + '/trash');
    for (const title of ['Holiday', 'Holiday', 'Invoice 12/2025', 'remotestorage', 'a', 'b']) { await insert(title); }
    return { email };
  },

  prepare: ({ page }) => page.addInitScript(id => { window.storageTestOptions = { apiKeys: { googledrive: id } }; }, clientId),

  async connect({ page, account }) {
    await page.evaluate(() => window.rs.googledrive.connect());
    await page.waitForURL(/^https:\/\/accounts\.google\.com\//);
    await page.getByLabel('Email').fill(account.email);
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.waitForURL(/^http:\/\/localhost:/);
    await page.waitForFunction(() => window.driverReady && window.rs.remote.connected);
  },

  isStorage: url => google.test(url),
  rewrite: (url, handle) => url.replace(google, handle.origin),

  // An edit is one PUT. For a new file a resumable upload first asks for an address, and
  // that stores nothing. The PUT of the bytes to that address (it has an upload_id) commits.
  // Creating a folder is left out, or the faults would hit the folder
  // /remotestorage/ of a new account and never the upload itself.
  isWrite(request) {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/upload/')) { return request.method() === 'PUT' && (url.searchParams.has('upload_id') || url.searchParams.get('uploadType') === 'multipart'); }
    return request.method() === 'DELETE' || (request.method() === 'POST' && url.pathname.endsWith('/permissions'));
  },

  known: {}
};
