# DI Channels: Node runs the TypeScript sources directly (type stripping) and the service has no runtime
# dependencies, so the image is the sources and nothing else (test/container.test.ts).
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
ENV PORT=3100
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3100/health > /dev/null || exit 1
CMD ["node", "src/server.ts"]
