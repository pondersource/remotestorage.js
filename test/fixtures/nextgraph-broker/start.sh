#!/bin/sh
# Runs NextGraph's broker on localhost:14400 and its wallet pages on 127.0.0.1:3033,
# with an empty broker each time. Stop both with Ctrl+C.
set -eu
cd "$(dirname "$0")"
rm -rf run && mkdir run && cd run
keys=$(../bin/ngcli gen-key 2>/dev/null)
public=$(echo "$keys" | sed -n 's/.*Public key is: *//p')
echo "$keys" | sed -n 's/.*Private key is: *//p' > admin-key
trap 'kill $broker $wallet 2>/dev/null || true' EXIT
trap exit INT TERM
../bin/ngd -v --save-key -l 14400 --base data --admin "$public" > ngd.log 2>&1 & broker=$!
../bin/ngnet > ngnet.log 2>&1 & wallet=$!
tries=0
until id=$(sed -n 's/.*PeerId of node: //p' ngd.log | tr -d '\r') && [ -n "$id" ]; do
  tries=$((tries + 1)); [ $tries -lt 60 ] || { cat ngd.log; exit 1; }
  sleep 0.5
done
# Until the broker has a user, it only accepts the setup link in its own log.
# Its --admin option does not add the user yet.
../bin/ngcli -b cli -s "127.0.0.1,14400,$id" -u "$(cat admin-key)" admin add-user "$public" --admin 2>&1 | grep 'User added'
echo "$id" > broker-id
echo "The broker runs on http://localhost:14400. Its first invitation: $(../invite.sh)"
wait $broker
