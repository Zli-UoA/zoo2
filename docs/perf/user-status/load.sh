#!/bin/bash
# usage: load.sh 300k | load.sh 1m   (1m grows an existing 300k database)
set -euo pipefail
. "$(dirname "$0")/env.sh"
case $1 in
  300k) lo=0 hi=300000 ;;
  1m) lo=300000 hi=1000000 ;;
  *) echo "usage: load.sh 300k|1m"; exit 2 ;;
esac
q -v lo=$lo -v hi=$hi < "$HERE/load.sql" | tee "$OUT/load-$1.txt"
q < "$HERE/normalize.sql" | tee -a "$OUT/load-$1.txt"
