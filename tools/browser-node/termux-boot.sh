#!/data/data/com.termux/files/usr/bin/sh
# Start the Mizan browser node after the device boots.
#
# Setup once, on the phone:
#   1. Install the Termux:Boot app (same signature as Termux).
#   2. Copy this file to ~/.termux/boot/ and make it executable:
#        mkdir -p ~/.termux/boot && cp termux-boot.sh ~/.termux/boot/ && chmod +x ~/.termux/boot/termux-boot.sh
#   3. Set NODE_DIR to the checkout (or edit the default below).
#
# Stop the node: pkill -f termux-node
# The node polls every 45 s; two minutes after it stops the workspace shows it offline.
NODE_DIR="${NODE_DIR:-$HOME/mizan/mizan-voice-gateway-agents-sdk-v2}"

termux-wake-lock
cd "$NODE_DIR" || exit 1
nohup node tools/browser-node/termux-node.mjs >> "$HOME/browser-node.log" 2>&1 &
