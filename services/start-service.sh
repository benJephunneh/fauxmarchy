#!/bin/bash
# The baked image ships a bundle (/opt/open-computer/interface-service.cjs).
# A source tree can also sit next to it from an old image or a dev sync — it is
# only used when explicitly asked for, because a stale tree otherwise wins over
# the bundle and the guest silently runs old code.
if [ "${OC_DEV_SOURCE:-0}" = "1" ] && [ -f /opt/open-computer/interface-service/index.js ]; then
    if command -v nodemon >/dev/null 2>&1; then
        exec nodemon --watch /opt/open-computer --ext js,json,ts --signal SIGTERM --legacy-watch --polling-interval 2000 /opt/open-computer/interface-service/index.js
    fi
    exec env NODE_PATH=/opt/open-computer/node_modules node /opt/open-computer/interface-service/index.js
fi
exec node /opt/open-computer/interface-service.cjs
