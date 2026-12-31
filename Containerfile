# The Matter runtime as an image (ghcr.io/vwfox/matter-controller), built by build-image.sh for amd64
# and arm64; deploy/Dockerfile is the older way (built on the Pi 3, armv7). Build stage per
# target platform: the BLE module (@stoprocent/noble, HCI sockets) is native and may need a
# compiler where no prebuilt binary fits. @emfts/core comes from npm: 0.3.0-next.6 is what
# ../EMFTs/emfts holds. Runs as root: BLE over HCI needs NET_ADMIN and NET_RAW, which the
# package asks the host for.
FROM docker.io/library/node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund --no-package-lock \
      @emfts/core@0.3.0-next.6 @matter/main@0.18.0 @matter/nodejs@0.18.0 @matter/nodejs-ble@0.18.0 \
 && test -d node_modules/@stoprocent/noble

FROM docker.io/library/node:22-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY model ./model
COPY src ./src
ENV NODE_ENV=production HTTP_PORT=8094 MATTER_STORAGE=/data/.matter
EXPOSE 8094
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/runtime/main.ts"]
