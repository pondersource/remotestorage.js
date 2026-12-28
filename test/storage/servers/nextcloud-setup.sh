#!/bin/bash
# Installs a Nextcloud with the remoteStorage app for the storage tests.
#
#   test/storage/servers/nextcloud-setup.sh /some/directory
#   NEXTCLOUD_DIR=/some/directory npm run test:storage -- --project nextcloud
#
# Needs PHP 8.2 or later with curl, gd, intl, mbstring, sqlite3, xml and zip,
# and about 1.5 GB of disk. Nothing is installed outside the directory.
set -euo pipefail

nextcloud_version=34.0.7
nextcloud_sha256=777636551dd3318c0be5b30635770aa4cac92d122b73ecfbf0b703cf7ec66c2f
app_version=0.3.2
app_sha256=ad9ca7a2fcb6474122b11d4c71649b4f85b3d05ed12a823ed8496b94d8940778

target=${1:-${NEXTCLOUD_DIR:-}}
if [ -z "$target" ]; then echo "Usage: $0 <new directory>" >&2; exit 1; fi
if [ -e "$target/ready" ]; then echo "$target is already set up."; exit 0; fi

for extension in curl dom fileinfo gd intl mbstring openssl pdo_sqlite posix simplexml xmlreader xmlwriter zip; do
  php -r "exit(extension_loaded('$extension') ? 0 : 1);" || { echo "The PHP extension $extension is missing." >&2; exit 1; }
done

mkdir -p "$target"
target=$(cd "$target" && pwd)
rm -rf "$target/server" "$target/template"

download() { # url, checksum, file
  if ! echo "$2  $3" | sha256sum --check --status 2>/dev/null; then
    curl --fail --location --silent --show-error --output "$3" "$1"
    echo "$2  $3" | sha256sum --check --quiet
  fi
}
download "https://github.com/nextcloud-releases/server/releases/download/v$nextcloud_version/nextcloud-$nextcloud_version.tar.bz2" \
  "$nextcloud_sha256" "$target/nextcloud.tar.bz2"
download "https://github.com/jonocodes/nextcloud-remotestorage/releases/download/v$app_version/remotestorage.tar.gz" \
  "$app_sha256" "$target/remotestorage.tar.gz"

mkdir "$target/server"
tar -xjf "$target/nextcloud.tar.bz2" -C "$target/server" --strip-components 1
tar -xzf "$target/remotestorage.tar.gz" -C "$target/server/apps"

# The tests share the server code. Every worker gets its own copy of this
# template, which holds the configuration, the SQLite database and the files.
mkdir -p "$target/template/config" "$target/template/data"
cat > "$target/template/config/tests.config.php" <<'PHP'
<?php
// Read after config.php. The data directory differs per copy.
$CONFIG = [
  'datadirectory' => dirname(__DIR__) . '/data',
  'skeletondirectory' => '',
  'templatedirectory' => '',
  'has_internet_connection' => false,
  // All tests log in from one address, which looks like an attack.
  'auth.bruteforce.protection.enabled' => false,
  'ratelimit.protection.enabled' => false,
];
PHP
export NEXTCLOUD_CONFIG_DIR="$target/template/config"
occ() { php -d memory_limit=512M "$target/server/occ" --no-interaction "$@"; }
occ maintenance:install --database sqlite --data-dir "$target/template/data" \
  --admin-user admin --admin-pass "$(head -c 24 /dev/urandom | base64)"
occ app:enable remotestorage
occ background:cron
rm "$target/nextcloud.tar.bz2" "$target/remotestorage.tar.gz"
touch "$target/ready"
echo "Done. Run the tests with NEXTCLOUD_DIR=$target"
