#!/bin/sh
# Copies the build context to the Pi 3 and builds the image there (armv7).
# Usage: deploy/deploy.sh [pi@192.168.60.106]
set -e
TARGET=${1:-pi@192.168.60.106}
cd "$(dirname "$0")/.."
rsync -a --delete --exclude node_modules --exclude test ./ "$TARGET:/opt/matter-model/"
ssh "$TARGET" 'mkdir -p /opt/matter-model/node_modules/@emfts/core'
rsync -a --delete ../EMFTs/emfts/package.json ../EMFTs/emfts/dist "$TARGET:/opt/matter-model/node_modules/@emfts/core/"
ssh "$TARGET" 'cd /opt/matter-model && docker build -f deploy/Dockerfile -t matter-runtime .'
