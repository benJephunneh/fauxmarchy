#!/bin/bash
# Dev (source present): run the server directly. nodemon is a convenience for
# live reload and is not installed in the agent image.
if [ -f /opt/open-computer/interface-service/index.js ]; then
    if command -v nodemon >/dev/null 2>&1; then
        exec nodemon --watch /opt/open-computer --ext js,json,ts --signal SIGTERM --legacy-watch --polling-interval 2000 /opt/open-computer/interface-service/index.js
    fi
    exec env NODE_PATH=/opt/open-computer/node_modules node /opt/open-computer/interface-service/index.js
else
    exec node /opt/open-computer/interface-service.cjs
fi
