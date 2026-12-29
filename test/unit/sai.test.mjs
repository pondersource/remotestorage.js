import { expect } from 'chai';
import SAI from '../../build/sai.js';
import LWSPathMap from '../../build/lws-path-map.js';
import { discoverSAI, readGrants } from '../../build/sai-session.js';
import { saiDocuments } from '../../scripts/sai-documents.mjs';

const webId = 'https://id.example/alice';
const tree = name => 'https://app.example/trees/' + name + '.jsonld';
const INDEX = 'application/vnd.remotestorage.lws-index+json';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const failure = promise => Promise.resolve(promise).then(() => undefined, error => error.message);

/** A grant the way sai-js at effad82 sends it. */
function grant({ name = 'notes', scope = 'AllFromRegistry', owner = webId, action = ['delete', 'modify', 'create', 'read'], source, ...target }) {
  return { type: ['AccessGrant'], scopeOfGrant: scope, access: [{ scopeOfGrant: scope, permission: [{ assigner: owner,
    assignee: 'https://app.example/id.jsonld', action, target: { owner, storage: 'https://data.example/alice/',
      source: [source || 'https://data.example/alice/' + name], registeredShapeTree: tree(name), ...target } }] }] };
}

describe('SAI', () => {
  let realFetch, answers;

  beforeEach(() => {
    answers = {};
    realFetch = globalThis.fetch;
    globalThis.fetch = async url => { if (!answers[url]) { throw new Error('Unexpected request: ' + url); } return answers[url](); };
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  describe('WebID', () => {
    const service = (type, serviceEndpoint) => ({ type, serviceEndpoint });
    const services = [service('https://www.w3.org/ns/lws#OpenIdProvider', 'https://auth.example/'),
      service('http://www.w3.org/ns/solid/interop#AuthorizationAgent', 'https://auth.example/agent'),
      service('https://www.w3.org/ns/lws#AccessGrantService', 'https://auth.example/grants')];

    it('names the sign-in server, the agent and the grants', async () => {
      answers[webId] = () => json({ id: webId, service: services });
      expect(await discoverSAI(webId)).to.deep.equal({ webId, issuer: 'https://auth.example/', agent: 'https://auth.example/agent',
        grants: 'https://auth.example/grants' });
    });

    it('is refused when it is of someone else, has no SAI or is not on HTTPS', async () => {
      answers[webId] = () => json({ id: 'https://id.example/bob', service: services });
      expect(await failure(discoverSAI(webId))).to.match(/not a WebID with Solid Application Interoperability/);
      answers[webId] = () => json({ id: webId, service: services.slice(0, 1) });
      expect(await failure(discoverSAI(webId))).to.match(/does not name its AuthorizationAgent/);
      expect(await failure(discoverSAI('http://id.example/alice'))).to.match(/HTTPS/);
    });
  });

  describe('grants', () => {
    it('give the registration, also when only some records were selected', () => {
      const [all, some] = readGrants([grant({}), grant({ scope: 'SelectedFromRegistry', source: 'https://data.example/alice/record',
        hasDataRegistration: 'https://data.example/alice/notes' })]);
      expect(all).to.deep.equal({ registration: 'https://data.example/alice/notes', storage: 'https://data.example/alice/',
        shapeTree: tree('notes'), owner: webId, scope: 'AllFromRegistry', actions: ['delete', 'modify', 'create', 'read'] });
      expect(some.registration).to.equal('https://data.example/alice/notes');
    });

    it('are skipped when they do not say what they are for', () => {
      expect(readGrants([grant({ registeredShapeTree: undefined }), { type: ['AccessGrant'] },
        grant({ scope: 'SelectedFromRegistry', source: 'https://data.example/alice/record' })])).to.deep.equal([]);
      expect(readGrants([])).to.deep.equal([]);
    });
  });

  describe('modules', () => {
    let sai, asked;
    const previous = {};

    beforeEach(() => {
      asked = [];
      for (const key of ['window', 'localStorage', 'sessionStorage']) { previous[key] = Object.getOwnPropertyDescriptor(globalThis, key); }
      const storage = () => { const items = {}; return { getItem: key => items[key] ?? null, setItem: (key, value) => { items[key] = value; },
        removeItem: key => { delete items[key]; } }; };
      const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
      define('window', { location: { origin: 'https://app.example', href: 'https://app.example/', assign: url => asked.push(url) } });
      define('localStorage', storage());
      define('sessionStorage', storage());
      const rs = { remote: { connected: false, stopWaitingForToken() {} }, local: {}, _emit() {}, setBackend() {}, _fireReady() {},
        access: { scopes: [{ name: 'notes', mode: 'rw' }, { name: 'photos', mode: 'r' }] } };
      sai = new SAI(rs);
      sai.configureApp({ clientId: 'https://app.example/id.jsonld', redirectUri: 'https://app.example/', shapeTrees: { notes: tree('notes'), photos: tree('photos') } });
      sai.setWebID(webId);
      const profile = { webId, issuer: 'https://auth.example/', agent: 'https://auth.example/agent', grants: 'https://auth.example/grants' };
      sai.session = { profile, restore: async () => true, idJag: async () => 'id-jag', clear: async () => {}, handleRedirect: async () => false };
      answers[webId] = () => json({ id: webId, service: [{ type: 'OpenIdProvider', serviceEndpoint: profile.issuer },
        { type: 'AuthorizationAgent', serviceEndpoint: profile.agent }, { type: 'AccessGrantService', serviceEndpoint: profile.grants }] });
      answers['https://auth.example/agent'] = () => json({ 'interop:hasAuthorizationRedirectEndpoint': { '@id': 'https://ui.example/authorize' } });
      // The files are the work of the LWS backend, which has its own tests.
      sai.volume = async container => ({ href: container, online: true, closed: false, closeContainer() { this.closed = true; },
        get: async path => ({ statusCode: 200, body: path.endsWith('/') ? { [container.split('/').pop() + '/']: { ETag: '1' } } : container }),
        put: async () => ({ statusCode: 201 }), delete: async () => ({ statusCode: 200 }) });
    });
    afterEach(() => {
      for (const [key, value] of Object.entries(previous)) { if (value) { Object.defineProperty(globalThis, key, value); } else { delete globalThis[key]; } }
    });
    const grants = (...list) => { answers['https://auth.example/grants'] = () => json(list); };

    it('each have a registration of their own, private and public files together', async () => {
      grants(grant({}), grant({ name: 'photos', action: ['read'] }));
      await sai.connect();
      expect(sai.connected).to.equal(true);
      expect((await sai.get('/notes/a.txt')).body).to.equal('https://data.example/alice/notes');
      expect((await sai.get('/public/notes/a.txt')).body).to.equal('https://data.example/alice/notes');
      expect((await sai.get('/photos/b.png')).body).to.equal('https://data.example/alice/photos');
      expect(Object.keys((await sai.get('/')).body).sort()).to.deep.equal(['notes/', 'photos/']);
      expect(await failure(sai.get('/contacts/c'))).to.match(/no SAI access/);
      expect(await failure(sai.put('/loose.txt', 'x', 'text/plain'))).to.match(/outside a module/);
    });

    it('use the same registration on every device when there are more', async () => {
      const photos = grant({ name: 'photos', action: ['read'] });
      const first = grant({ source: 'https://data.example/alice/1' }), second = grant({ source: 'https://data.example/alice/2' });
      for (const list of [[first, second], [second, first]]) {
        grants(...list, photos);
        await sai.open();
        expect((await sai.get('/notes/a.txt')).body).to.equal('https://data.example/alice/1');
      }
    });

    it('do not use what others shared, and ask the user for access only once', async () => {
      const timeout = SAI.grantTimeout;
      SAI.grantTimeout = 0;
      try {
        // Of someone else, only some records, or without the right to write.
        for (const useless of [grant({ owner: 'https://id.example/bob' }), grant({ action: ['read'] }),
          grant({ scope: 'SelectedFromRegistry', hasDataRegistration: 'https://data.example/alice/notes' })]) {
          asked = [];
          sessionStorage.removeItem('remotestorage:sai:asked');
          grants(useless, grant({ name: 'photos', action: ['read'] }));
          expect(await sai.handleIncomingRedirect()).to.equal(false);
          expect(asked).to.deep.equal(['https://ui.example/authorize?client_id=https%3A%2F%2Fapp.example%2Fid.jsonld']);
          expect(await failure(sai.handleIncomingRedirect())).to.match(/did not get access/);
          expect(asked).to.have.length(1);
          expect(sai.connected).to.equal(false);
        }
      } finally { SAI.grantTimeout = timeout; }
    });

    it('need a shape tree, also for an app that claims everything', async () => {
      sai.rs.access.scopes = [{ name: '*', mode: 'rw' }];
      expect(await failure(sai.connect())).to.match(/Set a shape tree for "\*"/);
    });

    it('stop working after a disconnect', async () => {
      grants(grant({}), grant({ name: 'photos', action: ['read'] }));
      await sai.connect();
      const native = await sai.getNativeConnection();
      expect(native.registrations.map(item => item.shapeTree)).to.deep.equal([tree('notes'), tree('photos')]);
      expect(await failure(native.fetch('https://elsewhere.example/'))).to.match(/no SAI access/);
      const volumes = [...sai.modules.values()];
      sai.configure({ userAddress: null, token: null });
      expect(volumes.every(volume => volume.closed)).to.equal(true);
      expect(await failure(native.fetch('https://data.example/alice/notes'))).to.match(/was closed/);
      expect(await failure(sai.get('/notes/a.txt'))).to.match(/not connected/);
      expect(localStorage.getItem('remotestorage:sai')).to.equal(null);
    });

    it('can be connected again after a disconnect without configuring the app again', async () => {
      const { rs } = sai;
      rs.sai = sai;
      let cleared = false;
      sai.session.clear = async () => { await new Promise(resolve => { setTimeout(resolve, 5); }); cleared = true; };
      await SAI._rs_cleanup(rs);
      expect(cleared).to.equal(true);
      SAI._rs_init(rs);
      expect(rs.sai).not.to.equal(sai);
      expect(rs.sai.options).to.deep.equal(sai.options);
      expect(rs.sai.session).to.be.an('object');
      expect(rs.sai.webId).to.equal(undefined);
    });
  });

  describe('files in a registration', () => {
    const root = 'https://data.example/alice/notes';
    let members, requests, map;

    beforeEach(() => {
      members = new Map([['https://data.example/alice/cut-off', undefined]]);
      requests = [];
      let revision = 0;
      const store = (url, body, type) => members.set(url, { body, type, etag: '"' + ++revision + '"' });
      const send = async (url, { method = 'GET', headers = {}, body } = {}) => {
        requests.push(method + ' ' + (url === root ? 'root' : members.get(url)?.type === INDEX ? 'index' : 'file'));
        if (url === root && method === 'GET') {
          return json({ id: root, items: [...members].map(([id, member]) => ({ id, type: 'DataResource', format: member?.type || 'application/octet-stream' })) });
        }
        if (url === root) {
          if (!/^[0-9a-f]{8}-/.test(headers.Slug)) { return new Response(null, { status: 400 }); }
          const location = 'https://data.example/alice/' + headers.Slug;
          store(location, body, headers['Content-Type']);
          return new Response(null, { status: 201, headers: { Location: location } });
        }
        const member = members.get(url);
        if (!member) { return new Response(null, { status: 403 }); }
        if (headers['If-Match'] && headers['If-Match'] !== member.etag) { return new Response(null, { status: 412 }); }
        if (method === 'PUT') { store(url, body, headers['Content-Type']); return new Response(null, { status: 204 }); }
        if (method === 'DELETE') { members.delete(url); return new Response(null, { status: 204 }); }
        return new Response(method === 'HEAD' ? null : member.body, { headers: { 'Content-Type': member.type, ETag: member.etag } });
      };
      const create = () => new LWSPathMap('https://data.example/alice/', root, send, { slug: () => crypto.randomUUID(), exactFormats: true });
      map = create();
      map.again = create;
    });

    it('get an identifier for an address, and are found by name on another device', async () => {
      expect((await map.create('/notes/a b.txt', 'one', 'text/plain')).status).to.equal(201);
      expect((await map.create('/public/notes/c', 'two', 'text/plain')).status).to.equal(201);
      const other = map.again();
      await other.load();
      expect(members.get(other.lookup('/notes/a b.txt')).body).to.equal('one');
      expect(other.lookup('/notes/a b.txt')).to.equal(map.lookup('/notes/a b.txt'));
      expect(Object.keys(await other.listing('/')).sort()).to.deep.equal(['notes/', 'public/']);
    });

    it('are found without asking for each file, and in spite of an upload that was cut off', async () => {
      for (const name of ['a', 'b', 'c']) { await map.create('/notes/' + name, name, 'application/octet-stream'); }
      requests = [];
      await map.again().load();
      expect(requests).to.deep.equal(['GET root', 'GET index']);
    });

    it('that are read at the same time share one look at the index', async () => {
      await map.create('/notes/a', 'a', 'text/plain');
      requests = [];
      await Promise.all([map.load(), map.load(), map.load()]);
      expect(requests).to.deep.equal(['GET root', 'GET index']);
    });

    it('tell a deleted file from one that may not be read', async () => {
      expect(await map.missing('https://data.example/alice/gone')).to.equal(true);
      expect(await map.missing('https://data.example/alice/cut-off')).to.equal(false);
    });
  });

  describe('documents about an app', () => {
    const settings = { base: 'https://app.example/sai/', name: 'My app', redirectUris: ['https://app.example/'],
      modules: { notes: { access: 'rw', label: 'Notes' }, photos: { access: 'r', shapeTree: 'https://shapes.example/Photo' } } };

    it('connect the app, its needs and a shape tree for every module without one', () => {
      const files = saiDocuments(settings);
      expect(Object.keys(files)).to.deep.equal(['id.jsonld', 'access-needs.jsonld', 'access-needs-en.jsonld', 'trees/notes.jsonld', 'trees/notes-en.jsonld']);
      const group = files['id.jsonld']['interop:hasAccessNeedGroup']['@id'];
      const [needs, notes, photos] = files['access-needs.jsonld'];
      expect(needs['@id']).to.equal(group);
      expect(needs['http://www.w3.org/ns/solid/interop#hasAccessNeed']).to.deep.equal([{ '@id': notes['@id'] }, { '@id': photos['@id'] }]);
      expect(notes['http://www.w3.org/ns/solid/interop#registeredShapeTree']['@id']).to.equal('https://app.example/sai/trees/notes.jsonld');
      expect(files['trees/notes.jsonld'][0]['@id']).to.equal('https://app.example/sai/trees/notes.jsonld');
      expect(photos['http://www.w3.org/ns/solid/interop#registeredShapeTree']['@id']).to.equal('https://shapes.example/Photo');
      expect(photos['http://www.w3.org/ns/solid/interop#accessMode']).to.have.length(1);
    });

    it('are refused without a folder address or with an unknown access', () => {
      expect(() => saiDocuments({ ...settings, base: 'https://app.example/sai' })).to.throw(/slash/);
      expect(() => saiDocuments({ ...settings, modules: { notes: { access: 'w' } } })).to.throw(/r or rw/);
    });
  });
});
