const { existsSync, readFileSync } = require('node:fs');
const { lookup } = require('node:dns/promises');
const { join } = require('node:path');
const { chromium } = require('@playwright/test');

// The certificate of this server is self-signed, and its host names exist on this computer only.
const users = [
  { webId: 'https://id/alice', email: 'alice@acme.example' },
  { webId: 'https://id/bob', email: 'bob@yoyodyne.example' },
  { webId: 'https://id/kim', email: 'kim@encom.example' }
];
const password = 'password';
const hosts = ['auth', 'id', 'data', 'registry', 'ui.auth', 'rsapp'];
const settle = 30000;

/** What an app does on startup and when someone enters their WebID. */
const configure = () => window.rs.sai.configureApp({ clientId: 'https://rsapp/id.jsonld', redirectUri: window.location.origin + '/',
  shapeTrees: { stress: 'https://rsapp/trees/stress.jsonld' } });

async function resume(page) {
  await page.addInitScript(`window.addEventListener('DOMContentLoaded', () => {
    if (!window.rs) { return; }
    (${configure})();
    window.rs.sai.handleIncomingRedirect().catch(error => console.warn('SAI: ' + error.message));
  });`);
}

async function signIn(page, user) {
  await page.evaluate(webId => {
    window.rs.sai.setWebID(webId);
    // Not awaited: this navigates away from the page.
    void window.rs.sai.connect();
  }, user.webId);
  const secret = page.locator('input[type=password]');
  // The first time someone approves the app, and after that they only confirm the sign-in.
  const agree = page.getByRole('button', { name: /^(Authorize|Sign In)$/ });
  const visible = page.locator('.v-card-title', { hasText: 'rs.js storage test' });
  await secret.or(visible).first().waitFor({ timeout: settle });
  if (await secret.isVisible()) {
    await page.locator('input').first().fill(user.email);
    await secret.fill(password);
    await page.locator('button[type=submit]').click();
    await visible.waitFor({ timeout: settle });
  }
  // The page offers "Authorize" until it knows that this was done before. Clicking it again adds
  // another copy of the same access each time, and after about fifteen the login no longer works.
  await page.getByRole('button', { name: 'Sign In', exact: true }).waitFor({ timeout: 8000 }).catch(() => undefined);
  // Now and then the server's page does nothing with a click, so a person would click again.
  const app = url => url.hostname === 'localhost';
  for (let attempt = 0; attempt < 3 && !app(new URL(page.url())); attempt++) {
    await agree.last().click({ timeout: 5000 }).catch(() => undefined);
    await page.waitForURL(app, { timeout: 8000, waitUntil: 'commit' }).catch(() => undefined);
  }
  await page.waitForFunction(() => window.rs?.remote?.connected, null, { timeout: settle });
}

/** Another app of the same user, which only empties the storage. */
async function cleaner(user, app) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.route('**/driver.js', route => route.fulfill({ contentType: 'text/javascript', body: `
    window.rs = new RemoteStorage({ cache: false });
    window.rs.access.claim('stress', 'rw');` }));
  await resume(page);
  await page.goto(app.origin + '/');
  await signIn(page, user);
  // Only who is signed in. The other cookies belong to a sign-in that is under way.
  const account = (await context.cookies('https://auth/')).filter(cookie => cookie.name.startsWith('css-account'));
  return { browser, page, account };
}

module.exports = {
  server: 'hackers4peace/sai-js at effad82 with our patch, a real SAI server on Postgres, Fuseki, Temporal and Garage, with its own login',

  async unavailable() {
    try { await Promise.all(hosts.map(host => lookup(host))); } catch {
      return 'The SAI server is not running. See test/storage/servers/sai/README.md.';
    }
    return existsSync(join(__dirname, '../servers/sai/.data/app/id.jsonld')) ? undefined
      : 'Run test/storage/servers/sai/setup.sh first, see the README.md there.';
  },

  async start({ workerIndex }) {
    // The client ID document names the redirect addresses.
    const redirects = JSON.parse(readFileSync(join(__dirname, '../servers/sai/app.json'), 'utf8')).redirectUris;
    module.exports.appPort = Number(new URL(redirects[workerIndex]).port);
    return { user: users[workerIndex] };
  },
  async stop({ cleaning }) { await cleaning?.browser.close(); },

  async createAccount(handle, { app }) {
    handle.cleaning ||= await cleaner(handle.user, app);
    await handle.cleaning.page.evaluate(async () => {
      const { registrations, fetch } = await window.rs.sai.getNativeConnection();
      for (let attempt = 0; attempt < 5; attempt++) {
        const { items } = await (await fetch(registrations[0].registration, { headers: { Accept: 'application/lws+json' } })).json();
        const answers = [], left = items.map(({ id }) => id);
        // The server does not answer in time when it gets dozens of requests at once.
        await Promise.all([1, 2, 3, 4].map(async () => {
          while (left.length) { answers.push((await fetch(left.pop(), { method: 'DELETE' })).status); }
        }));
        // A cut-off upload can leave a name in this server's listing without a file. Nobody can remove it.
        if (answers.every(status => status === 403)) { return; }
      }
      throw new Error('The SAI registration is not empty after deleting its files.');
    });
    return handle.user;
  },

  async prepare({ page, context, handle }) {
    await context.addCookies(handle.cleaning.account);
    await resume(page);
  },
  connect: ({ page, account }) => signIn(page, account),

  isStorage: url => url.startsWith('https://data/') && !url.includes('/.well-known/'),

  known: {
    'empty text file': 'This server answers 500 to an empty file, because its S3 storage refuses the upload.',
    'content type with parameters': 'This server reads JSON-LD as RDF and returns it as Turtle, so the original bytes and type are gone.'
  }
};
