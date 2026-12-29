const { startOneDrive } = require('../servers/onedrive.cjs');
const { serverModule } = require('../servers.cjs');

module.exports = {
  server: 'microsoft-onedrive-mock 1.1.1, an open source copy of Microsoft Graph for OneDrive. The sign-in page is ours.',

  unavailable: () => serverModule.missing('microsoft-onedrive-mock'),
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

  isStorage: (url, handle) => handle.isHost(new URL(url).hostname),
  // A lost or refused write should hit the document, not the creation of its folder or the sign-in.
  isWrite: request => ['PUT', 'DELETE'].includes(request.method()),
  rewrite: (url, { origin }) => origin + url.slice('https:/'.length),

  known: {}
};
