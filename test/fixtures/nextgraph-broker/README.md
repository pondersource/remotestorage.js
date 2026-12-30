# NextGraph's own broker, for tests

`test/storage/servers/nextgraph-setup.sh` builds NextGraph's broker (`ngd`), its wallet
pages (`ngnet`, what nextgraph.net runs) and its command-line tool (`ngcli`) from
[nextgraph-rs](https://github.com/nextgraph-org/nextgraph-rs) at commit
`8ac26762ab`, on the branch `before-shell`. That is the source of the SDK versions that
remotestorage.js uses. NextGraph's software is under Apache 2.0 or MIT.

- `local-build.patch` takes packages from crates.io that NextGraph takes from its own git
  server, and adds a small page (`engine/broker/wallet`) around NextGraph's existing
  screens for creating, opening and downloading a wallet. In this source the page that the
  broker shows at `/` has none.
- `live-updates.patch` fixes a bug in NextGraph's engine. When the wallet page asked for a
  connection that it already had, the engine stopped passing on changes from other
  devices, until a reload.
- `start.sh` runs both servers with an empty broker, and `invite.sh` prints a link with
  which one person can create a wallet.

Findings that matter to anyone who runs a broker, seen with these tests:

- Until the broker has a user, it refuses every invitation except the setup link in its own
  log. `--admin` does not add that user, so `start.sh` does it with `ngcli`.
- An invitation made with `--multi` still works only once.
- When the broker refuses a new wallet, no page shows an error: NextGraph's own login page
  says "Wallet opened for" the app, and the page that we added says "Your wallet is open".
  The data then exists only in that browser tab. Other devices get `RepoNotFound`.
- The addresses `localhost:14400` and `127.0.0.1:3033` are compiled into the pages
  (`NG_DEV3`). For a public server, build them with `NG_REDIR_SERVER` and `NG_ENV_ALT`
  instead. That has not been tested here.
