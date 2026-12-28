const { randomUUID } = require('node:crypto');
const { startFake, FOLDER } = require('../servers/googledrive-fake.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

const heldBack = 'When the first upload of a file fails, rs.js holds the file back for good, because Google Drive cannot create a file only if it is absent.';
const cancelled = 'A sync that runs during a first upload notices the folders this client just made and cancels the upload, and then rs.js holds the file back for good.';

const clientId = 'storage-test.apps.googleusercontent.com';
const google = /^https:\/\/(www\.googleapis|accounts\.google)\.com(?=\/)/;

module.exports = {
  server: 'A fake of the Google Drive API v2 calls and the v3 change feed that rs.js uses. Google offers no local server.',

  start: ({ workerIndex }) => startFake({ port: 18800 + workerIndex, clientId }),
  stop: fake => fake.close(),

  /** A Drive without remoteStorage data, but with the personal files that people have. */
  async createAccount(fake) {
    const email = randomUUID().slice(0, 8) + '@example.test';
    const drive = fake.createDrive(email);
    const oldFolder = drive.insert({ title: 'remotestorage', mimeType: FOLDER, trashed: true });
    drive.insert({ title: 'old.txt', mimeType: 'text/plain', parents: [{ id: oldFolder.id }] }, Buffer.from('in the trash'));
    for (const title of ['Holiday', 'Holiday', 'Invoice 12/2025', 'remotestorage', 'a', 'b']) {
      drive.insert({ title, mimeType: 'text/plain' }, Buffer.from('personal'));
    }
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
  rewrite: (url, fake) => url.replace(google, fake.origin),

  // A resumable upload first asks for an address, and that stores nothing. The
  // PUT of the bytes to that address (it has an upload_id) is the one that commits.
  // Creating a folder is left out, or the faults would hit the folder
  // /remotestorage/ of a new account and never the upload itself.
  isWrite(request) {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/upload/')) { return request.method() === 'PUT' && url.searchParams.has('upload_id'); }
    return request.method() === 'DELETE' || (request.method() === 'POST' && url.pathname.endsWith('/permissions'));
  },

  known: {
    ...sharedBugsExcept('name with a JavaScript object property'),
    'the storage answers 429 to an upload': heldBack,
    'the storage answers 500 to an upload': heldBack,
    'the storage answers 503 to an upload': heldBack,
    'forty files written at once': cancelled,
    'two tabs of one browser write at the same moment':
      'Both tabs create the folders on their own. Drive then has two with the same name and rs.js reads only one of them, so uploaded files disappear.',
    'ten folders deep, and gone after deleting the only file': 'Google Drive keeps empty folders, and rs.js lists them.'
  },

  // These fail in some runs only, depending on what a sync does at that moment.
  sometimes: {
    'names that differ only in capitals': cancelled,
    'offline edits survive a reload': cancelled,
    'create, edit and delete while offline': heldBack
  }
};
