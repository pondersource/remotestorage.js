# Storage tests

A small app (`app.html`, `driver.js`) drives the real rs.js in Chromium, and the
same unusual scenarios run against every storage backend: odd file names, binary
data, dropped connections, lost answers, conflicts between two browsers, reloads
in the middle of an upload.

```sh
npm run test:storage:servers   # once: installs the npm-based test servers
npm run test:storage           # builds rs.js and runs everything
npx playwright test --config playwright.storage.config.cjs --project solid -g "offline"
```

The bundle goes to `test/storage/.build`, never to `release/`. Set `RS_BUNDLE`
to test another build. A backend whose server is not available is skipped, and
the report says what to install.

## What each backend runs against

| Project | Server | Install |
| --- | --- | --- |
| `remotestorage` | Real: Armadietto 0.6.7 | `npm run test:storage:servers` |
| `solid` | Real: Community Solid Server 7.3.1, with its own login | `npm run test:storage:servers` |
| `lws` | Real: ebremer/lws-server with our two patches, without a login | JDK 25 and the build in `test/fixtures/lws-server/README.md`. Set `LWS_SERVER_DIR` to the checkout, and `LWS_JAVA_HOME` if `java` is older. |
| `sai` | Real: hackers4peace/sai-js with our patch, and its own login | `test/storage/servers/sai/setup.sh` (needs Docker), see the README there |
| `nextcloud` | Real: Nextcloud 34 with the remoteStorage app 0.3.2, on SQLite | `test/storage/servers/nextcloud-setup.sh <directory>` (needs PHP 8.2 or later), then set `NEXTCLOUD_DIR` to that directory |
| `atomic` | Real: AtomicServer 0.42.6. The test approves the app's key itself, not through the Atomic app. | `test/storage/servers/atomic-setup.sh` |
| `nextgraph` | Fake wallet and broker, behind the real NextGraph SDK | nothing |
| `dropbox` | Fake of the API v2 | nothing |
| `googledrive` | Fake of the Drive API calls that rs.js uses | nothing |
| `onedrive` | Fake of Microsoft Graph and the sign-in page, behind the real MSAL popup | nothing |

A fake answers the way the provider documents it. It cannot show where the real
service differs, so a pass there says less than a pass on a real server.

## Adding a backend

Add `backends/<name>.cjs`. The file name is the Playwright project name.

| Member | |
| --- | --- |
| `server` | What answers the requests, and whether it is real server software or a fake. |
| `unavailable()` | A reason to skip, or `undefined`. |
| `start({ workerIndex })`, `stop(handle)` | One server per Playwright worker. Derive ports from `workerIndex`. `handle.assets` can map URL prefixes to directories the app server should serve. |
| `createAccount(handle, { app })` | A new, empty account. Called for every test. |
| `prepare({ page, context, handle, account })` | Optional. Runs before each page load, for example to add `window.storageTestOptions` (`config`, `apiKeys`). |
| `connect({ page, handle, account })` | Log in. The app is loaded and ready. Return once `rs.remote.connected` is true. Also called after a disconnect. |
| `isStorage(url, handle)` | Which requests carry data. Faults and offline mode act on these. |
| `isWrite(request)` | Optional, when the HTTP method does not tell. |
| `rewrite(url, handle)` | Optional. Sends requests for a provider's real address to a local fake. |
| `keepsLogin: false` | The login does not survive a reload, so the test connects again. |
| `appPath`, `appPort` | Optional. Query string of the app, or a fixed port for a registered redirect address. |
| `goOffline(device)`, `goOnline(device)` | Optional, when the backend does not use HTTP requests from the page. |
| `known` | Scenarios that rs.js fails today, with the reason. They still run, and Playwright reports it when one starts to pass. |
| `sometimes` | Scenarios that fail only in some runs because of a timing bug, with the reason. Both outcomes are accepted. |
| `skip` | Scenarios that make no sense for this backend, with the reason. |

