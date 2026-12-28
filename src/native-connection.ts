/**
 * What a data module needs to store records in a backend's own data format,
 * next to the remoteStorage documents. The connection stops working when the
 * user disconnects, so ask for a new one after each `connected` event.
 *
 * It reaches everything that the user let this app use on that backend. The
 * module that receives it is responsible for checking `remoteStorage.access`.
 */
export type NativeConnection = NativeLWS | NativeNextGraph | NativeAtomic;

/** An LWS container, with a fetch that signs in and refreshes its token. */
export interface NativeLWS {
  backend: 'lws';
  /** Only requests to the origin of the connected storage are allowed. */
  fetch(url: string | URL, init?: RequestInit): Promise<Response>;
  root: string;
}

/** Graph documents in the user's NextGraph private store. */
export interface NativeNextGraph {
  backend: 'nextgraph';
  ng: {
    doc_create(...parameters: unknown[]): Promise<string>;
    sparql_query(...parameters: unknown[]): Promise<unknown>;
    sparql_update(...parameters: unknown[]): Promise<unknown>;
  };
  session: { session_id: unknown; private_store_id: string };
}

export interface NativeAtomicResource {
  subject: string;
  error?: Error;
  get(property: string): unknown;
  set(property: string, value: unknown): Promise<unknown>;
  remove(property: string): void;
  /** Resolves with `persisted` when the server confirmed the change. */
  save(): Promise<string>;
  destroy(): Promise<unknown>;
}

/** Resources in the selected Atomic drive, as an app inside Atomic gets them. */
export interface NativeAtomic {
  backend: 'atomic';
  store: {
    getResource(subject: string): Promise<NativeAtomicResource>;
    newResource(options: { parent: string; isA?: string[]; propVals?: Record<string, unknown> }): Promise<NativeAtomicResource>;
    /** The addresses of all resources in the drive with this value, or with it in their list. */
    query(filter: { property: string; value: string }): Promise<string[]>;
  };
  /** The selected drive, for resources without another parent. */
  parent: string;
}
