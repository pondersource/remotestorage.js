import assert from 'node:assert/strict';
import { expect } from 'chai';
import InMemoryStorage from '../../build/inmemorystorage.js';
import { Sync } from '../../build/sync.js';
import WireClient from '../../build/wireclient.js';
import config from '../../build/config.js';
import { deepClone } from '../../build/util.js';

const path = '/notes/a', type = 'text/plain';
function fixture() {
  const events = [], calls = [];
  const remote = { userAddress: 'same-account', href: 'https://example.test/storage-a/', storageApi: 'draft-dejong-remotestorage-22',
    supportsRevs: true, supportsAtomicCreate: true, getStorageIdentity: WireClient.prototype.getStorageIdentity,
    async get() { calls.push('get'); return { statusCode: 200 }; }, async put() { calls.push('put'); return { statusCode: 200 }; } };
  const rs = { local: new InMemoryStorage(), remote, backend: 'remotestorage', access: { checkPathPermission: () => true },
    caching: { onActivate() {}, checkPath() { return 'ALL'; } }, _emit: (...args) => events.push(args) };
  rs.sync = new Sync(rs); rs.sync.stopped = true; rs.sync.doTasks = () => true;
  const operation = (id = 'current', base = { body: 'base', contentType: type, revision: 'base-revision' }) =>
    ({ version: 1, id, base, destination: rs.sync.destination(), owned: true, state: 'pending' });
  return { rs, events, calls, operation };
}

describe('interrupted write candidate lifecycle', function() {
  it('ignores late success and failure belonging to a replaced operation', async function() {
    const { rs, operation, events } = fixture();
    const node = { path, common: { body: 'base', contentType: type, revision: 'base-revision' },
      local: { body: 'latest local', contentType: type }, push: { body: 'new operation', contentType: type, operation: operation('new') } };
    await rs.local.setNodes({ [path]: node });
    await rs.sync.handleResponse(path, 'put', { statusCode: 201, revision: 'old-ack' }, { operation: { id: 'old' } });
    await rs.sync.handleResponse(path, 'put', { statusCode: 500 }, { operation: { id: 'old' } });
    expect((await rs.local.getNodes([path]))[path]).to.deep.equal(node);
    expect(events).to.deep.equal([]);
  });

  it('acknowledges only its snapshot while preserving a newer local edit', async function() {
    const { rs, operation } = fixture();
    await rs.local.setNodes({ [path]: { path, common: { body: 'base', contentType: type },
      local: { body: 'newer', contentType: type }, push: { body: 'sent', contentType: type, operation: operation() } } });
    await rs.sync.handleResponse(path, 'put', { statusCode: 204, revision: 'sent-revision' }, { operation: { id: 'current' } });
    const node = (await rs.local.getNodes([path]))[path];
    expect(node.common).to.include({ body: 'sent', revision: 'sent-revision' });
    expect(node.local.body).to.equal('newer'); expect(node.push).to.equal(undefined);
  });

  it('defers remote adoption while retaining a pending candidate with no local copy', async function() {
    const { rs, operation } = fixture();
    const node = { path, common: { body: 'base', contentType: type }, push: { body: 'retained', contentType: type, operation: operation() },
      remote: { body: '', contentType: type, revision: 'empty' } };
    expect(rs.sync.autoMerge(node)).to.equal(node);
    await rs.local.setNodes({ [path]: node });
    expect((await rs.local.get(path)).body).to.equal('retained');
    expect(node.common.body).to.equal('base'); expect(node.remote.body).to.equal('');
    await rs.sync.handleResponse(path, 'get', { statusCode: 'offline' }).catch(() => {});
    expect((await rs.local.getNodes([path]))[path].push.body).to.equal('retained');
  });

  it('does not read or mutate a different storage namespace for the same account', async function() {
    const { rs, operation, calls } = fixture();
    await rs.local.setNodes({ [path]: { path, common: {}, push: { body: 'private candidate', contentType: type, operation: operation() } } });
    rs.remote.href = 'https://example.test/storage-b/';
    await assert.rejects(rs.sync.taskUnderLease(path, true), /needs review/);
    expect(calls).to.deep.equal([]);
    expect((await rs.local.get(path)).body).to.equal('private candidate');
  });

  const pending = (operation, fields = {}) => ({ path, common: deepClone(operation.base), local: { body: 'mine', contentType: type },
    push: { body: 'mine', contentType: type, timestamp: Date.now(), operation }, ...fields });
  const recover = async (rs, node, response) => {
    const changes = []; rs.local.emitChange = change => changes.push(change);
    await rs.local.setNodes({ [path]: node });
    await rs.sync.recoverPush(path, node.push.operation.id, response);
    await new Promise(resolve => setTimeout(resolve, 20));
    return { node: (await rs.local.getNodes([path]))[path], conflicts: changes.filter(change => change.origin === 'conflict') };
  };

  it('treats another version as an ordinary conflict, so storing a merged version resolves it', async function() {
    const { rs, operation, events } = fixture();
    const { node, conflicts } = await recover(rs, pending(operation()), { statusCode: 200, body: 'theirs', contentType: type, revision: 'r2' });
    expect(conflicts).to.have.length(1);
    expect(conflicts[0]).to.include({ path, oldValue: 'mine', newValue: 'theirs', lastCommonValue: 'base' });
    expect(node.common).to.include({ body: 'theirs', revision: 'r2' });
    expect(node.push).to.equal(undefined); expect(node.local).to.equal(undefined); expect(events).to.deep.equal([]);
    await rs.local.put(path, 'merged', type);
    const task = await rs.sync.taskUnderLease(path, true);
    expect(task.action).to.equal('put'); expect(task.push.baseRevision).to.equal('r2');
  });

  it('gives the newest local edit in the conflict event', async function() {
    const { rs, operation } = fixture();
    const { conflicts } = await recover(rs, pending(operation(), { local: { body: 'newer', contentType: type } }),
      { statusCode: 200, body: 'theirs', contentType: type, revision: 'r2' });
    expect(conflicts[0].oldValue).to.equal('newer');
  });

  it('restores a document that another client edited while this one deleted it', async function() {
    const { rs, operation } = fixture();
    const { node, conflicts } = await recover(rs, { path, common: {}, local: { body: false }, push: { body: false, operation: operation() } },
      { statusCode: 200, body: 'theirs', contentType: type, revision: 'r2' });
    expect(conflicts[0]).to.include({ newValue: 'theirs' }); expect(node.common.body).to.equal('theirs');
  });

  describe('on a storage that keeps partial uploads', function() {
    const json = 'application/json', base = { body: '{"v":1}', contentType: json, revision: 'base-revision' };
    const damaged = { statusCode: 200, contentType: json, revision: 'r2' };

    for (const body of ['', '{"v":']) {
      it('uploads again after its own upload left ' + JSON.stringify(body), async function() {
        const { rs, operation } = fixture(); rs.remote.keepsPartialUploads = true;
        const mine = { body: '{"v":2}', contentType: json };
        const { node, conflicts } = await recover(rs, { path, common: deepClone(base), local: { ...mine },
          push: { ...mine, operation: operation('current', base) } }, { ...damaged, body });
        expect(conflicts).to.deep.equal([]);
        expect(node.push).to.equal(undefined); expect(node.local.body).to.equal('{"v":2}');
        expect(node.common).to.include({ body: '{"v":1}', revision: 'r2' });
      });
    }

    it('keeps the last complete version on another device', async function() {
      const { rs } = fixture(), changes = []; rs.remote.keepsPartialUploads = true;
      rs.local.emitChange = change => changes.push(change);
      await rs.local.setNodes({ [path]: { path, common: deepClone(base) } });
      await rs.sync.handleResponse(path, 'get', { ...damaged, body: '' });
      const node = (await rs.local.getNodes([path]))[path];
      expect(node.common).to.include({ body: '{"v":1}', revision: 'r2' }); expect(node.remote).to.equal(undefined);
      expect(changes).to.deep.equal([]);
      await rs.sync.handleResponse(path, 'get', { ...damaged, body: '{"v":3}', revision: 'r3' });
      expect((await rs.local.getNodes([path]))[path].common.body).to.equal('{"v":3}');
    });

    it('accepts a text that became empty', async function() {
      const { rs } = fixture(); rs.remote.keepsPartialUploads = true;
      await rs.local.setNodes({ [path]: { path, common: { body: 'text', contentType: type, revision: 'r1' } } });
      await rs.sync.handleResponse(path, 'get', { statusCode: 200, body: '', contentType: type, revision: 'r2' });
      expect((await rs.local.getNodes([path]))[path].common.body).to.equal('');
    });
  });

  it('lists a document again that another client edited while this one deleted it', async function() {
    const { rs, operation } = fixture();
    const folders = {
      '/notes/': { path: '/notes/', common: { itemsMap: { a: true } }, local: { itemsMap: { a: false } } },
      '/': { path: '/', common: { itemsMap: { 'notes/': true } }, local: { itemsMap: { 'notes/': false } } }
    };
    await rs.local.setNodes(folders);
    await recover(rs, { path, common: {}, local: { body: false }, push: { body: false, operation: operation() } },
      { statusCode: 200, body: 'theirs', contentType: type, revision: 'r2' });
    const nodes = await rs.local.getNodes(['/notes/', '/']);
    for (const folder of ['/notes/', '/']) { expect(nodes[folder]).to.deep.equal({ path: folder, common: folders[folder].common }); }
  });

  it('releases a conflict that an earlier version held back', async function() {
    const { rs, operation } = fixture();
    const held = { ...operation(), state: 'conflict', observed: { body: 'theirs', contentType: type, revision: 'r2' } };
    await rs.local.setNodes({ [path]: pending(held) });
    const task = await rs.sync.taskUnderLease(path, true);
    expect(task).to.include({ action: 'get', recovering: true });
  });

  it('trusts an unchanged revision, whatever media type the storage reports', async function() {
    const { rs, operation } = fixture();
    const { node, conflicts } = await recover(rs, pending(operation()), { statusCode: 200, body: 'base', contentType: 'text/plain;charset=UTF-8', revision: 'base-revision' });
    expect(conflicts).to.deep.equal([]); expect(node.local.body).to.equal('mine'); expect(node.push).to.equal(undefined);
  });

  for (const [description, contentType, supportsContentTypes] of [
    ['adds the default charset', 'text/plain;charset=UTF-8', undefined], ['keeps no media types', 'application/octet-stream', false]
  ]) it('recognizes its own version on a storage that ' + description, async function() {
    const { rs, operation } = fixture(); rs.remote.supportsContentTypes = supportsContentTypes;
    const { node, conflicts } = await recover(rs, pending(operation()), { statusCode: 200, body: 'mine', contentType, revision: 'r2' });
    expect(conflicts).to.deep.equal([]);
    expect(node.common).to.include({ body: 'mine', contentType: type, revision: 'r2' }); expect(node.push).to.equal(undefined);
  });

  it('still reports another media type or charset with the same bytes', async function() {
    for (const contentType of ['text/html', 'text/plain;charset=utf-16']) {
      const { rs, operation } = fixture();
      expect((await recover(rs, pending(operation()), { statusCode: 200, body: 'mine', contentType, revision: 'r2' })).conflicts).to.have.length(1);
    }
  });

  for (const capability of [false, undefined]) describe('a missing new document, with supportsAtomicCreate ' + capability, function() {
    const create = (operation, fields) => pending({ ...operation('create', {}), ...fields });
    it('is uploaded again after a request that failed', async function() {
      const { rs, operation } = fixture(); rs.remote.supportsAtomicCreate = capability;
      await rs.local.setNodes({ [path]: create(operation) });
      await assert.rejects(rs.sync.handleResponse(path, 'put', { statusCode: 503 }, { operation: { id: 'create' } }), /503/);
      await rs.sync.recoverPush(path, 'create', { statusCode: 404 });
      const node = (await rs.local.getNodes([path]))[path];
      expect(node.local.body).to.equal('mine'); expect(node.push).to.equal(undefined);
    });

    it('waits while the request may still arrive, and then is uploaded again', async function() {
      const { rs, operation } = fixture(); rs.remote.supportsAtomicCreate = capability;
      await rs.local.setNodes({ [path]: create(operation) });
      await assert.rejects(rs.sync.handleResponse(path, 'put', { statusCode: 'timeout' }, { operation: { id: 'create' } }));
      await assert.rejects(rs.sync.recoverPush(path, 'create', { statusCode: 404 }), /may still be on its way/);
      const nodes = await rs.local.getNodes([path]);
      expect(nodes[path].push.operation.state).to.equal('interrupted');
      nodes[path].push.timestamp -= config.requestTimeout;
      await rs.local.setNodes(nodes);
      await rs.sync.recoverPush(path, 'create', { statusCode: 404 });
      expect((await rs.local.getNodes([path]))[path].push).to.equal(undefined);
    });
  });

  it('retains legacy unowned writes for export without guessing that a live owner died', async function() {
    const { rs, calls } = fixture();
    await rs.local.setNodes({ [path]: { path, common: { body: '', contentType: type }, push: { body: 'legacy candidate', contentType: type } } });
    await assert.rejects(rs.sync.taskUnderLease(path, true), /needs review/);
    expect((await rs.sync.listInterruptedWrites())[0].push.body).to.equal('legacy candidate');
    expect((await rs.local.get(path)).body).to.equal('legacy candidate'); expect(calls).to.deep.equal([]);
  });

  it('keeps explicit empty text, deletion and unknown-body cache states distinct', async function() {
    const { rs } = fixture();
    await rs.local.setNodes({
      '/notes/empty': { path: '/notes/empty', common: { body: '', contentType: type } },
      '/notes/deleted': { path: '/notes/deleted', common: { body: 'old', contentType: type }, local: { body: false } },
      '/notes/unknown': { path: '/notes/unknown', common: {} }
    });
    expect(await rs.local.get('/notes/empty')).to.include({ statusCode: 200, body: '' });
    expect((await rs.local.get('/notes/deleted')).statusCode).to.equal(404);
    const unknown = (await rs.local.getNodes(['/notes/unknown']))['/notes/unknown'];
    expect(unknown.common).not.to.have.property('body'); expect(rs.sync.needsFetch(unknown)).to.equal(true);
    const changes = []; rs.local.emitChange = change => changes.push(change);
    expect(rs.sync.autoMerge({ path, common: { body: '', contentType: type } })).to.equal(undefined);
    expect(changes[0]).to.include({ oldValue: '', newValue: undefined, origin: 'remote' });
  });
});
