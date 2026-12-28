const { randomUUID } = require('node:crypto');
const { startFake } = require('../servers/nextgraph-fake.cjs');
const { sharedBugsExcept } = require('../known-bugs.cjs');

const forked = 'Edits made while offline become two versions of the file in NextGraph. Reading it then answers 409, ' +
  'so the app only gets that error and no conflict event, and downloading other files stops until ' +
  'the app calls rs.nextgraph.resolveConflict().';

/**
 * NextGraph apps run in an iframe of the wallet page. The harness thinks that the page is
 * the app, so open the app inside the wallet and point the page's functions at that iframe.
 * The wallet is on 127.0.0.1 and the app on localhost, which makes them different sites,
 * so the browser gives the app separate storage as it would on nextgraph.net.
 */
function runInWallet(page, wallet, user, appOrigin) {
  const goto = page.goto.bind(page);
  const app = () => {
    const frame = page.frames().find(item => item.url().startsWith(appOrigin + '/'));
    if (!frame) { throw new Error('The wallet has not opened the app.'); }
    return frame;
  };
  page.goto = url => goto(wallet + '/?user=' + user + '#/?o=' + encodeURIComponent(url));
  page.evaluate = (...args) => app().evaluate(...args);
  page.waitForFunction = (...args) => app().waitForFunction(...args);
}

module.exports = {
  server: 'A fake wallet and broker, behind the real @ng-org/web and @ng-org/orm SDKs in the bundle',

  start: ({ workerIndex }) => startFake(18600 + workerIndex),
  stop: handle => handle.stop(),

  async createAccount(handle) {
    const name = 'u' + randomUUID().slice(0, 8);
    handle.addAccount(name);
    return { name };
  },

  async prepare({ page, handle, account, app }) { runInWallet(page, handle.origin, account.name, app.origin); },

  async connect({ page, handle }) { await page.evaluate(wallet => window.rs.nextgraph.connect(wallet), handle.origin); },

  // The wallet talks to its broker. The app itself makes no storage requests.
  isStorage: (url, { origin }) => url.startsWith(origin + '/broker/'),

  known: {
    ...sharedBugsExcept('the answer to an upload is lost, and then the other browser changes the file'),
    'both edit, one of them offline: the app can choose a version': forked,
    'both edit, one of them offline: storing a merged version is enough': forked,
    'one deletes offline while the other edits: the edit is not lost silently': forked,
    'name with quotes, backslash and angle brackets': 'The NextGraph backend refuses a backslash in a name, and rs.js reports that as a network error and keeps retrying.',
    'disconnect clears this browser and connecting again brings the data back': 'Disconnecting forgets which folders to cache, so without a page reload nothing is downloaded after connecting again.'
  }
};
