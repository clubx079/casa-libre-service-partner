# LeadGen + lender lead engine in one container.
# Needs a MongoDB (MONGO_URI) and, for lender leads, the Lead Finder DB (LEADFINDER_DB_URL / LEADFINDER_DB_SECRET_KEY).
# All settings come from environment variables (see server/.env.example); nothing secret is baked into the image.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=5050 \
    HOST=0.0.0.0 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Server dependencies + Chromium (Google Maps discovery and JS-rendered sites)
COPY server/package.json server/package-lock.json server/
RUN cd server && npm ci --omit=dev --no-audit --no-fund \
 && npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

# Client build (served by the server from client/dist)
COPY client/package.json client/package-lock.json client/
RUN cd client && npm ci --include=dev --no-audit --no-fund
COPY client client
COPY server server
RUN cd client && npm run build && rm -rf node_modules

# Free search helper (ddgs) in server/py/.venv
RUN cd server && node scripts/setup-search.js

# Runs (engine files) and caches live here; mount a volume to keep them across deploys.
RUN mkdir -p /app/runs /app/server/cache /app/server/data
VOLUME ["/app/runs", "/app/server/cache"]

EXPOSE 5050
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5050)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
WORKDIR /app/server
CMD ["node", "src/index.js"]
