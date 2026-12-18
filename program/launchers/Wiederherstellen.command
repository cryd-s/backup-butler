#!/bin/sh
cd "$(dirname "$0")/programm" || exit 1
xattr -d com.apple.quarantine node restic rclone 2>/dev/null
UV_THREADPOOL_SIZE=16 exec ./node ./program.mjs
