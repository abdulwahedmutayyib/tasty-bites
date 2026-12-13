FROM node:22.24.0-alpine3.24 AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY index.html vite.config.js ./
COPY src ./src
COPY public ./public
ARG API_BASE_URL=
RUN if [ -n "$API_BASE_URL" ]; then case "$API_BASE_URL" in *[!a-zA-Z0-9:/._-]*) echo "API_BASE_URL contains unsupported characters" >&2; exit 1;; esac; printf "window.TASTY_BITES_CONFIG = { API_BASE_URL: '%s' };\n" "$API_BASE_URL" > public/runtime-config.js; fi && pnpm build

FROM nginx:1.31.11-alpine3.24-slim AS runtime
COPY nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/dist /usr/share/nginx/html
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=20s --timeout=3s --start-period=5s --retries=3 CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
