import config from './config';
import { isFolder, isSecureEndpoint, shouldBeTreatedAsBinary } from './util';

/** A document as read from a shared address. */
export interface SharedFile {
  /** Text, or an `ArrayBuffer` for binary content */
  data: string | ArrayBuffer;
  contentType: string;
  /** The server's ETag, when it exposes one to other origins */
  revision?: string;
}

export interface SharedDocumentOptions {
  /** Refuse documents larger than this many bytes. Defaults to 10 MB. */
  maxSize?: number;
}

export interface SharedChangeOptions {
  /** Milliseconds between checks, at least 2000. Defaults to 10000. */
  interval?: number;
  /** Called when a check fails. Checking continues, at growing intervals. */
  onError?: (error: unknown) => void;
  /**
   * Called after every check that succeeds, also when nothing changed, e.g. to
   * remove a message that `onError` showed.
   */
  onSuccess?: () => void;
}

const DEFAULT_MAX_SIZE = 10 * 1024 * 1024;
const MIN_INTERVAL = 2000;
const MAX_RETRY_INTERVAL = 5 * 60 * 1000;

/**
 * Check an address that came from someone else, before it is requested or
 * handed out.
 */
export function parseSharedAddress (address: string): URL {
  if (!isSecureEndpoint(address)) {
    throw new Error('A shared address must be an https URL (or http on localhost).');
  }
  const url = new URL(address);
  if (url.username || url.password) {
    throw new Error('A shared address must not contain credentials.');
  }
  if (url.hash) {
    throw new Error('A shared address must not contain a fragment.');
  }
  if (isFolder(url.pathname)) {
    throw new Error('A shared address must point to a document, not a folder.');
  }
  return url;
}

async function readBody (response: Response, maxSize: number): Promise<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { break; }
      size += value.byteLength;
      if (size > maxSize) {
        // Not awaited: the size error matters, not how the cancellation ends
        reader.cancel().catch(() => undefined);
        throw new Error(`The shared document is larger than ${maxSize} bytes.`);
      }
      chunks.push(value);
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

function decodeText (body: ArrayBuffer, contentType: string): string {
  const charset = contentType.match(/charset="?([^\s;"]+)/i)?.[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(body);
  } catch {
    // The server named a charset that doesn't exist
    return new TextDecoder().decode(body);
  }
}

function sameData (a: string | ArrayBuffer, b: string | ArrayBuffer): boolean {
  if (typeof a === 'string' || typeof b === 'string') { return a === b; }
  const left = new Uint8Array(a), right = new Uint8Array(b);
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
}

function sameFile (a: SharedFile | undefined, b: SharedFile | undefined): boolean {
  if (!a || !b) { return a === b; }
  return a.contentType === b.contentType && sameData(a.data, b.data);
}

/**
 * Read-only access to one document that someone shared from their own storage,
 * without logging in there. Get one with {@link RemoteStorage.openShared}.
 *
 * > [!WARNING]
 * > The content is written by someone else. Validate it before using it.
 */
export class SharedDocument {
  /** The address this document is read from */
  readonly address: string;
  private readonly maxSize: number;
  private last: SharedFile | undefined;

  constructor (address: string, options: SharedDocumentOptions = {}) {
    this.address = parseSharedAddress(address).href;
    this.maxSize = options.maxSize ?? DEFAULT_MAX_SIZE;
  }

  /**
   * Read the current version.
   *
   * @returns The document, or `undefined` when there is none at this address
   *          (e.g. because its owner's device has not uploaded it yet)
   */
  async get (): Promise<SharedFile | undefined> {
    this.last = await this.read();
    return this.last;
  }

  private async read (): Promise<SharedFile | undefined> {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort(new Error('Reading the shared document timed out.'));
    }, config.requestTimeout);
    try {
      const response = await fetch(this.address, {
        // Never send this user's cookies or tell the host which page is reading
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        // The browser revalidates with the ETag itself. Setting If-None-Match
        // here would require a CORS preflight, which not every host answers.
        cache: 'no-cache',
        signal: controller.signal
      });
      if (response.url && !isSecureEndpoint(response.url)) {
        throw new Error('The shared address redirects to an insecure URL.');
      }
      if (response.status === 404 || response.status === 410) { return undefined; }
      if (!response.ok) {
        throw new Error(`Could not read the shared document (HTTP ${response.status}).`);
      }
      const contentType = response.headers.get('Content-Type') || 'application/octet-stream';
      const body = await readBody(response, this.maxSize);
      const text = decodeText(body, contentType);
      return {
        data: shouldBeTreatedAsBinary(text, contentType) ? body : text,
        contentType,
        revision: response.headers.get('ETag')?.replace(/^"|"$/g, '') || undefined
      };
    } finally {
      clearTimeout(timeout);
      // Also ends a response whose body was not read
      controller.abort();
    }
  }

  /**
   * Check for new versions regularly. The callback gets every version that
   * differs from the last one read with {@link get}, or the first one found if
   * there was none, and `undefined` when the document is removed.
   *
   * No checks are made while the page is hidden.
   *
   * @returns A function that stops checking
   */
  onChange (callback: (file: SharedFile | undefined) => void, options: SharedChangeOptions = {}): () => void {
    const interval = options.interval ?? 10000;
    if (!(interval >= MIN_INTERVAL)) {
      throw new Error(`The interval must be at least ${MIN_INTERVAL} milliseconds.`);
    }
    const page = typeof document === 'undefined' ? undefined : document;
    let seen = this.last;
    let failures = 0;
    let stopped = false;
    let checking = false;
    let timer: ReturnType<typeof setTimeout>;

    const guarded = (work: () => void): void => {
      try { work(); } catch (error) { console.error('Shared document handler failed:', error); }
    };

    const check = async (): Promise<void> => {
      if (stopped || checking || page?.hidden) { return; }
      clearTimeout(timer);
      checking = true;
      try {
        const file = await this.read();
        failures = 0;
        if (!stopped) { guarded(() => options.onSuccess?.()); }
        if (!stopped && !sameFile(seen, file)) {
          seen = file;
          guarded(() => callback(file));
        }
      } catch (error) {
        failures++;
        if (!stopped) { guarded(() => options.onError?.(error)); }
      } finally {
        checking = false;
      }
      if (!stopped) {
        timer = setTimeout(check, failures
          ? Math.max(interval, Math.min(interval * Math.pow(2, failures), MAX_RETRY_INTERVAL))
          : interval);
      }
    };

    page?.addEventListener('visibilitychange', check);
    timer = setTimeout(check, 0);

    return () => {
      stopped = true;
      clearTimeout(timer);
      page?.removeEventListener('visibilitychange', check);
    };
  }
}

export default SharedDocument;
