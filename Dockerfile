FROM node:22-alpine AS build
WORKDIR /srv
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit

FROM node:22-alpine
WORKDIR /srv
COPY --from=build /srv/node_modules ./node_modules
COPY package.json ./
COPY src/ ./src/
USER 1000:1000
EXPOSE 8080 9090
CMD ["node","src/main.js"]
