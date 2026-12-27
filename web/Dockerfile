# The version of .nvmrc.
ARG NODE_IMAGE=node:22.22.2-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Public by design: the browser gets it with the page.
ARG VITE_GOOGLE_CLIENT_ID
ENV VITE_GOOGLE_CLIENT_ID=$VITE_GOOGLE_CLIENT_ID
RUN npm run build

# The image of NGINX Inc. which runs without root.
FROM nginxinc/nginx-unprivileged:1.30-alpine
# Whose X-Forwarded-For names the client; see nginx/default.conf.template.
ENV REAL_IP_FROM=127.0.0.1
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --start-interval=1s CMD \
  wget -q -O /dev/null http://127.0.0.1:8080/
