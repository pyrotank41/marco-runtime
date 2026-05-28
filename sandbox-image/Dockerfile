# marco-runtime sandbox base image.
#
# Intentionally minimal. The agent installs whatever else it needs at
# runtime — yt-dlp, ffmpeg, whisper, puppeteer, domain libraries — and
# `persist_rootfs: 'always'` on the Fly Machine keeps those installs
# durable across autostop cycles. We don't pre-bake per-agent tooling.
#
# What ships:
#   - Debian slim base
#   - python3 + pip
#   - node + npm (LTS)
#   - curl, wget, git, jq, ca-certificates, build-essential
#   - bash + sh
#
# Image size target: ~400MB. Don't grow without reason.

FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    NPM_CONFIG_LOGLEVEL=warn \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      wget \
      git \
      jq \
      build-essential \
      python3 \
      python3-pip \
      python3-venv \
      pkg-config \
      gnupg \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Node.js LTS (24.x as of 2026-05) via NodeSource.
RUN curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# Workspace mount target. Fly Machine creates an empty FS underneath this
# path; the runtime syncs workspace files in at the start of an exec turn.
RUN mkdir -p /workspace && chmod 0777 /workspace
WORKDIR /workspace

# Long-lived idle process so the Machine has a "main" command to keep
# alive while exec calls come in over the Machines API. `tail -f /dev/null`
# is the cheapest possible busy-wait: zero CPU, zero allocations after
# initialization, blocks forever.
CMD ["tail", "-f", "/dev/null"]
