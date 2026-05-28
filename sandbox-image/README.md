# marco-runtime sandbox base image

The Docker image used by every Machine spawned by `createFlySandboxProvider`.

Intentionally minimal — agents install what they need at runtime, and
`persist_rootfs: 'always'` keeps those installs durable. Pre-baking
agent-specific tooling defeats the design.

## Build & push

```sh
# One-time setup: create the Fly app that owns the image.
fly apps create marco-runtime-sandbox

# Build + push.
fly deploy --image-label v1
```

The image lands at `registry.fly.io/marco-runtime-sandbox:v1`. Consumers
pass that to `FlyProviderConfig.image`.

## What's inside

- Debian bookworm slim
- python3 + pip + venv
- node 24.x LTS + npm
- curl, wget, git, jq, build-essential, ca-certificates

## What's NOT inside (intentional)

- yt-dlp, ffmpeg, whisper — agent installs on first use
- puppeteer / chromium — same
- domain-specific libraries — same

## Image versioning

Tag images explicitly (`v1`, `v2`, ...) and pin consumers to a specific tag.
The base rarely needs to change; when it does, ship a new tag and let
consumers opt in.

## Per-agent FS isolation

A Machine is per `(userId, agentId)`. Different agents for the same user
get different Machines (different filesystems). Within one Machine, the
filesystem is shared across that user's conversations on that agent.
