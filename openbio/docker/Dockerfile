# syntax=docker/dockerfile:1.7

FROM oven/bun:1.4.5 AS bun

FROM node:22-bookworm-slim AS node

FROM node AS app-builder
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV HUSKY=0 CI=1
WORKDIR /build
COPY package.json bun.lock bunfig.toml tsconfig.json ./
COPY patches ./patches
COPY packages ./packages
RUN bun install --frozen-lockfile --ignore-scripts
RUN cd packages/app && bun run build

FROM python:3.12-slim-bookworm AS runtime
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        ffmpeg \
        libgomp1 \
        libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm install -g opencode-ai@1.19.6 && npm cache clean --force

WORKDIR /app
COPY --from=app-builder /build/packages/app/dist /app/packages/app/dist
COPY openbio/serve.ts /app/openbio/serve.ts
COPY openbio/upload /app/openbio/upload
COPY openbio/doc /app/openbio/doc
COPY openbio/audit /app/openbio/audit
COPY openbio/voice /app/openbio/voice
COPY openbio/skills /app/openbio/skills
COPY openbio/docker/opencode.docker.jsonc /app/openbio/docker/opencode.docker.jsonc
COPY openbio/docker/entrypoint.sh /app/openbio/docker/entrypoint.sh

RUN python3 -m venv /app/openbio/voice/.venv \
    && /app/openbio/voice/.venv/bin/pip install --no-cache-dir --upgrade pip \
    && /app/openbio/voice/.venv/bin/pip install --no-cache-dir -r /app/openbio/voice/requirements.txt

RUN mkdir -p /data/voice-cache/models/kokoro /data/voice-cache/models/piper /data/voice-cache/models/whisper /data/voice-cache/models/hf /data/voice-cache/tmp \
    && /app/openbio/voice/.venv/bin/python - <<'PY'
import os
import shutil
import urllib.request
from pathlib import Path

models = Path("/data/voice-cache/models")

def download(url: str, dest: Path) -> None:
    if dest.is_file() and dest.stat().st_size > 0:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "openbio-docker/1.0"})
    with urllib.request.urlopen(request, timeout=300) as response, open(tmp, "wb") as handle:
        shutil.copyfileobj(response, handle, length=1024 * 1024)
    os.replace(tmp, dest)

piper_base = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en"
piper_models = [
    "en_US/lessac/medium/en_US-lessac-medium",
    "en_GB/alba/medium/en_GB-alba-medium",
    "en_US/amy/medium/en_US-amy-medium",
    "en_US/ryan/medium/en_US-ryan-medium",
    "en_GB/alan/medium/en_GB-alan-medium",
    "en_GB/northern_english_male/medium/en_GB-northern_english_male-medium",
    "en_US/libritts_r/medium/en_US-libritts_r-medium",
]
for rel in piper_models:
    name = rel.rsplit("/", 1)[-1]
    download(f"{piper_base}/{rel}.onnx", models / "piper" / f"{name}.onnx")
    download(f"{piper_base}/{rel}.onnx.json", models / "piper" / f"{name}.onnx.json")

from faster_whisper import download_model

whisper_dir = models / "whisper"
whisper_dir.mkdir(parents=True, exist_ok=True)
download_model("base.en", output_dir=str(whisper_dir))
PY

RUN groupadd --gid 10001 openbio \
    && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/openbio --shell /usr/sbin/nologin openbio \
    && mkdir -p /workspace /data/openbio-store /data/voice-cache \
    && chown -R openbio:openbio /app /workspace /data /home/openbio \
    && chmod +x /app/openbio/docker/entrypoint.sh

ENV NODE_ENV=production \
    HOME=/home/openbio \
    OPENCODE_CONFIG=/app/openbio/docker/opencode.docker.jsonc \
    OPENBIO_WORKSPACE_ROOT=/workspace \
    OPENDOSSIER_WORKSPACE_ROOT=/workspace \
    OPENBIO_BIND_HOST=0.0.0.0 \
    OPENBIO_PUBLIC_ORIGINS=https://openbio.zahailabs.com \
    OPENBIO_VOICE_CACHE_DIR=/data/voice-cache \
    OPENBIO_VOICE_MODELS_DIR=/data/voice-cache/models \
    HF_HOME=/data/voice-cache/models/hf \
    XDG_DATA_HOME=/data/openbio-store/data \
    XDG_STATE_HOME=/data/openbio-store/state \
    XDG_CACHE_HOME=/data/openbio-store/cache

USER 10001:10001
EXPOSE 4444
ENTRYPOINT ["/app/openbio/docker/entrypoint.sh"]
