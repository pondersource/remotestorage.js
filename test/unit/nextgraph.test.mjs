import { expect } from 'chai';
import { IDBFactory } from 'fake-indexeddb';
import { createRequire, registerHooks } from 'node:module';
import { Access } from '../../build/access.js';
import { documentRevision, documentHeads, readLedger } from '../../build/document-ledger.js';
import { encodeRecord } from '../../build/onedrive-format.js';
import { jsonReadbackContract } from '../helpers/json-readback-contract.mjs';
import { syncFolderListing } from '../helpers/sync-folder-listing.mjs';

// Replace only the native SDK boundary. These tests do not establish wallet or
// broker interoperability; the production bundle uses the pinned real SDKs.
let sdkLoads = 0;
const originalIndexedDB = globalThis.indexedDB;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@ng-org/web' || specifier === '@ng-org/orm') return { url: 'mock:' + specifier, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('mock:@ng-org/')) { sdkLoads++; }
    if (url === 'mock:@ng-org/web') return { format: 'commonjs', shortCircuit: true, source: `
      exports.init = async cb => cb({status:'loggedin',session:{session_id:'session',private_store_id:'private'}});
      exports.ng = {sparql_query:async()=>globalThis.ngFixture.query(), doc_create:async()=>{globalThis.ngFixture.created++;return globalThis.ngFixture.collection;},sparql_update:async()=>{}};` };
    if (url === 'mock:@ng-org/orm') return { format: 'commonjs', shortCircuit: true, source: `
      exports.initNg=()=>{};
      exports.DiscreteOrmSubscription={getOrCreate:()=>globalThis.ngFixture.subscription};` };
    return next(url, context);
  }
});
const NextGraph = createRequire(import.meta.url)('../../build/nextgraph.js');
// Native SDK requires are deferred until connect; keep boundary hooks alive.
after(() => { hooks.deregister(); globalThis.indexedDB = originalIndexedDB; });
function fixture() {
  globalThis.indexedDB = new IDBFactory();
  globalThis.ngFixture?.backend?.configure({ token: null });
  const documents = {}, events = [];
  const f = { collection: 'did:ng:collection-' + crypto.randomUUID(), documents, commits: 0, closed: 0, created: 0,
    query: () => ({ results: { bindings: [{ id: { value: f.collection } }] } }) };
  f.subscription = { readyPromise: Promise.resolve(documents), beginTransaction() {},
    async commitTransaction() { f.commits++; if (f.failCommit) throw Error('Local storage failed'); }, close() { f.closed++; } };
  globalThis.ngFixture = f;
  const rs = { remote: { connected: false }, local: {}, access: new Access(),
    setBackend(backend) { this.backend = backend; }, _fireReady() {}, _emit(...args) { events.push(args); } };
  rs.access.claim('notes', 'rw');
  f.rs = rs; f.events = events; f.backend = new NextGraph(rs); return f;
}
const envelope = async text => JSON.parse(await encodeRecord(text, 'text/plain'));
function add(f, record) { f.documents['rs_revision_' + record.id] = JSON.stringify(record); }

describe('Nextgraph document ledger (native SDK boundary mocked)', function() {
  it('does not evaluate native SDK modules when loading or constructing the backend', function() {
    const f = fixture();
    expect(f.backend.connected).to.equal(false);
    expect(sdkLoads).to.equal(0);
  });
  it('never treats a wallet URL hint as consent to a new wallet origin', function() {
    const previous = globalThis.window;
    try {
      globalThis.window = { self: {}, top: {}, location: {href:'https://app.example/?rs-nextgraph-wallet=https%3A%2F%2Fother-wallet.example'},
        localStorage: {getItem:()=>'https://nextgraph.net'}, addEventListener() {} };
      const f = fixture(), handlers = [];
      f.rs.backend = 'nextgraph'; f.rs.on = (...args) => handlers.push(args);
      NextGraph._rs_init(f.rs);
      expect(f.rs.nextgraph.getWalletURL()).to.equal('https://other-wallet.example');
      expect(handlers).to.deep.equal([]);
      window.location.href = 'https://app.example/?rs-nextgraph-wallet=https%3A%2F%2Fnextgraph.net';
      NextGraph._rs_init(f.rs);
      expect(handlers).to.have.length(1);
      expect(handlers[0][0]).to.equal('features-loaded');
    } finally { if (previous === undefined) { delete globalThis.window; } else { globalThis.window = previous; } }
  });
  it('gives data modules the native session until the user disconnects', async function() {
    const f = fixture();
    let refused;
    await f.backend.getNativeConnection().catch(error => { refused = error; });
    expect(refused.message).to.match(/not connected/);
    await f.backend.connect();
    const native = await f.backend.getNativeConnection();
    expect(native.backend).to.equal('nextgraph');
    expect(native.session).to.deep.equal({session_id:'session',private_store_id:'private'});
    expect(await native.ng.doc_create('session', 'Graph', 'data:graph', 'store', undefined)).to.equal(f.collection);
    expect((await native.ng.sparql_query('session', 'SELECT')).results.bindings).to.have.length(1);
    f.backend.configure({ token: null });
    await native.ng.sparql_update('session', 'INSERT').catch(error => { refused = error; });
    expect(refused.message).to.match(/was closed/);
  });
  it('opens the private collection and writes through an awaited native transaction', async function() {
    const f = fixture(); await f.backend.connect();
    const created = await f.backend.put('/notes/a', 'hello', 'text/plain', {ifNoneMatch:'*'});
    expect(created.statusCode).to.equal(201); expect(f.commits).to.equal(1);
    expect(f.rs.remote).to.equal(f.backend); expect(f.backend.deliveryState).to.equal('local');
    expect(await f.backend.get('/notes/a')).to.include({statusCode:200,body:'hello',revision:created.revision});
    expect((await f.backend.put('/notes/a','collision','text/plain',{ifNoneMatch:'*'})).statusCode).to.equal(412);
    expect((await f.backend.put('/notes/a','stale','text/plain',{ifMatch:'stale'})).statusCode).to.equal(412);
  });
  it('lists documents that are named like a JavaScript object property', async function() {
    const f = fixture(); await f.backend.connect();
    const names = ['__proto__', 'constructor', 'toString'];
    for (const name of names) { await f.backend.put('/notes/' + name, name, 'text/plain'); }
    expect(Object.keys((await f.backend.get('/notes/')).body)).to.have.members(names);
  });
  it('requires a reload before using a different wallet after native initialization', async function() {
    const f = fixture();
    let error;
    try { await f.backend.connect('https://another-wallet.example'); } catch (value) { error = value; }
    expect(error?.message).to.match(/Reload this app/);
    expect(f.backend.getWalletURL()).to.equal('https://nextgraph.net');
    await f.backend.connect();
    expect(f.backend.connected).to.equal(true);
  });
  it('preserves JSON text through real Sync revalidation of an acknowledged write', async function() {
    const f = fixture(); await f.backend.connect();
    const acknowledged = '{ "title": "first", "unknown": [1, 2] }\n';
    await f.backend.put('/notes/record.json', acknowledged, 'application/json');
    await jsonReadbackContract(await f.backend.get('/notes/record.json'), acknowledged, '{"title":"pending"}');
  });
  it('prefers an edit over a concurrent deletion, and keeps both until the next write', async function() {
    const f=fixture(); await f.backend.connect();
    const base=documentRevision('/notes/a',[],await envelope('base')); add(f,base);
    const left=documentRevision('/notes/a',[base],await envelope('left'));
    const right=documentRevision('/notes/a',[base]); add(f,left);add(f,right);
    expect(await f.backend.get('/notes/a')).to.deep.include({ statusCode: 200, body: 'left', revision: left.id });
    expect((await f.backend.get('/notes/')).body).to.deep.equal({ a: { ETag: left.id } });
    expect((await f.backend.put('/notes/a','overwrite','text/plain',{ifNoneMatch:'*'})).statusCode).to.equal(412);
    expect((await f.backend.put('/notes/a','overwrite','text/plain',{ifMatch:right.id})).statusCode).to.equal(412);
    expect(f.backend.getConflicts('/notes/a')).to.have.length(2);
    await f.backend.resolveConflict('/notes/a',left.id);
    expect((await f.backend.get('/notes/a')).body).to.equal('left');
    expect(readLedger(f.documents)).to.have.length(4);
  });
  it('chooses the last of two concurrent edits and tells the browser that made the other one', async function() {
    const f=fixture(); await f.backend.connect();
    const base=documentRevision('/notes/a',[],await envelope('base')); add(f,base);
    const lost={...documentRevision('/notes/a',[base],await envelope('mine')),created:base.created+1};
    const later={...documentRevision('/notes/a',[lost],await envelope('mine again')),created:base.created+2};
    const winner={...documentRevision('/notes/a',[base],await envelope('theirs')),created:base.created+3};
    for (const record of [lost,later,winner]) { add(f,record); }
    expect((await f.backend.get('/notes/a')).body).to.equal('theirs');
    expect((await f.backend.lostSince('/notes/a', later.id)).body).to.equal('base');
    expect((await f.backend.lostSince('/notes/a', base.id))).to.equal(undefined);
    const merged=await f.backend.put('/notes/a','merged','text/plain',{ifMatch:winner.id});
    expect(merged.statusCode).to.equal(200);
    expect(f.backend.getConflicts('/notes/a')).to.have.length(1);
    expect((await f.backend.lostSince('/notes/a', later.id)).body).to.equal('base');
    expect((await f.backend.lostSince('/notes/a', winner.id))).to.equal(undefined);
  });
  it('retains tombstones and rejects stale writes after deletion', async function() {
    const f=fixture();await f.backend.connect();
    const first=await f.backend.put('/notes/a','first','text/plain');
    expect((await f.backend.delete('/notes/a',{ifMatch:first.revision})).statusCode).to.equal(204);
    expect((await f.backend.get('/notes/a')).statusCode).to.equal(404);
    expect((await f.backend.put('/notes/a','old','text/plain',{ifMatch:first.revision})).statusCode).to.equal(412);
    expect(readLedger(f.documents)).to.have.length(2);
  });
  it('aggregates every descendant revision in a stable directory validator', async function() {
    const f=fixture();await f.backend.connect();
    const a=await f.backend.put('/notes/folder/a','a','text/plain');
    const b=await f.backend.put('/notes/folder/b','b','text/plain');
    const listing=await f.backend.get('/notes/');
    expect(listing.body['folder/'].ETag).to.equal([a.revision,b.revision].sort().join(','));
    expect(await syncFolderListing('/notes/',listing)).to.deep.equal(['folder/']);
    expect((await f.backend.get('/notes/',{ifNoneMatch:listing.revision})).statusCode).to.equal(304);
    await f.backend.put('/notes/folder/a','new','text/plain');
    expect((await f.backend.get('/notes/',{ifNoneMatch:listing.revision})).statusCode).to.equal(200);
    expect((await f.backend.get('/notes/')).body['folder/'].ETag).not.to.equal(listing.body['folder/'].ETag);
  });
  it('validates a whole import before writing, preserves exact bytes, and refuses overwrites', async function() {
    const f=fixture();await f.backend.connect();
    const file=JSON.parse(await encodeRecord('{ "unknown": [1, 2] }\n','application/json'));
    const snapshot={format:'pondersource-rs-documents',version:1,records:[{path:'/notes/a',file}]};
    expect(await f.backend.importSnapshot(snapshot)).to.deep.equal([{path:'/notes/a',statusCode:201}]);
    expect(documentHeads(readLedger(f.documents),'/notes/a')[0].file).to.deep.equal(file);
    expect(await f.backend.importSnapshot(snapshot)).to.deep.equal([{path:'/notes/a',statusCode:412}]);
    let failed=false;
    try { await f.backend.importSnapshot({...snapshot,records:[{path:'/notes/new',file},{path:'/private/a',file}]}); } catch {failed=true;}
    expect(failed).to.equal(true);expect(f.commits).to.equal(1);
  });
  it('exports guest cache scopes without fetching remote data or deleting the source', async function() {
    const f=fixture(); const calls=[];
    f.rs.local.get=async path=>{calls.push(path);return path.endsWith('/')?{statusCode:200,body:path.replace('/public','')==='/notes/'?{'a':{},'nested/':{}}:{b:{}}}:{statusCode:200,body:'original',contentType:'text/turtle'};};
    const snapshot=await f.backend.exportSnapshot();
    expect(snapshot.records.map(r=>r.path)).to.deep.equal(['/notes/a','/notes/nested/b','/public/notes/a','/public/notes/nested/b']);
    expect(calls.every(path=>path.startsWith('/notes/')||path.startsWith('/public/notes/'))).to.equal(true);
    expect(f.commits).to.equal(0);
  });
  it('keeps durable recovery available after a failed SDK view and cancels a delayed payload on disconnect', async function() {
    const f=fixture();await f.backend.connect();f.failCommit=true;
    const saved=await f.backend.put('/notes/a','hello','text/plain');
    expect(saved.statusCode).to.equal(201);expect(f.backend.connected).to.equal(true);expect(f.closed).to.equal(1);
    expect((await f.backend.get('/notes/a')).body).to.equal('hello');
    expect((await f.backend.exportRecovery()).records).to.have.length(1);
    expect(f.backend.deliveryState).to.equal('needs-attention');
    expect(f.backend.requiresReload).to.equal(true);
    f.backend.configure({token:null});
    const reopened=new NextGraph({...f.rs,remote:{connected:false}});
    await reopened.connect();
    expect((await reopened.get('/notes/a')).body).to.equal('hello');
    expect(reopened.deliveryState).to.equal('needs-attention');
    reopened.configure({token:null});
    const g=fixture();await g.backend.connect();let release;
    const body=new Blob(['old']);body.arrayBuffer=()=>new Promise(resolve=>{release=resolve;});
    const pending=g.backend.put('/notes/a',body,'text/plain');
    g.backend.configure({userAddress:null,token:null});release(new Uint8Array([1]).buffer);
    let error;try{await pending;}catch(e){error=e;}
    expect(error.message).to.include('cancelled');expect(g.commits).to.equal(0);
  });
  it('rejects overlapping connects and prevents two adapters sharing a mutable SDK transaction', async function() {
    const f=fixture();let release, queried;
    const started=new Promise(resolve=>{queried=resolve;});
    f.query=()=>new Promise(resolve=>{release=resolve;queried();});
    const first=f.backend.connect();await started;
    let error;try{await f.backend.connect();}catch(e){error=e;}
    expect(error.message).to.include('already in progress');
    release({results:{bindings:[{id:{value:f.collection}}]}});await first;
    const rs={...f.rs,remote:{connected:false}};
    const second=new NextGraph(rs);
    f.query=()=>({results:{bindings:[{id:{value:f.collection}}]}});
    try{await second.connect();}catch(e){error=e;}
    expect(error.message).to.include('one remoteStorage instance');
    f.backend.configure({token:null});await second.connect();
    expect(second.connected).to.equal(true);second.configure({token:null});
  });

  it('refuses ambiguous collections and cyclic or unrelated histories', async function() {
    const f=fixture();f.query=()=>({results:{bindings:[{id:{value:'did:ng:one'}},{id:{value:'did:ng:two'}}]}});
    let error;try{await f.backend.connect();}catch(e){error=e;}
    expect(error.message).to.include('Multiple');expect(f.backend.connected).to.equal(false);
    const a=documentRevision('/notes/a',[],await envelope('a'));a.parents=[a.id];
    expect(()=>readLedger({['rs_revision_'+a.id]:JSON.stringify(a)})).to.throw('unrelated');
  });

  it('reopens an offline archive and replays exactly the original IDs when the native view returns', async function() {
    const f=fixture();await f.backend.connect();
    const first=await f.backend.put('/notes/a','durable original','text/plain');
    const archived=await f.backend.exportRecovery();
    f.backend.configure({token:null});
    f.query=()=>{throw Error('Native graph unavailable');};
    const reopened=new NextGraph({...f.rs,remote:{connected:false}});
    await reopened.connect();
    expect((await reopened.get('/notes/a')).body).to.equal('durable original');
    expect(reopened.deliveryState).to.equal('needs-attention');
    f.documents={};f.subscription.readyPromise=Promise.resolve(f.documents);
    f.query=()=>({results:{bindings:[{id:{value:f.collection}}]}});
    expect(await reopened.resumeNative()).to.equal(true);
    expect(readLedger(f.documents)).to.deep.equal(archived.records);
    expect((await reopened.get('/notes/a')).revision).to.equal(first.revision);
    expect(f.created).to.equal(0);
    reopened.configure({token:null});
  });

  it('rejects newly visible collection ambiguity and preserves the prior valid archive', async function() {
    const f=fixture();await f.backend.connect();
    await f.backend.put('/notes/a','retained','text/plain');
    const before=await f.backend.exportRecovery();
    f.backend.configure({token:null});
    f.query=()=>({results:{bindings:[{id:{value:'did:ng:other-native-collection'}}]}});
    const reopened=new NextGraph({...f.rs,remote:{connected:false}});
    let error;try{await reopened.connect();}catch(value){error=value;}
    expect(error.message).to.include('Multiple');
    expect(await f.backend.exportRecovery()).to.deep.equal(before);
    expect(f.created).to.equal(0);
  });

  it('shows newly received native conflict heads and archives them before recovery export', async function() {
    const f=fixture();await f.backend.connect();
    const first=await f.backend.put('/notes/a','original','text/plain');
    const incoming=documentRevision('/notes/a',[],await envelope('incoming'));
    f.documents['rs_revision_'+incoming.id]=JSON.stringify(incoming);
    expect(f.backend.listConflicts()).to.have.length(1);
    expect(f.backend.getConflicts('/notes/a').map(record=>record.id)).to.have.members([first.revision,incoming.id]);
    const archive=await f.backend.exportRecovery();
    expect(archive.records.map(record=>record.id)).to.have.members([first.revision,incoming.id]);
    delete f.documents['rs_revision_'+incoming.id];
    expect((await f.backend.exportRecovery()).records).to.have.deep.members(archive.records);
  });
});
