#!/data/data/com.termux/files/usr/bin/sh
# Start the Mizan browser node after the device boots.
#
# Setup once, on the phone:
#   1. Install the Termux:Boot app (same signature as Termux).
#   2. Copy this file to ~/.termux/boot/ and make it executable:
#        mkdir -p ~/.termux/boot && cp termux-boot.sh ~/.termux/boot/ && chmod +x ~/.termux/boot/termux-boot.sh
#   3. Set NODE_DIR to the checkout (or edit the default below).
#
# Control it later with: sh tools/browser-node/node.sh start|stop|status
# The node polls every 45 s; two minutes after it stops the workspace shows it offline.
NODE_DIR="${NODE_DIR:-$HOME/mizan/mizan-voice-gateway-agents-sdk-v2}"

cd "$NODE_DIR" || exit 1
sh tools/browser-node/node.sh start
