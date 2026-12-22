# syntax=docker/dockerfile:1

# Build the API and the dashboard.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY dashboard/package.json dashboard/package-lock.json dashboard/
RUN npm ci --prefix dashboard
COPY . .
RUN npm run build && npm run build:dashboard

# Runtime image: production dependencies and built files only.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY migrations ./migrations
COPY config ./config
USER node
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=3s --retries=10 CMD wget -qO- http://127.0.0.1:3000/ready || exit 1
CMD ["node", "dist/server.js"]
