# Interrupted writes

An upload can finish at the server after its page disappears, or lose its
response before rs.js records the acknowledgement. A persisted `push` is an
uncertain outcome, not proof that either version won.

New pending writes retain an operation ID, their actual destination and an
immutable base snapshot. In browsers with Web Locks, one document holds the
per-path write lease through request completion and durable cache acknowledgement.
A live sibling waits; page death releases the lease. Separate short cache locks
serialize local edits and acknowledgements across documents without making
offline edits wait for HTTP. IndexedDB promises include actual transaction
completion, and completed write overlays no longer conceal another tab's rows.

After obtaining ownership, recovery reads the remote representation first:

- The same bytes confirm that the write was applied. The media type has to match
  too, except that a storage may add the default UTF-8 charset to a text type,
  or keep no media types at all (Dropbox).
- An unchanged revision, or an unchanged base where there is no revision,
  permits a new conditional write. Newer local edits remain the candidate; a
  response for an older operation cannot clear them.
- Anything else means that someone else changed the document. That is an
  [ordinary conflict](#conflicts).

Google Drive permits duplicate names, and Atomic and NextGraph keep every
revision, so a create that arrives twice leaves two documents or versions there.
When a page disappears during a create, or the request times out, rs.js waits
until the request can no longer arrive (`requestTimeout`) before sending it
again. A request that ended with an error is retried straight away. The Atomic
backend treats two versions with the same contents as one.

## Conflicts

When two browsers edit the same document, the version on the storage wins. The
app whose edit loses gets a `change` event with origin `conflict`. It looks like
an update that follows its own edit: `oldValue` is the local version, `newValue`
the version on the storage, and `lastCommonValue` the last version before both.
Reading the document then gives the version on the storage. The other app gets
no conflict event. This is the same after an offline edit, a reload or an
interrupted write.

An app that shows `newValue` for every change event is up to date without any
extra code. To keep the local version, or a merged one, store it again. **An app
that does not do that loses the local edit.**

NextGraph also accepts writes while the device is offline, so it can receive two
versions that were both saved. The same can happen on Atomic when two devices
save at the same moment. All devices then choose the version that was made last,
going by the clocks of the devices, and prefer an edit over a deletion. The app
that uploaded the other version gets the event. That version stays in the
history of the storage.

## Writes that rs.js cannot settle

A few writes stay in the cache, because rs.js cannot check what happened to them:

- the write belongs to another storage or account than the connected one;
- it was made without Web Locks or by an old version of rs.js, so another tab may
  still be sending it;
- the storage gives no revision for the document, so a retry could not be
  conditional.

They stay readable and report `error.code === 'interrupted-write'`. List them for
review or export with

```js
const unfinished = await remoteStorage.sync.listInterruptedWrites();
```

This also returns active uploads. `node.push` is the version that was sent and
`node.local` can hold a newer edit. Binary bodies are ArrayBuffers or views and
must be exported as bytes, not passed through plain `JSON.stringify`.

`retryInterruptedWrite(node.path, node.push.operation.id)` reads the storage
again and settles the write as described above. When
`node.push.operation.state` is `conflict`, `operation.observed` is the version on
the storage, and the app can choose one:

```js
await remoteStorage.sync.resolveInterruptedWrite(node.path, node.push.operation.id, 'local');
// Or choose 'remote' to discard the local version.
```

rs.js checks both versions again before it changes anything. A newer local edit
or another change on the storage needs another review.

For an old cache, export the complete local dataset and every pending candidate,
close older clients, then use the application's supported disconnect/reset and
import flow. This avoids mistaking an older live tab for a dead writer.

## Validation

Browser regressions use actual IndexedDB/localStorage, document reloads and live
sibling documents over the LWS HTTP fixture and the patched independent Java
provider. They cover readback before mutation, conditional retries, late
acknowledgements, conflicts found after a reload, binary bases and tombstones.
The storage tests in `test/storage` run lost answers, offline edits, refused
uploads and conflicts between two browsers on every backend.
