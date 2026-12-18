#!/bin/sh
cd "$(dirname "$0")/programm" || exit 1
UV_THREADPOOL_SIZE=16 exec ./node ./program.mjs
