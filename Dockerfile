# Multi-stage production Dockerfile for DiDE (Digital Detectives of Environment)
FROM node:22-bookworm-slim AS deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json index.js ./
COPY src ./src
COPY i18n ./i18n
COPY licenses ./licenses
COPY public ./public
COPY docs/initial_setup ./docs/initial_setup
COPY case_study/Milano/raw_data/Raster ./case_study/Milano/raw_data/Raster
COPY case_study/Hacettepe/existing_data/boundary.geojson ./case_study/Hacettepe/existing_data/boundary.geojson

RUN mkdir -p /app/public/uploads /app/.dide_cache \
    && chown -R node:node /app

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "index.js"]
