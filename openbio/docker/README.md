# OpenBio beta Docker

This stack runs OpenBio in a hardened, non-root container with a single workspace mount at `/workspace`. It has no host mounts for the OpenDossier checkout, home directory, SSH keys, or other host folders.

## 1. Prepare local settings

```bash
cp openbio/docker/.env.example openbio/docker/.env
```

Edit `openbio/docker/.env`:

- `OPENCODE_SERVER_PASSWORD` — required password for the OpenBio login prompt.
- `OPENBIO_BETA_WORKSPACE` — absolute path to the single host folder to share as `/workspace`. Make it writable by container UID `10001` (for example `sudo chown -R 10001:10001 /path/to/workspace`).
- `OPENBIO_PUBLIC_ORIGINS` — `https://openbio.zahailabs.com` for the remote beta tunnel.
- `CLOUDFLARE_TUNNEL_TOKEN` — only needed for tunnel mode.

Never commit `openbio/docker/.env`.

## 2. Local Docker test mode

From the repo root:

```bash
docker compose -f openbio/docker/docker-compose.yml up --build -d openbio
```

Open <http://127.0.0.1:4445/> and sign in with username `opencode` and the `OPENCODE_SERVER_PASSWORD` from `.env`.

Stop it with:

```bash
docker compose -f openbio/docker/docker-compose.yml down
```

## 3. Cloudflare Tunnel mode

Set `CLOUDFLARE_TUNNEL_TOKEN` in `.env`, then point the Cloudflare tunnel public hostname `openbio.zahailabs.com` at `http://openbio:4444`. Start the tunnel profile:

```bash
docker compose -f openbio/docker/docker-compose.yml --profile tunnel up --build -d
```

Stop both services with:

```bash
docker compose -f openbio/docker/docker-compose.yml --profile tunnel down
```

## Notes

- Container UID is `10001` (`openbio`), with `no-new-privileges` and all Linux capabilities dropped.
- The only mounts are the workspace folder, the `openbio-beta-store` state volume under `/data/openbio-store`, and the `openbio-beta-voice-cache` voice model cache under `/data/voice-cache`.
- OpenDossier MCP is disabled in the beta container; no OpenDossier checkout is mounted or required.
- Voice models are cached under `/data/voice-cache`; the voice engine stays available offline inside the container.
