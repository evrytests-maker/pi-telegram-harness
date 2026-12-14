FROM node:26-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM dependencies AS languages
RUN mkdir -p /opt/tessdata && node --input-type=module -e "import {writeFileSync} from 'node:fs'; import {gzipSync} from 'node:zlib'; for (const lang of ['rus','eng']) { const r = await fetch('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/' + lang + '.traineddata'); if (!r.ok) throw Error('Language download failed'); writeFileSync('/opt/tessdata/' + lang + '.traineddata.gz', gzipSync(Buffer.from(await r.arrayBuffer()))); }"

FROM node:26-bookworm-slim AS bot
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY instructions ./instructions
COPY instructions-universal ./instructions-universal
RUN mkdir /data && chown node:node /data
USER node
CMD ["node", "src/main.js"]

FROM node:26-trixie-slim AS sandbox
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ripgrep fd-find curl ca-certificates python3 python-is-python3 python3-pip python3-venv python3-pil fastfetch \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=languages /opt/tessdata /opt/tessdata
COPY package.json ./
COPY src/worker ./src/worker
RUN mkdir /workspace && chmod 0711 /workspace
# Only the trusted controller is root. Every Pi session receives a unique UID/GID;
# tool subprocesses and OCR receive a clean environment and never inherit WORKER_TOKEN.
CMD ["node", "src/worker/server.js"]
