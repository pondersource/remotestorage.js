const { startOneDrive } = require('../servers/onedrive-fake.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

module.exports = {
  server: 'A fake of the Microsoft Graph and sign-in requests that rs.js makes (servers/onedrive-fake.cjs)',

  start: ({ workerIndex }) => startOneDrive(18900 + workerIndex),
  stop: handle => handle.close(),
  createAccount: handle => handle.createAccount(),

  // For the whole context, because the sign-in popup comes back to the app itself.
  prepare: ({ context }) => context.addInitScript(() => {
    window.storageTestOptions = { apiKeys: { onedrive: 'storage-test-client-id' } };
  }),

  /** The real MSAL popup. Only the page it shows is fake. */
  async connect({ page, account }) {
    const popup = page.waitForEvent('popup');
    const connected = page.evaluate(() => window.rs.onedrive.connect());
    const signIn = await popup;
    await signIn.getByLabel('Email').fill(account.email);
    await Promise.all([connected, signIn.getByRole('button', { name: 'Next' }).click()]);
  },

  // The access token lives in memory, so every page load needs a new sign-in.
  keepsLogin: false,

  isStorage: (url, { hosts }) => hosts.includes(new URL(url).hostname),
  // A lost or refused write should hit the document, not the creation of its folder or the sign-in.
  isWrite: request => ['PUT', 'DELETE'].includes(request.method()),
  rewrite: (url, { origin }) => origin + url.slice('https:/'.length),

  known: {
    ...sharedBugsExcept('name with a JavaScript object property'),
    'name with quotes, backslash and angle brackets': 'rs.js refuses a backslash, although it encodes every name before OneDrive sees it.',
    'names whose encoded forms differ only in capitals': 'rs.js stores names in base64url and OneDrive ignores capitals, so the second file overwrites the first.',
    'name with 180 characters': 'rs.js stores names in base64 and refuses more than 177 bytes, although OneDrive allows 255 characters.',
    'ten folders deep, and gone after deleting the only file': 'OneDrive keeps empty folders and rs.js neither removes nor hides them.',
    'disconnect clears this browser and connecting again brings the data back':
      'After a disconnect rs.js forgets which folders to sync, until the page is loaded again or the app enables caching again.'
  }
};
