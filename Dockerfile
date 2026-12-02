# Stage 1: Builder stage
FROM node:26.13.1 AS builder

WORKDIR /app

# Copy package.json and yarn.lock files
COPY package.json yarn.lock ./

# Copy the rest of the application code
COPY . .

# Install yarn (not bundled with node:26)
RUN npm install -g --ignore-scripts yarn@1.22.22

# Install dependencies
RUN rm -rf node_modules
# Install scripts are skipped so a dependency cannot run code at install time; the
# repository's own patches are then applied explicitly (the postinstall hook).
RUN yarn install --frozen-lockfile --ignore-scripts --network-timeout 600000
RUN yarn patch-package

# Run the install step of only the packages that need one: the native libraries of
# Askar, AnonCreds and Indy VDR are downloaded there, and koffi, cbor-extract and
# keccak fetch or build their native bindings. Telemetry and download-only scripts
# of other packages stay skipped.
RUN npm rebuild \
    @openwallet-foundation/askar-nodejs \
    @hyperledger/anoncreds-nodejs \
    @hyperledger/indy-vdr-nodejs \
    koffi \
    cbor-extract \
    keccak

RUN yarn global add patch-package@8.0.1

# Build the application
RUN yarn build

# Stage 2: Production stage  
FROM node:26.13.1-slim

# Update system packages and install security updates
RUN apt-get update && apt-get upgrade -y && \
    apt-get install -y --no-install-recommends \
    ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/*

WORKDIR /app

# Copy built files and node_modules from the builder stage
COPY --from=builder /app/build ./build
COPY --from=builder /app/bin ./bin
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/patches ./patches

# Create non-root user for security
RUN groupadd -r appuser && useradd -r -g appuser appuser && \
    chown -R appuser:appuser /app && \
    chmod -R 755 /app

USER appuser

# Set entry point
ENTRYPOINT ["node", "./bin/afj-rest.js", "start"]
