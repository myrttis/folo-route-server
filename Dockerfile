FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
ENV PORT=1210 HOST=0.0.0.0 DATA_DIR=/app/data ROUTES_USER_DIR=/app/routes-user
VOLUME ["/app/data", "/app/routes-user"]
EXPOSE 1210
USER node
CMD ["node", "src/server.mjs"]
