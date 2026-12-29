# Native data (experimental)

remoteStorage.js saves documents. Solid, LWS, SAI, NextGraph and Atomic also have a
data format of their own, which other apps on that storage use. A data module
can store records in that format through the connection of the backend:

```js
const native = await remoteStorage.lws.getNativeConnection();
// also: remoteStorage.sai, remoteStorage.nextgraph, remoteStorage.atomic

const events = remoteStorage.calendar.native(native); // Ponder Source calendar module
await events.create({ uid: 'planning', title: 'Planning', start: { value: '2027-01-12' } });
```

| Backend | `getNativeConnection()` resolves with |
| --- | --- |
| LWS | `{ backend: 'lws', fetch, root }`, where `fetch` signs in and refreshes the token |
| [SAI](./sai-experimental.md) | `{ backend: 'sai', webId, registrations, fetch }`, with one registration per kind of data that the user gave the app |
| NextGraph | `{ backend: 'nextgraph', ng, session }`, with `doc_create`, `sparql_query` and `sparql_update` |
| Atomic | `{ backend: 'atomic', store, parent }`, where `store` has `getResource`, `newResource` and `query`, as an app inside Atomic gets |

Solid already gives access through its session:

```js
const session = remoteStorage.solid.getSession();
const native = { backend: 'solid', fetch: session.fetch, webId: session.info.webId, root: remoteStorage.solid.getPodURL() };
```

## What to know

- The call rejects when the backend is not connected. After a disconnect an
  older connection stops working, so ask for a new one after each `connected` event.
- A native connection reaches everything that the user let the app use on that
  storage. It does not know the scopes of `remoteStorage.access`, so a module has
  to check those itself.
- Native records are not in the local cache, are not synchronized by
  remoteStorage.js and give no `change` events. On LWS, SAI and Atomic they need a
  connection to the server.
- Existing documents are not converted. Moving data between the two is up to the
  app, with the consent of the user.
