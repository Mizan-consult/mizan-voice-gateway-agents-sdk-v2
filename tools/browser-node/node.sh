#!/data/data/com.termux/files/usr/bin/sh
# Control for the Mizan browser node: start (detached) | stop | status
#
#   sh tools/browser-node/node.sh start    # run in the background, keeps a wake lock
#   sh tools/browser-node/node.sh stop     # the workspace shows it offline within 2 minutes
#   sh tools/browser-node/node.sh status
#
# The node polls every 45 s; its heartbeat is what makes it "available" on the
# server, so stopping it is how you turn the browsing capability off.
set -eu
BASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PID_FILE="$HOME/.mizan-browser-node.pid"
LOG_FILE="$HOME/browser-node.log"

running() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

case "${1:-}" in
  start)
    if running; then echo "browser node already running (pid $(cat "$PID_FILE"))"; exit 0; fi
    command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
    nohup node "$BASE/termux-node.mjs" >> "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    sleep 1
    if running; then echo "browser node started (pid $(cat "$PID_FILE")), log: $LOG_FILE"; else echo "browser node failed to start; see $LOG_FILE"; exit 1; fi
    ;;
  stop)
    if ! running; then echo "browser node is not running"; rm -f "$PID_FILE"; exit 0; fi
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    sleep 1
    running && kill -9 "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
    echo "browser node stopped; the workspace shows it offline within two minutes"
    ;;
  status)
    if running; then echo "browser node running (pid $(cat "$PID_FILE"))"; else echo "browser node stopped"; fi
    tail -n 3 "$LOG_FILE" 2>/dev/null || true
    ;;
  *)
    echo "usage: $0 start|stop|status" >&2
    exit 2
    ;;
esac
