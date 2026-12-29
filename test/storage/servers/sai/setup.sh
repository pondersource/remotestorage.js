#!/bin/bash
# Downloads, builds and starts the SAI server for the storage tests. See README.md.
set -euo pipefail
cd "$(dirname "$0")"
revision=effad82
mkdir -p .data/ui

if [ ! -d .data/sai-js ]; then
  git clone https://github.com/hackers4peace/sai-js.git .data/sai-js
  git -C .data/sai-js checkout --quiet "$revision"
  git -C .data/sai-js apply "$PWD/create-registrations.patch"
fi

# Keys that exist on this computer only.
if [ ! -f .env ]; then
  node -e '
    const { generateKeyPairSync, randomBytes } = require("node:crypto");
    const pair = () => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    const signing = pair(), push = pair();
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(push.x, "base64url"), Buffer.from(push.y, "base64url")]);
    console.log("PRIVATE_JWK=" + Buffer.from(JSON.stringify({ ...signing, alg: "ES256" })).toString("base64url"));
    console.log("VAPID_PUBLIC_KEY=" + point.toString("base64url"));
    console.log("VAPID_PRIVATE_KEY=" + push.d);
    console.log("GARAGE_ADMIN_TOKEN=" + randomBytes(32).toString("hex"));
    console.log("GARAGE_RPC_SECRET=" + randomBytes(32).toString("hex"));
  ' > .env
fi
. ./.env
cat > .data/ui/config.json <<JSON
{ "backendBaseUrl": "https://auth", "idOrigin": "id", "dataOrigin": "data", "otlpBaseUrl": "/otlp",
  "vapidPublicKey": "$VAPID_PUBLIC_KEY", "languages": ["en"] }
JSON
node ../../../../scripts/sai-documents.mjs app.json .data/app

[ -d .data/sai-js/ui/authorization/dist ] || docker compose --profile setup run --rm build
docker compose up --detach --wait postgresql temporal
docker compose up --detach
docker compose --profile setup run --rm seed node -e '
  const up = url => fetch(url).then(() => true, () => false);
  (async () => {
    for (let i = 0; i < 60; i++) {
      if ((await Promise.all(["http://fuseki:3030", "http://garage:3903"].map(up))).every(Boolean)) { return; }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error("Fuseki or Garage did not start.");
  })();'
docker compose --profile setup run --rm seed

echo
echo 'The server is starting. These lines must be in /etc/hosts:'
echo '172.30.55.10 auth
172.30.55.11 id
172.30.55.12 data
172.30.55.13 registry
172.30.55.14 ui.auth
172.30.55.15 rsapp'
