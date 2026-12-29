# Experimental SAI backend

[Solid Application Interoperability](https://solid.github.io/data-interoperability-panel/specification/)
(SAI) lets people give an app access per *kind of data* instead of per folder.
Their authorization agent asks them, keeps track of who may use what, and
decides where the data lives. This backend works with
[hackers4peace/sai-js](https://github.com/hackers4peace/sai-js), whose storage
is [LWS](./lws-experimental.md).

Each rs.js module gets one *data registration*, a container for one kind of data.
Files keep their ordinary format and names, so an app needs no changes in how it
stores and reads.

## Use it in an app

1. Write down what your app needs, in a file such as `sai.json`:

   ```json
   {
     "base": "https://app.example/sai/",
     "name": "My notes",
     "reason": "My notes keeps your notes in your own storage.",
     "redirectUris": ["https://app.example/"],
     "modules": {
       "notes": { "access": "rw", "label": "Notes" }
     }
   }
   ```

2. From a checkout of this repository, run
   `node scripts/sai-documents.mjs sai.json public/sai`, and publish the result
   at `base`. The agent of the user reads these files, so they must be public,
   on HTTPS and served as `application/ld+json`.

3. Configure the backend on startup, before anything else handles the address
   of the page:

   ```js
   remoteStorage.access.claim('notes', 'rw');
   remoteStorage.sai.configureApp({
     clientId: 'https://app.example/sai/id.jsonld',
     redirectUri: 'https://app.example/',
     shapeTrees: { notes: 'https://app.example/sai/trees/notes.jsonld' }
   });
   await remoteStorage.sai.handleIncomingRedirect();
   ```

   This finishes a sign-in, or continues the one that this browser still has.
   It resolves with `false` when nobody is signed in.

4. To connect, ask for the user's WebID:

   ```js
   remoteStorage.sai.setWebID('https://alice.example/');
   await remoteStorage.sai.connect(); // Leaves the page
   ```

The widget has no SAI choice yet, so the app has to ask for the WebID.

**Apps that share data must use the same shape tree.** A module's files are found
by the address of its shape tree. For a module that several apps use, choose one
address and give it as `"shapeTree"` in `sai.json` and in `shapeTrees`. Never
change an address that is in use.

## Records that other SAI apps understand

A shape tree from the generator says "files of this module", which only rs.js
apps can read. For records in RDF, name a shape tree for that kind of record and
use the native connection:

```js
const { registrations, fetch } = await remoteStorage.sai.getNativeConnection();
const { registration } = registrations.find(item => item.shapeTree === bookmarkTree);
await fetch(registration, { method: 'POST', body: turtle,
  headers: { 'Content-Type': 'text/turtle', Slug: crypto.randomUUID() } });
```

`registrations` lists everything that the user gave this app, including what
other people shared (`owner` tells whose it is) and selections (`scope`). In
sai-js the subject of a record is the document itself (`<>`). With a fragment
such as `#it`, the user's data overview in sai-js cannot show it. Do not store
records and ordinary rs.js files in the same registration.

## How it works

- The user signs in at their own provider (Solid-OIDC with PKCE). The session is
  bound to a key that scripts cannot read out, and is kept in IndexedDB. Storages
  only get short-lived grants, which stay in memory.
- `connect()` reads the grants for this app. For each claimed module it needs a
  registration of the user's own data with the right access. When there are more,
  every device takes the first by address.
- When the user has not given access, the page goes to the authorization agent,
  at most once per attempt.
- File names are in an index file in the registration, as in the LWS backend.

## Limits

- Tested with sai-js at `effad82`, on a local server and with its test users.
  That version needs [our patch](https://github.com/pondersource/remotestorage.js/tree/distribution/test/storage/servers/sai):
  without it, an app gets no access to a kind of data that the user does not have yet.
- An app that claims `*` cannot use SAI. Every module needs a shape tree.
- `share()` does not work yet, and rs.js does not use what others shared with the user.
- A folder listing makes one request per file, so large folders are slow. A
  request took about half a second on our test server.
- sai-js cannot store empty files. It keeps the data of an RDF file, such as Turtle
  or JSON-LD, but not its exact text or type. Ordinary JSON is not changed.
- Someone who gave an app access and later needs to add a module must first
  remove the access in their agent, because sai-js then does not ask again.
