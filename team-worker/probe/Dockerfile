FROM metacubex/mihomo:v1.19.30 AS mihomo
FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=mihomo /mihomo /usr/local/bin/mihomo
COPY server.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
