# Stage 1: Builder. Bun installs dependencies (bun.lock) and the build runs through bun scripts;
# the runtime stays on Node.js.
FROM node:26.13.1 AS builder

WORKDIR /app

# Bun is only a package manager here; the version matches packageManager in package.json and CI.
# Copied from the official image so no npm install script runs to fetch the binary.
COPY --from=oven/bun:1.4.5 /usr/local/bin/bun /usr/local/bin/bun

# Install dependencies first so this layer is cached until the manifests change.
# Dependency lifecycle scripts are skipped (--ignore-scripts); the patches and the three native
# library downloads (askar, indy-vdr, anoncreds) are then run explicitly.
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun run patch-package
RUN node node_modules/@openwallet-foundation/askar-nodejs/scripts/install.js \
 && node node_modules/@hyperledger/indy-vdr-nodejs/scripts/install.js \
 && node node_modules/@hyperledger/anoncreds-nodejs/scripts/install.js

# Build the application
COPY . .
RUN bun run build

# Stage 2: Production dependencies. A separate stage (not a second install in the builder) so the
# install starts from a clean Bun cache: patch-package edits files in place, and a cache shared
# with the first install would hand the already-patched files back and make the patches fail.
FROM node:26.13.1 AS prod-deps

WORKDIR /app

COPY --from=oven/bun:1.4.5 /usr/local/bin/bun /usr/local/bin/bun

COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production --ignore-scripts
RUN bun run patch-package
RUN node node_modules/@openwallet-foundation/askar-nodejs/scripts/install.js \
 && node node_modules/@hyperledger/indy-vdr-nodejs/scripts/install.js \
 && node node_modules/@hyperledger/anoncreds-nodejs/scripts/install.js

# Stage 3: Production stage
FROM node:26.13.1-slim

# Update system packages and install security updates
RUN apt-get update && apt-get upgrade -y && \
    apt-get install -y --no-install-recommends \
    ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

WORKDIR /app

# Create non-root user for security
# /app itself must belong to appuser: the server writes config.json to its working directory at startup
RUN groupadd -r appuser && useradd -r -g appuser appuser && chown appuser:appuser /app

# Copy built files and node_modules from the builder stage
COPY --from=builder --chown=appuser:appuser /app/build ./build
COPY --from=builder --chown=appuser:appuser /app/bin ./bin
COPY --from=builder --chown=appuser:appuser /app/package.json ./
COPY --from=prod-deps --chown=appuser:appuser /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appuser /app/patches ./patches

USER appuser

# Set entry point
ENTRYPOINT ["node", "./bin/afj-rest.js", "start"]
