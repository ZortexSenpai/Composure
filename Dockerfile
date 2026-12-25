# syntax=docker/dockerfile:1

# There is nothing to build: Composure is plain JavaScript without npm dependencies.
FROM node:24-alpine

# rsync and OpenSSH reach other computers, nfs-utils and cifs-utils mount shares, and
# GNU tar with pigz packs the archives. tzdata makes TZ=Region/City work.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && apk add --no-cache acl attr cifs-utils nfs-utils openssh-client pigz rsync tar tzdata \
 && mkdir -p /data /job

LABEL org.opencontainers.image.title="Composure" \
      org.opencontainers.image.description="Backs up Docker Compose projects and volumes to NFS, SMB, S3 or another computer over SSH"

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY worker ./worker
COPY public ./public

# Composure runs as root: it needs the Docker socket, which is equivalent to root on the
# host anyway, and backups must be able to read and restore files of every owner.
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
