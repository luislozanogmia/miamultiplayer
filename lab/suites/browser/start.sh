#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
node build.cjs
exec bash ../../../backend/browser-display.sh "$@"
