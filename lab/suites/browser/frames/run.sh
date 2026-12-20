#!/bin/bash
set -euo pipefail
umask 077
: "${MIA_SOURCE_DISPLAY:?Set the isolated Mia X display}"
: "${MIA_SOURCE_AUTH:?Set its Xauthority file path}"
: "${MIA_VIEWER_URL:?Set the private viewer URL}"
xvfb-run -a -s '-screen 0 1700x1250x24 -nolisten tcp' node frames/run.cjs
node frames/report.cjs
node frames/compare.cjs
