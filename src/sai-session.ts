import * as oauth from 'oauth4webapi';
import type { SAIRegistration } from './native-connection';

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';
export const ID_JAG = 'urn:ietf:params:oauth:token-type:id-jag';
const DATABASE = 'remotestorage-sai';
const MARGIN = 30000;
const { DPoP: proof, None: publicClient } = oauth;

/** What the user's WebID document (LWS controlled identifier document) says about them. */
export interface SAIProfile { webId: string; issuer: string; agent: string; grants: string }
export interface SAIClient { clientId: string; redirectUri: string }

interface Pending extends SAIClient {
  profile: SAIProfile; keyPair: CryptoKeyPair; state: string; nonce: string; verifier: string; created: number;
}
interface Stored {
  profile: SAIProfile; clientId: string; keyPair: CryptoKeyPair;
  accessToken: string; refreshToken?: string; expires: number;
}

export function webURL(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) || url.username || url.password) {
    throw new Error('SAI requires HTTPS URLs, or HTTP on localhost for development.');
  }
  return url;
}

/** Never sends cookies, follows a redirect only when asked to, and always ends. */
export function request(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return fetch(String(url), { redirect: 'error', ...init, credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', signal: AbortSignal.timeout(30000) });
}

/** Find the sign-in server, the authorization agent and the grants of a WebID. */
export async function discoverSAI(webId: string): Promise<SAIProfile> {
  // A WebID may be a short address that leads to the document. The document itself says whose it is.
  const response = await request(webURL(webId), { headers: { Accept: 'application/cid' }, redirect: 'follow' });
  if (!response.ok) { throw new Error('Could not read this WebID (HTTP ' + response.status + ').'); }
  const document = await response.json().catch(() => undefined);
  if (document?.id !== webId) { throw new Error('This address is not a WebID with Solid Application Interoperability.'); }
  const services = [].concat(document.service || []);
  const service = (name: string): string => {
    const found = services.find(item => [].concat(item?.type || []).some(type => String(type).split(/[#/]/).pop() === name));
    if (typeof found?.serviceEndpoint !== 'string') { throw new Error('This WebID does not name its ' + name + ', so it cannot be used with SAI.'); }
    return webURL(found.serviceEndpoint).href;
  };
  return { webId, issuer: service('OpenIdProvider'), agent: service('AuthorizationAgent'), grants: service('AccessGrantService') };
}

/** IndexedDB, because it can keep a key that no script can read out. */
async function database<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => { opening.result.createObjectStore('session'); };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction('session', mode);
      const result = action(transaction.objectStore('session'));
      transaction.oncomplete = () => resolve(result.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally { db.close(); }
}
const load = <T>(key: string): Promise<T> => database('readonly', store => store.get(key));
const save = (key: string, value: unknown): Promise<unknown> => database('readwrite', store => store.put(value, key));
const remove = (key: string): Promise<unknown> => database('readwrite', store => store.delete(key));

/** One refresh at a time over all tabs: a refresh token works only once. */
function locked<T>(action: () => Promise<T>, name = DATABASE): Promise<T> {
  return globalThis.navigator?.locks ? navigator.locks.request(name, action) as Promise<T> : action();
}

/**
 * The user's sign-in at their own provider, bound to a key of this browser (DPoP).
 * Its access token goes to that provider only, which exchanges it for an ID-JAG:
 * a short-lived grant for one other server. Storages see only those.
 */
export class SAISession {
  profile: SAIProfile;
  private client: SAIClient;
  constructor(client: SAIClient) { this.client = client; }

  private options(keyPair?: CryptoKeyPair) {
    const client: oauth.Client = { client_id: this.client.clientId };
    return { [oauth.customFetch]: (url: string, init: RequestInit) => request(url, init),
      ...(keyPair && { DPoP: proof(client, keyPair) }) };
  }

  private async provider(issuer: string): Promise<oauth.AuthorizationServer> {
    const url = webURL(issuer);
    const options = { ...this.options(), [oauth.allowInsecureRequests]: url.protocol === 'http:' };
    return oauth.processDiscoveryResponse(url, await oauth.discoveryRequest(url, options));
  }

  /** True when this browser is still signed in as this person. */
  async restore(webId?: string): Promise<boolean> {
    const stored = await load<Stored>('current');
    if (!stored || stored.clientId !== this.client.clientId || (webId && stored.profile.webId !== webId)) { return false; }
    this.profile = stored.profile;
    return true;
  }

  /** The address to send the browser to. */
  async login(profile: SAIProfile): Promise<string> {
    const as = await this.provider(profile.issuer);
    if (!as.authorization_endpoint) { throw new Error('The sign-in server has no authorization page.'); }
    const keyPair = await oauth.generateKeyPair('ES256', { extractable: false }) as CryptoKeyPair;
    const pending: Pending = { ...this.client, profile, keyPair, created: Date.now(), state: oauth.generateRandomState(),
      nonce: oauth.generateRandomNonce(), verifier: oauth.generateRandomCodeVerifier() };
    await save('pending', pending);
    const url = new URL(as.authorization_endpoint);
    const refreshable = as.scopes_supported?.includes('offline_access');
    const parameters = { client_id: pending.clientId, redirect_uri: pending.redirectUri, response_type: 'code',
      scope: 'openid webid' + (refreshable ? ' offline_access' : ''), state: pending.state, nonce: pending.nonce,
      code_challenge: await oauth.calculatePKCECodeChallenge(pending.verifier), code_challenge_method: 'S256',
      dpop_jkt: await this.options(keyPair).DPoP.calculateThumbprint(),
      // Without this a provider may leave out the refresh token.
      ...(refreshable && { prompt: 'consent' }) };
    for (const [key, value] of Object.entries(parameters)) { url.searchParams.set(key, value); }
    return url.href;
  }

  /** Finish the sign-in when the current page is its redirect address. */
  async handleRedirect(): Promise<boolean> {
    const current = new URL(window.location.href);
    if (!current.searchParams.has('state')) { return false; }
    const pending = await load<Pending>('pending');
    if (!pending || pending.state !== current.searchParams.get('state')) { return false; }
    await remove('pending');
    const clean = new URL(current.href);
    for (const key of ['code', 'state', 'iss', 'error', 'error_description']) { clean.searchParams.delete(key); }
    window.history.replaceState(window.history.state, '', clean.href);
    if (pending.clientId !== this.client.clientId || Date.now() - pending.created > 10 * 60 * 1000) {
      throw new Error('The sign-in took too long. Please connect again.');
    }
    const as = await this.provider(pending.profile.issuer), client = { client_id: pending.clientId };
    const parameters = oauth.validateAuthResponse(as, client, current, pending.state);
    const response = await oauth.authorizationCodeGrantRequest(as, client, publicClient(), parameters,
      pending.redirectUri, pending.verifier, this.options(pending.keyPair));
    const tokens = await oauth.processAuthorizationCodeResponse(as, client, response,
      { expectedNonce: pending.nonce, requireIdToken: true });
    const claims = oauth.getValidatedIdTokenClaims(tokens);
    if ((claims.webid || claims.sub) !== pending.profile.webId) {
      throw new Error('You signed in as another person than ' + pending.profile.webId + '.');
    }
    await this.store({ profile: pending.profile, clientId: pending.clientId, keyPair: pending.keyPair }, tokens);
    this.profile = pending.profile;
    return true;
  }

  private async store(session: Omit<Stored, 'accessToken' | 'expires'>, tokens: oauth.TokenEndpointResponse): Promise<Stored> {
    const stored = { ...session, accessToken: tokens.access_token, refreshToken: tokens.refresh_token || session.refreshToken,
      expires: Date.now() + (tokens.expires_in ?? 300) * 1000 };
    await save('current', stored);
    return stored;
  }

  private async current(): Promise<Stored> {
    return locked(async () => {
      const stored = await load<Stored>('current');
      if (!stored || !this.profile || stored.profile.webId !== this.profile.webId) { throw new Error('SAI sign-in ended. Please connect again.'); }
      if (stored.expires > Date.now() + MARGIN) { return stored; }
      if (!stored.refreshToken) { throw new Error('SAI sign-in expired. Please connect again.'); }
      const as = await this.provider(stored.profile.issuer), client = { client_id: stored.clientId };
      const response = await oauth.refreshTokenGrantRequest(as, client, publicClient(), stored.refreshToken, this.options(stored.keyPair));
      return this.store(stored, await oauth.processRefreshTokenResponse(as, client, response));
    });
  }

  /** A grant that only `audience` accepts, and only for `storage` when given. */
  idJag(audience: string, storage?: string): Promise<string> {
    // One at a time: sai-js gives two requests for one storage at the same moment only one usable grant.
    return locked(() => this.exchange(audience, storage), DATABASE + '-exchange');
  }

  private async exchange(audience: string, storage?: string): Promise<string> {
    const stored = await this.current();
    const issuer = stored.profile.issuer;
    const metadata = await request(new URL('/.well-known/lws-configuration', issuer), { headers: { Accept: 'application/json' } });
    if (!metadata.ok) { throw new Error('The sign-in server does not support token exchange for SAI.'); }
    const endpoint = webURL((await metadata.json()).token_endpoint);
    if (endpoint.origin !== new URL(issuer).origin) { throw new Error('The token address of the sign-in server is on another origin.'); }
    const as = { issuer, token_endpoint: endpoint.href }, client = { client_id: stored.clientId };
    const response = await oauth.genericTokenEndpointRequest(as, client, publicClient(), EXCHANGE, new URLSearchParams({
      requested_token_type: ID_JAG, audience, subject_token: stored.accessToken, subject_token_type: ACCESS_TOKEN,
      ...(storage && { resource: storage }) }), { ...this.options(stored.keyPair), [oauth.allowInsecureRequests]: endpoint.protocol === 'http:' });
    // The answer is a grant and not an access token, which the type N_A says.
    const result = await oauth.processGenericTokenEndpointResponse(as, client, response, { recognizedTokenTypes: { 'n_a': () => undefined } });
    return result.access_token;
  }

  async clear(): Promise<void> {
    this.profile = undefined;
    await remove('pending');
    await remove('current');
  }
}

const list = <T>(value: T | T[]): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];
const term = (value: string): string => String(value).split(/[#/:]/).pop();

/** The parts of the user's grants for this app that rs.js needs. */
export function readGrants(documents: any): SAIRegistration[] {
  const found: SAIRegistration[] = [];
  for (const grant of list(documents)) {
    for (const policy of list(grant.access)) {
      for (const permission of list(policy.permission)) {
        const target = permission.target;
        const scope = term(policy.scopeOfGrant || grant.scopeOfGrant);
        // `source` names the registration itself, or the selected records when only those were given.
        const registration = target?.hasDataRegistration || (scope !== 'SelectedFromRegistry' && list(target?.source)[0]);
        if (!registration || !target.registeredShapeTree || !target.storage) { continue; }
        found.push({ registration, storage: target.storage, shapeTree: target.registeredShapeTree, owner: target.owner,
          scope, actions: list<string>(permission.action).map(term) });
      }
    }
  }
  return found;
}

export interface SAIOptions {
  /** Address of this app's client ID document. It names the app's access needs. */
  clientId: string;
  /** Where the sign-in returns to. Must be listed in the client ID document. */
  redirectUri: string;
  /** The shape tree for the files of each module, such as `{ notes: 'https://…/files/notes.jsonld' }`. */
  shapeTrees: Record<string, string>;
}
