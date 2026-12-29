#!/bin/sh
# Prints a link with which one person can create a wallet on this broker.
set -eu
cd "$(dirname "$0")/run"
base=$(mktemp -d)
trap 'rm -rf "$base"' EXIT
../bin/ngcli -b "$base" -s "127.0.0.1,14400,$(cat broker-id)" -u "$(cat admin-key)" admin add-invitation --unique --notos 2>/dev/null |
  sed -n 's/.*\(http:\/\/localhost:14400\/#\/i\/[^ ]*\).*/\1/p'
