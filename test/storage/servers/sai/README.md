# SAI server for the storage tests

`setup.sh` runs [hackers4peace/sai-js](https://github.com/hackers4peace/sai-js) (MIT) at `effad82`, with
the services it needs: Postgres, Fuseki, Temporal and Garage. It takes about 4 GB of memory.

```sh
test/storage/servers/sai/setup.sh            # needs Docker on Linux
# add the lines it prints to /etc/hosts
npm run test:storage:build
npx playwright test --config playwright.storage.config.cjs --project sai
docker compose --project-directory test/storage/servers/sai down --volumes   # when you are done
```

Behind a proxy, `NO_PROXY` has to include `auth,id,data,registry,ui.auth,rsapp`. The keys in `.env` are
made on your computer. The certificate is the self-signed one of sai-js.

## Our patch

`create-registrations.patch`: an app that asks for a kind of data that the user does not have yet got an
approval but no access, because nothing in sai-js creates the data registration for it. The worker then
stops with "no access grants were generated!". The patch creates it in the user's first storage.

## What we found in this version

- Two token requests for one storage at the same moment: only one of the two grants gives access
  (`IdJagTokenHandler.deriving` is shared by all requests). rs.js asks one at a time and tries again.
- An empty file gives status 500.
- An upload that is cut off leaves its address in the listing. It can't be read or deleted.
- A request for a deleted file gives 403 instead of 404.
- The approval page shows only the first kind of data that an app asks for. The approval covers all of them.
- An app that has access and later needs another kind of data gets a "Sign In" button and no way to approve it.
  Remove the app's access first.
