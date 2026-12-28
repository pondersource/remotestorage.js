import { globalContext } from './util';

export interface WriteLease { release(): void; }

/** Whether `acquireWriteLease` can give this cache and destination a lease. */
export function supportsWriteLease(cacheId: string | undefined, destination: string | undefined): boolean {
  return !!cacheId && !!destination && !!globalContext.navigator?.locks?.request;
}

/** A browser-owned lease ends automatically when its document dies.
 * Acquire outside the short cache transaction; offline edits never take it.
 */
export function acquireWriteLease(cacheId: string | undefined, destination: string | undefined, path: string): Promise<WriteLease | undefined> {
  if (!supportsWriteLease(cacheId, destination)) { return Promise.resolve(undefined); }
  const locks = globalContext.navigator.locks;
  const name = 'remotestorage:write:' + JSON.stringify([cacheId, destination, path]);
  return new Promise((resolve, reject) => {
    locks.request(name, { mode: 'exclusive' }, () => new Promise<void>(release => {
      resolve({ release });
    })).catch(reject);
  });
}
