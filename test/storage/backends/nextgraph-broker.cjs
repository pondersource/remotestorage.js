const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { chromium, expect } = require('@playwright/test');

const directory = process.env.NEXTGRAPH_BROKER_DIR || '';
// These addresses are compiled into the pages that NextGraph's servers send.
const BROKER = 'http://localhost:14400';
const WALLET = 'http://127.0.0.1:3033';
const PASSWORD = 'correct horse battery 1';

async function unlock(page) {
  await page.locator('#password-input').fill(PASSWORD);
  await page.locator('#password-input').press('Enter');
}

/** Sign up with the invitation link, like a person would, and save the wallet file. */
async function createWallet(browser, name, file) {
  const context = await browser.newContext();
  context.setDefaultTimeout(30000);
  try {
    const page = await context.newPage();
    // Each link works once, also the ones that NextGraph calls multi-use.
    const { stdout } = await promisify(execFile)(join(directory, 'invite.sh'));
    await page.goto(stdout.trim());
    // The page reloads itself once and then the fields are empty again.
    await expect(async () => {
      await page.locator('#username-input').fill(name, { timeout: 2000 });
      await page.locator('#password-input').fill(PASSWORD, { timeout: 2000 });
      await page.getByText('I create my wallet now').click({ timeout: 2000 });
    }).toPass({ timeout: 30000 });
    await page.waitForURL(/wallet\/login/);
    // The new wallet reaches the broker when it is first opened, in this same tab.
    await page.getByText(name, { exact: true }).first().click();
    await unlock(page);
    await page.getByText('Your wallet is open').waitFor();
    // The page also says so when the broker refused it, so look whether everything was sent.
    await page.waitForFunction(() => !Object.keys(sessionStorage).some(key => key.startsWith('ng_outboxes@')));
    await page.getByText('My wallet').click();
    await page.getByText('Download Wallet File').click();
    const download = page.waitForEvent('download');
    await page.getByText('Click here to download').click();
    await (await download).saveAs(file);
  } finally { await context.close(); }
}

/**
 * The app runs in an iframe of the broker's page, after a login there. The harness thinks
 * that the page is the app, so point the page's functions at that iframe.
 */
function runInWallet(page, name, appOrigin) {
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  const find = () => page.frames().find(frame => frame.url().startsWith(appOrigin + '/'));
  const app = () => {
    const frame = find();
    if (!frame) { throw new Error('The wallet has not opened the app.'); }
    return frame;
  };
  const login = async () => {
    const password = page.locator('#password-input');
    const wallet = page.getByText(name, { exact: true }).first();
    const deadline = Date.now() + 30000;
    while (!find()) {
      if (Date.now() > deadline) { throw new Error('The wallet did not open the app: ' + await page.innerText('body')); }
      if (await password.isVisible()) {
        if (await password.isEnabled() && !await password.inputValue()) { await unlock(page).catch(() => undefined); }
      } else if (await wallet.isVisible()) { await wallet.click({ timeout: 1000 }).catch(() => undefined); }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  page.goto = async url => { await goto(BROKER + '/auth/#/?o=' + encodeURIComponent(url)); await login(); };
  page.reload = async () => { await reload(); await login(); };
  page.evaluate = (...args) => app().evaluate(...args);
  page.waitForFunction = (...args) => app().waitForFunction(...args);
}

const oneSocket = 'The wallet sends everything over one encrypted WebSocket, so a test cannot act on a single request.';
const skip = Object.fromEntries([
  'reload in the middle of an upload',
  'the answer to an upload is lost: new file',
  'the answer to an upload is lost: edit',
  'the storage answers 429 to an upload',
  'the storage answers 500 to an upload',
  'the storage answers 503 to an upload',
  'the storage answers 503 to an edit',
  'the other browser edits the file while an upload is on its way',
  'the other browser deletes the file while an upload is on its way',
  'the answer to an upload is lost, and then the other browser changes the file'
].map(title => [title, oneSocket]));

module.exports = {
  server: 'NextGraph\'s own broker (ngd) and wallet pages (ngnet), both real, with our patches',

  async unavailable() {
    const install = 'Run `test/storage/servers/nextgraph-setup.sh <directory>`, set NEXTGRAPH_BROKER_DIR to that directory, and run `<directory>/start.sh`.';
    if (!directory || !existsSync(join(directory, 'run/broker-id'))) { return install; }
    const answers = await Promise.all([BROKER, WALLET + '/auth/'].map(url => fetch(url).then(() => true, () => false)));
    return answers.every(Boolean) ? undefined : install;
  },

  // The ports are fixed, so all workers share the servers that start.sh runs.
  async start() { return { browser: await chromium.launch(), files: await mkdtemp(join(tmpdir(), 'rs-nextgraph-')), imported: new WeakSet() }; },
  async stop({ browser, files }) {
    await browser.close();
    await rm(files, { recursive: true, force: true });
  },

  async createAccount({ browser, files }) {
    const name = 'u' + randomUUID().slice(0, 8);
    const file = join(files, name + '.ngw');
    await createWallet(browser, name, file);
    return { name, file };
  },

  async prepare({ page, context, handle, account, app }) {
    if (!handle.imported.has(context)) {
      handle.imported.add(context);
      const wallet = await context.newPage();
      await wallet.goto(BROKER + '/#/wallet/login');
      await wallet.setInputFiles('#import_wallet_file', account.file);
      await unlock(wallet);
      await wallet.getByText('Your wallet is open').waitFor();
      await wallet.close();
    }
    runInWallet(page, account.name, app.origin);
  },

  async connect({ page }) { await page.evaluate(wallet => window.rs.nextgraph.connect(wallet), WALLET); },

  // The wallet sends everything over one WebSocket, which holds no separate requests.
  isStorage: () => false,
  goOffline: ({ context }) => context.setOffline(true),
  goOnline: ({ context }) => context.setOffline(false),

  known: {},
  skip
};
