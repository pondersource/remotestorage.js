const base = require('@playwright/test');
const { startApp } = require('./app-server.cjs');

// A slow server needs more time for the same steps: 3 means three times as long.
const PATIENCE = Number(process.env.STORAGE_TEST_PATIENCE || 1);
const SETTLE = 30000;
const expect = Object.assign((...args) => base.expect(...args), base.expect, {
  poll: (read, { timeout = 5000, ...options } = {}) => base.expect.poll(read, { ...options, timeout: timeout * PATIENCE })
});

/** One browser profile with the test app connected to one storage account. */
class Device {
  constructor({ backend, handle, account, app, context }) {
    Object.assign(this, { backend, handle, account, app, context });
    this.fault = undefined;
    this.routed = false;
    this.writes = [];
    context.on('request', request => {
      if (this.isStorage(request.url()) && this.isWrite(request)) { this.writes.push(request.method() + ' ' + request.url()); }
    });
  }

  isStorage(url) { return !!this.backend.isStorage?.(String(url), this.handle); }

  isWrite(request) {
    return this.backend.isWrite ? this.backend.isWrite(request) : ['PUT', 'POST', 'PATCH', 'DELETE'].includes(request.method());
  }

  async open() {
    // A fake provider lives on a local port, while rs.js calls the provider's real address.
    if (this.backend.rewrite) { await this.route(); }
    this.page = await this.tab();
    if (!await this.connected()) { await this.backend.connect(this); }
    await expect.poll(() => this.connected(), { message: 'the app should connect', timeout: SETTLE }).toBe(true);
    return this;
  }

  /** Another tab of the same browser: same cache and login. */
  async tab() {
    const page = await this.context.newPage();
    await this.backend.prepare?.({ ...this, page });
    await page.goto(this.app.origin + (this.backend.appPath || '/'));
    await this.ready(page);
    // A login that lives in the memory of one tab has to be repeated in the next one.
    if (this.page && this.backend.keepsLogin === false) { await this.backend.connect({ ...this, page }); }
    return page;
  }

  async ready(page = this.page) { await page.waitForFunction(() => window.driverReady === true, null, { timeout: SETTLE * PATIENCE }); }

  connected(page = this.page) { return page.evaluate(() => !!window.rs?.remote?.connected).catch(() => false); }

  async reload() {
    await this.page.reload();
    await this.ready();
    // Restoring a saved login can take a moment. Some backends keep it in memory only.
    if (this.backend.keepsLogin !== false) {
      await expect.poll(() => this.connected(), { message: 'the login should survive a reload', timeout: SETTLE }).toBe(true);
    } else { await this.backend.connect(this); }
  }

  /** Call a function of the driver in the page. */
  call(name, ...args) { return this.page.evaluate(([method, values]) => window.driver[method](...values), [name, args]); }

  store(path, body, contentType) { return this.call('store', path, typeof body === 'string' ? { text: body } : body, contentType); }
  async text(path, maxAge) { return (await this.call('read', path, maxAge)).body?.text; }
  events(kind) { return this.page.evaluate(name => window.driver.events[name], kind); }

  /** Sync until nothing is waiting to be uploaded or merged. */
  async settle(timeout = SETTLE) {
    await expect.poll(async () => { await this.sync(); return this.call('unsettled'); },
      { message: 'all changes should reach the storage', timeout }).toEqual([]);
  }

  async sync() { await this.page.evaluate(() => window.driver.sync().catch(() => undefined)); }

  /** Sync until the document has this text. `undefined` means that it should be gone. */
  async receives(path, text) {
    await expect.poll(async () => { await this.sync(); return this.text(path); },
      { message: path + ' should arrive', timeout: SETTLE }).toBe(text);
  }

  async route() {
    if (this.routed) { return; }
    this.routed = true;
    await this.context.route(url => this.isStorage(url), async route => {
      const request = route.request();
      const write = this.isWrite(request);
      const forward = () => route.fetch({ url: this.backend.rewrite?.(request.url(), this.handle) || request.url(), maxRedirects: 0 });
      try {
        if (this.fault && await this.fault({ route, request, write, forward })) { return; }
        await route.fulfill({ response: await forward() });
      } catch (error) {
        // The page was closed or reloaded while the request was running.
        await route.abort().catch(() => undefined);
        if (!/closed|disposed|handled|aborted|Test ended/i.test(error.message)) { throw error; }
      }
    });
  }

  /** A fault returns true when it has answered the request itself. */
  async setFault(fault) {
    if (fault) { await this.route(); }
    this.fault = fault;
  }

  async goOffline() {
    if (this.backend.goOffline) { return this.backend.goOffline(this); }
    await this.setFault(async ({ route }) => { await route.abort('internetdisconnected'); return true; });
  }

  async goOnline() {
    if (this.backend.goOnline) { return this.backend.goOnline(this); }
    await this.setFault(undefined);
  }

  /** The storage carries out the next matching write, but the answer never arrives. */
  async loseNextAnswer() {
    let lost = false;
    await this.setFault(async ({ route, write, forward }) => {
      if (!write || lost) { return false; }
      lost = true;
      await forward();
      await route.abort('connectionreset');
      return true;
    });
    return () => lost;
  }

  /** The storage refuses the next writes with this status, and does nothing. */
  async refuseWrites(status, count = 1) {
    let refused = 0;
    await this.setFault(async ({ route, request, write }) => {
      if (!write || refused >= count) { return false; }
      refused++;
      await route.fulfill({ status, body: '', headers: {
        'Access-Control-Allow-Origin': request.headers().origin || '*', 'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Expose-Headers': '*, Retry-After', 'Retry-After': '1' } });
      return true;
    });
    return () => refused;
  }
}

const test = base.test.extend({
  backendName: [undefined, { option: true, scope: 'worker' }],
  backend: [async ({ backendName }, use) => { await use(require('./backends/' + backendName + '.cjs')); }, { scope: 'worker' }],
  handle: [async ({ backend }, use, info) => {
    const missing = await backend.unavailable?.();
    if (missing) { await use({ missing }); return; }
    const handle = await backend.start({ workerIndex: info.parallelIndex }) || {};
    try { await use(handle); } finally { await backend.stop?.(handle); }
  }, { scope: 'worker', timeout: 180000 }],
  app: [async ({ backend, handle }, use) => {
    const app = await startApp({ assets: handle.assets, port: backend.appPort });
    try { await use(app); } finally { await app.close(); }
  }, { scope: 'worker' }],
  account: async ({ backend, handle, app }, use) => {
    base.test.skip(!!handle.missing, handle.missing);
    await use(await backend.createAccount(handle, { app }));
  },
  /** Opens a connected device. Call it twice for two browsers on one account. */
  connect: async ({ browser, backend, handle, app, account }, use, info) => {
    const devices = [];
    await use(async () => {
      const context = await browser.newContext();
      const device = new Device({ backend, handle, account, app, context });
      devices.push(device);
      return device.open();
    });
    if (info.status !== info.expectedStatus) {
      for (const [index, device] of devices.entries()) {
        const state = await device.page?.evaluate(async () => ({ errors: window.driver.events.errors, conflicts: window.driver.events.conflicts,
          unsettled: await window.driver.unsettled(), log: document.getElementById('log').textContent.slice(-4000) })).catch(error => error.message);
        await info.attach('device-' + (index + 1), { body: JSON.stringify(state, null, 2) || 'not opened', contentType: 'application/json' });
      }
    }
    for (const device of devices) { device.fault = undefined; await device.context.close(); }
  }
});

module.exports = { test, expect, Device };
