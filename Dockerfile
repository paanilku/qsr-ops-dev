FROM node:22-alpine AS base

WORKDIR /app

# Create non-root user for runtime security
RUN addgroup -S qsr && adduser -S qsr -G qsr

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev

COPY src ./src
COPY public ./public
COPY views ./views

RUN chown -R qsr:qsr /app
USER qsr

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]

FROM base AS test
USER root
COPY scripts ./scripts
COPY tests ./tests
RUN chown -R qsr:qsr /app/scripts /app/tests
USER qsr
CMD ["npm", "test"]
