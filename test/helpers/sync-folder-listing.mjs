import FakeAccess from './fake-access.mjs';
import InMemoryStorage from '../../build/inmemorystorage.js';
import { RemoteStorage } from '../../build/remotestorage.js';
import { Sync } from '../../build/sync.js';

/**
 * Give a backend's folder response to the real Sync, as after a GET in a new
 * browser. Returns the names Sync now knows, or false when it discarded the
 * listing as corrupt (and would keep asking for it).
 */
export async function syncFolderListing(path, response) {
  // Backend tests may define a partial window, which would make rs.js expect a whole browser.
  const { window } = globalThis;
  delete globalThis.window;
  const rs = new RemoteStorage();
  Object.defineProperty(rs, 'access', { value: new FakeAccess(), writable: true, configurable: true });
  await new Promise(resolve => rs.on('features-loaded', resolve));
  rs._handlers['connected'] = [];
  rs.local = new InMemoryStorage();
  rs.syncStopped = true;
  const sync = rs.sync = new Sync(rs);
  sync.doTasks = () => true;
  try {
    const status = sync.interpretStatus(response.statusCode);
    if (!await sync.handleGetResponse(path, status, response.body, response.contentType, response.revision)) { return false; }
    const { common, remote } = (await rs.local.getNodes([path]))[path];
    const known = remote?.itemsMap ? remote : common;
    if (!known.revision) { throw new Error('Sync stored no folder revision.'); }
    return Object.keys(known.itemsMap).sort();
  } finally {
    Sync._rs_cleanup(rs);
    if (window) { globalThis.window = window; }
  }
}
