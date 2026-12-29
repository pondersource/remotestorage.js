import LWS from './lws';
import { RemoteBase } from './remote';
import type { Remote, RemoteResponse, RemoteSettings } from './remote';
import type { NativeSAI, SAIRegistration } from './native-connection';
import type { SAIOptions } from './sai-session';
import { ID_JAG, SAISession, discoverSAI, readGrants, request, webURL } from './sai-session';

const SETTINGS_KEY = 'remotestorage:sai';
const ASKED_KEY = 'remotestorage:sai:asked';
const STATE_KEY = 'remotestorage:sai:state';
/** What each rs.js access mode asks of the authorization agent. */
const NEEDED = { r: ['read'], rw: ['read', 'create', 'modify', 'delete'] };

/**
 * Solid Application Interoperability. The user's authorization agent decides
 * per kind of data, not per folder, what an app may do. Each rs.js module gets
 * one data registration, and its files are data instances in there. The storage
 * itself is LWS, so all reading and writing is done by the LWS adapter.
 */
class SAI extends RemoteBase implements Remote {
  /** How long to wait for the agent to make the grants, in ms. */
  static grantTimeout = 45000;
  readonly supportsAtomicCreate = true;
  readonly folderETagsAreRecursive = false;
  webId: string;
  registrations: SAIRegistration[] = [];
  private options: SAIOptions;
  private session: SAISession;
  private modules = new Map<string, LWS>();
  private storages = new Map<string, Promise<LWS>>();
  private generation = 0;
  private bridged = false;
  private clearing: Promise<void>;

  constructor(rs) {
    super(rs);
    this.online = true;
    this.storageApi = 'sai-experimental';
    this.addEvents(['connected', 'not-connected']);
  }

  getStorageIdentity(): string {
    return JSON.stringify([this.webId || '', ...[...this.modules].map(([name, volume]) => name + ' ' + volume.href).sort()]);
  }

  configureApp(options: SAIOptions): void {
    webURL(options.clientId);
    if (webURL(options.redirectUri).origin !== window.location.origin) { throw new Error('The SAI redirect address must be on this app origin.'); }
    this.options = { ...options, shapeTrees: { ...options.shapeTrees } };
    this.session = new SAISession(this.options);
  }

  /** The person whose data to use. Call connect() after this. */
  setWebID(webId: string): void { this.webId = webURL(webId).href; }

  configure(settings: RemoteSettings): void {
    if (settings.token === null || settings.userAddress === null) {
      this.generation++;
      this.connected = false;
      this.close();
    }
    if (settings.userAddress === null) {
      this.webId = this.userAddress = undefined;
      this.clearing = this.session?.clear().catch(() => undefined);
      try { localStorage.removeItem(SETTINGS_KEY); sessionStorage.removeItem(ASKED_KEY); } catch { /* unavailable */ }
    }
  }

  private close(): void {
    for (const volume of this.modules.values()) { volume.closeContainer(); }
    for (const storage of this.storages.values()) { storage.then(volume => volume.closeContainer(), () => undefined); }
    this.modules.clear();
    this.storages.clear();
    this.registrations = [];
  }

  private redirect(url: string): never {
    window.location.assign(url);
    throw Object.assign(new Error('Redirecting to the authorization agent.'), { redirecting: true });
  }

  /** Call on startup. Finishes a sign-in, or continues the one this browser still has. */
  async handleIncomingRedirect(): Promise<boolean> {
    return this.untilRedirect(() => this.resume());
  }

  async connect(): Promise<void> {
    await this.untilRedirect(() => this.start());
  }

  /** The page is about to be replaced, so there is nothing to report to the app. */
  private async untilRedirect(action: () => Promise<boolean>): Promise<boolean> {
    try { return await action(); } catch (error) {
      if (error.redirecting) { return false; }
      throw error;
    }
  }

  private async resume(): Promise<boolean> {
    if (!this.session) { throw new Error('Call sai.configureApp() first.'); }
    try {
      const returned = await this.session.handleRedirect();
      if (!returned && !(this.webId && await this.session.restore(this.webId))) { return false; }
      this.webId = this.session.profile.webId;
      await this.open();
      return true;
    } finally {
      // Startup waited for this page to finish the sign-in. Without this the app would never become ready.
      if (!this.connected) { this.rs.remote.stopWaitingForToken(); }
    }
  }

  private async start(): Promise<boolean> {
    if (!this.session) { throw new Error('Call sai.configureApp() first.'); }
    if (this.rs.remote.connected) { throw new Error('Disconnect the current storage before connecting SAI.'); }
    if (!this.webId) { throw new Error('Enter a WebID.'); }
    try { sessionStorage.removeItem(ASKED_KEY); } catch { /* unavailable */ }
    if (!(await this.session.restore(this.webId))) {
      const profile = await discoverSAI(this.webId);
      this.remember();
      const url = await this.session.login(profile);
      try { sessionStorage.setItem(STATE_KEY, new URL(url).searchParams.get('state')); } catch { /* unavailable */ }
      this.redirect(url);
    }
    await this.open();
    return true;
  }

  private remember(): void {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ webId: this.webId })); } catch { /* unavailable */ }
  }

  private needs(): Map<string, { shapeTree: string; actions: string[] }> {
    const needs = new Map();
    for (const { name, mode } of this.rs.access.scopes) {
      const shapeTree = this.options.shapeTrees[name];
      if (!shapeTree) { throw new Error('SAI gives access per kind of data. Set a shape tree for "' + name + '" in sai.configureApp().'); }
      needs.set(name, { shapeTree, actions: NEEDED[mode] });
    }
    return needs;
  }

  private async readRegistrations(): Promise<SAIRegistration[]> {
    const url = this.session.profile.grants;
    const response = await request(url, { headers: { Accept: 'application/lws+json, application/ld+json;q=0.9',
      Authorization: 'Bearer ' + await this.session.idJag(url) } });
    if (!response.ok) { throw new Error('Could not read your grants for this app (HTTP ' + response.status + ').'); }
    return readGrants(await response.json());
  }

  /** The registration for each module, or undefined when the user has not (yet) given access to one. */
  private choose(needs: ReturnType<SAI['needs']>): Map<string, SAIRegistration> | undefined {
    const chosen = new Map<string, SAIRegistration>();
    for (const [name, { shapeTree, actions }] of needs) {
      const own = this.registrations.filter(item => item.shapeTree === shapeTree && item.owner === this.webId &&
        item.scope === 'AllFromRegistry' && actions.every(action => item.actions.includes(action)));
      if (!own.length) { return undefined; }
      // Someone can keep the same kind of data in several places. All devices must pick the same one.
      chosen.set(name, own.sort((a, b) => a.registration < b.registration ? -1 : 1)[0]);
    }
    return chosen;
  }

  private async open(): Promise<void> {
    const generation = ++this.generation;
    const check = (): void => { if (generation !== this.generation) { throw new Error('SAI connection was cancelled.'); } };
    this.close();
    const needs = this.needs();
    let asked = false;
    try { asked = sessionStorage.getItem(ASKED_KEY) === this.webId; } catch { /* unavailable */ }
    const profile = await discoverSAI(this.webId);
    // The provider was trusted at sign-in. Another one later means that the account moved.
    if (profile.issuer !== this.session.profile.issuer) { throw new Error('This WebID now has another sign-in server. Please disconnect and connect again.'); }
    // The agent creates the registrations and grants after it has sent the user back.
    const deadline = Date.now() + SAI.grantTimeout;
    let chosen: Map<string, SAIRegistration>;
    while (true) {
      const registrations = await this.readRegistrations();
      check();
      this.registrations = registrations;
      chosen = this.choose(needs);
      if (chosen || Date.now() >= deadline || (!registrations.length && !asked && Date.now() >= deadline - SAI.grantTimeout * 0.7)) { break; }
      await new Promise(resolve => { setTimeout(resolve, 1000); });
      check();
    }
    if (!chosen) {
      if (asked) { throw new Error('This app did not get access to all the data it needs. Connect again to give access.'); }
      try { sessionStorage.setItem(ASKED_KEY, this.webId); } catch { /* unavailable */ }
      this.remember();
      this.redirect(await this.authorizationPage());
    }
    try { sessionStorage.removeItem(ASKED_KEY); } catch { /* unavailable */ }
    const opened = await Promise.all([...chosen].map(async ([name, { registration }]) =>
      [name, await this.volume(registration)] as [string, LWS]));
    if (generation !== this.generation) { opened.forEach(([, volume]) => volume.closeContainer()); }
    check();
    this.modules = new Map(opened);
    this.activate();
  }

  private async authorizationPage(): Promise<string> {
    const response = await request(this.session.profile.agent, { headers: { Accept: 'application/ld+json' } });
    if (!response.ok) { throw new Error('Could not read the authorization agent (HTTP ' + response.status + ').'); }
    const value = (await response.json())['interop:hasAuthorizationRedirectEndpoint'];
    const url = webURL(typeof value === 'string' ? value : value?.['@id']);
    url.searchParams.set('client_id', this.options.clientId);
    return url.href;
  }

  private async volume(container: string): Promise<LWS> {
    const generation = this.generation;
    for (let attempt = 1; ; attempt++) {
      const volume = new LWS(this.rs);
      try {
        await volume.openContainer(container, async ({ storage, authorizationServer }) =>
          ({ token: await this.session.idJag(authorizationServer, storage), type: ID_JAG }));
        return volume;
      } catch (error) {
        volume.closeContainer();
        // Another device of this person can ask for the same storage at the same moment, see idJag().
        if (attempt === 4 || generation !== this.generation || !/token exchange failed/.test(error.message)) { throw error; }
        await new Promise(resolve => { setTimeout(resolve, attempt * 500); });
      }
    }
  }

  private activate(): void {
    this.userAddress = this.webId;
    this.connected = true;
    this.online = true;
    this.remember();
    this.rs.setBackend('sai');
    if (this.rs.remote !== this) {
      this.rs._saiPreviousRemote = this.rs.remote;
      this.bridged = true;
      this.rs.remote = this;
      if (!this.rs.local) { this.rs._setGPD(this, this); }
      this.rs._fireReady();
      this.rs._emit('connected');
    } else if (this.bridged) {
      this.rs._emit('connected');
    } else {
      this._emit('connected');
    }
  }

  /** The module's own storage, or undefined for a folder above the modules. */
  private route(path: string): LWS {
    if (!this.connected) { throw new Error('SAI is not connected.'); }
    const name = /^\/(?:public\/)?([^/]+)\//.exec('/' + path.replace(/^\//, ''))?.[1];
    if (!name || path.replace(/^\//, '') === 'public/') { return undefined; }
    const volume = this.modules.get(name);
    if (!volume) { throw new Error('This app has no SAI access to ' + path + '.'); }
    return volume;
  }

  private async track<T>(volume: LWS, action: Promise<T>): Promise<T> {
    try { return await action; } finally { this.online = volume.online; }
  }

  async get(path: string, options: { ifMatch?: string; ifNoneMatch?: string } = {}): Promise<RemoteResponse> {
    const volume = this.route(path);
    if (volume) { return this.track(volume, volume.get(path, options)); }
    const body = Object.create(null);
    for (const item of this.modules.values()) { Object.assign(body, (await item.get(path, options)).body); }
    return Object.keys(body).length ? { statusCode: 200, body, contentType: 'application/json' } : { statusCode: 404 };
  }

  async put(path: string, body: XMLHttpRequestBodyInit, contentType: string,
    options: { ifMatch?: string; ifNoneMatch?: string } = {}): Promise<RemoteResponse> {
    const volume = this.route(path);
    if (!volume) { throw new Error('Cannot store a file outside a module.'); }
    return this.track(volume, volume.put(path, body, contentType, options));
  }

  async delete(path: string, options: { ifMatch?: string } = {}): Promise<RemoteResponse> {
    const volume = this.route(path);
    if (!volume) { throw new Error('Cannot delete a file outside a module.'); }
    return this.track(volume, volume.delete(path, options));
  }

  /**
   * Everything the user shared with this app, for data modules that store real
   * records. `fetch` signs in at the storage that holds the address.
   */
  async getNativeConnection(): Promise<NativeSAI> {
    if (!this.connected) { throw new Error('SAI is not connected.'); }
    const generation = this.generation;
    return { backend: 'sai', webId: this.webId, registrations: this.registrations.map(item => ({ ...item })),
      fetch: async (input, init) => {
        if (generation !== this.generation) { throw new Error('SAI connection was closed.'); }
        const url = new URL(input).href;
        const storage = this.registrations.find(item => url.startsWith(item.storage));
        if (!storage) { throw new Error('This app has no SAI access to ' + url); }
        if (!this.storages.has(storage.storage)) {
          const opening = this.volume(storage.registration);
          opening.catch(() => { this.storages.delete(storage.storage); });
          this.storages.set(storage.storage, opening);
        }
        const native = await (await this.storages.get(storage.storage)).getNativeConnection();
        return native.fetch(url, init);
      } };
  }

  static isRedirect(url: string): boolean {
    try {
      const state = new URL(url).searchParams.get('state');
      return !!state && state === sessionStorage.getItem(STATE_KEY);
    } catch { return false; }
  }

  static _rs_init(rs): void {
    // Disconnecting starts all features again. What the app configured stays.
    const options = rs.sai?.options;
    rs.sai = new SAI(rs);
    if (options) { rs.sai.configureApp(options); }
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
      if (saved?.webId) { rs.sai.setWebID(saved.webId); }
    } catch { /* unavailable */ }
    if (rs.backend === 'sai') {
      rs._saiPreviousRemote = rs.remote;
      rs.remote = rs.sai;
    }
  }

  static _rs_supported(): boolean { return typeof globalThis.fetch === 'function' && typeof indexedDB !== 'undefined'; }

  static _rs_cleanup(rs): Promise<void> {
    if (rs._saiPreviousRemote) { rs.remote = rs._saiPreviousRemote; delete rs._saiPreviousRemote; }
    if (!rs.sai) { return undefined; }
    rs.sai.configure({ userAddress: null, token: null });
    // Otherwise this could remove what the next sign-in has just stored.
    return rs.sai.clearing;
  }
}

export = SAI;
