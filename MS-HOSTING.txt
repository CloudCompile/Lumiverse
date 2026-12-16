
# =============================================================================
# Lumiverse — ModelScope Studio
# Persistent application data + ephemeral LanceDB
# =============================================================================

# ---------------------------------------------------------------------------
# Stage 1: Frontend build
# ---------------------------------------------------------------------------
FROM oven/bun:1.4.4-slim AS frontend-build

WORKDIR /app/frontend

COPY frontend/package.json frontend/bun.lock* ./
COPY frontend/scripts/postinstall-bindings.cjs ./scripts/

RUN bun install --frozen-lockfile

COPY frontend/ ./
RUN bun run build

# ---------------------------------------------------------------------------
# Stage 2: Backend dependencies
# ---------------------------------------------------------------------------
FROM oven/bun:1.4.4-slim AS backend-deps

WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile

# ---------------------------------------------------------------------------
# Stage 3: Runtime
# ---------------------------------------------------------------------------
FROM oven/bun:1.4.4-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install --no-install-recommends -y \
       ca-certificates git smartmontools \
    && update-ca-certificates \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

COPY --from=backend-deps /app/node_modules ./node_modules

COPY --from=frontend-build /app/frontend/dist ./frontend/dist
COPY --from=frontend-build /app/frontend/package.json ./frontend/package.json

COPY package.json ./
COPY src/ ./src/
COPY user-docs/ ./user-docs/

# ---------------------------------------------------------------------------
# Automatically patch LanceDB storage paths
# ---------------------------------------------------------------------------
RUN bun -e '
const fs = require("fs");

function patch(file, oldText, newText, label) {
  const source = fs.readFileSync(file, "utf8");
  const count = source.split(oldText).length - 1;

  if (count !== 1) {
    throw new Error(`${label}: expected exactly one match, found ${count}`);
  }

  fs.writeFileSync(file, source.replace(oldText, newText));
  console.log(`[patch] Applied: ${label}`);
}

patch(
  "src/services/vector-store/providers/lancedb.ts",
  "export const LANCEDB_PATH = join(env.dataDir, \"lancedb\");",
  `export const LANCEDB_PATH =
  process.env.LUMIVERSE_LANCEDB_PATH?.trim() ||
  join(env.dataDir, "lancedb");`,
  "LanceDB path"
);

patch(
  "src/services/vector-store/providers/lancedb.ts",
  'const CROSS_PROCESS_WRITE_LOCK_DIR = join(env.dataDir, ".lancedb-write-lock");',
  `const CROSS_PROCESS_WRITE_LOCK_DIR =
  process.env.LUMIVERSE_LANCEDB_LOCK_DIR?.trim() ||
  join(env.dataDir, ".lancedb-write-lock");`,
  "LanceDB lock directory"
);

for (const file of [
  "src/services/user-data/export.service.ts",
  "src/services/user-data/import.service.ts"
]) {
  patch(
    file,
    'const uri = join(env.dataDir, "lancedb");',
    `const uri =
  process.env.LUMIVERSE_LANCEDB_PATH?.trim() ||
  join(env.dataDir, "lancedb");`,
    `LanceDB path in ${file}`
  );
}

console.log("[patch] All storage patches applied successfully.");
'

# ---------------------------------------------------------------------------
# Directories
# ---------------------------------------------------------------------------
RUN mkdir -p \
    /mnt/workspace \
    /tmp/lumiverse-lancedb \
    /tmp/lumiverse-lancedb-write-lock \
    /tmp/lumiverse-tmp

# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------
ENV NODE_ENV=production
ENV DATA_DIR=/mnt/workspace
ENV FRONTEND_DIR=/app/frontend/dist

ENV PORT=7860
ENV LUMIVERSE_HOST=0.0.0.0
ENV TRUST_ANY_ORIGIN=true

# LanceDB is ephemeral
ENV LUMIVERSE_LANCEDB_PATH=/tmp/lumiverse-lancedb
ENV LUMIVERSE_LANCEDB_LOCK_DIR=/tmp/lumiverse-lancedb-write-lock

ENV TMPDIR=/tmp/lumiverse-tmp

# Disable optional background maintenance on the fresh vector database
ENV LUMIVERSE_LANCEDB_STARTUP_MAINTENANCE=false

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD bun run src/healthcheck.ts

CMD ["bun", "run", "src/index.ts"]
