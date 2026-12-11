# Runtime image for the Matter runtime. Official Node image (Node 24 has no armv7 build, Pi 3).
# Build stage: matter.js 0.18 (same line as the matter-shell image); the BLE module (noble)
# needs a compiler on armv7. EMFTs is copied as built package (dist), its only dependency sax
# is installed here. Code, model and node_modules are baked in.
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/matter-model
RUN npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund @matter/main@0.18.0 @matter/nodejs@0.18.0 @matter/nodejs-ble@0.18.0 sax@^1.4.3 \
 && test -d node_modules/@stoprocent/noble

FROM node:22-bookworm-slim
WORKDIR /opt/matter-model
COPY --from=build /opt/matter-model/node_modules ./node_modules
COPY node_modules/@emfts ./node_modules/@emfts
COPY package.json ./
COPY model ./model
COPY src ./src
ENTRYPOINT ["node", "--experimental-strip-types", "--no-warnings", "src/runtime/main.ts"]
