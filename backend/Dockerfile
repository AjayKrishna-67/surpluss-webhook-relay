# syntax=docker/dockerfile:1

# --- build: all dependencies, sources and tests. Also the image the test suite runs in.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json jest.config.js ./
COPY migrations ./migrations
COPY src ./src
COPY test ./test
RUN npm run build

# --- runtime: compiled JavaScript and production dependencies only.
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
