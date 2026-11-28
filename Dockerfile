FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# Installs only the optional MongoDB driver; self-hosted mode needs no packages.
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY scripts ./scripts
COPY rules.example.json ./
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:${PORT:-3000}/health || exit 1
# AUTODM_MODE=cloud runs the hosted multi-account mode; anything else runs one account from rules.json.
CMD ["sh", "-c", "if [ \"$AUTODM_MODE\" = cloud ]; then exec node src/cloud/index.js; else exec node src/index.js; fi"]
