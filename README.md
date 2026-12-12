# anythingllm-flux

[AnythingLLM](https://github.com/Mintplex-Labs/anything-llm) packaged for [Flux](https://runonflux.com).
The upstream release image is used as it is, with one addition: `env-guard.mjs` keeps the
settings file encrypted at rest.

AnythingLLM is a trademark of Mintplex Labs. This image is not affiliated with or endorsed by them.

## Why

AnythingLLM writes its settings, model API keys included, to `/app/server/.env` in plain text.
On Flux the app's data lives in a synced volume (`g:`), copied to standby nodes and into backups,
so every copy would carry the keys in the clear.

## What the guard does

| | |
|---|---|
| At rest | `$STORAGE_DIR/.env.enc` and an identical `.env.enc.bak`, AES-256-GCM, written atomically |
| In use | `/dev/shm` (RAM) only, and only while AnythingLLM reads it at start or has just changed it; the guard encrypts it and deletes it again |
| The key | `ANYTHINGLLM_FLUX_KEY` from the (encrypted) app spec; removed from AnythingLLM's environment |
| Also | core dumps off; nothing logs a value |
| Never blocks | an unreadable file (damaged copy, wrong key) is set aside as `.env.enc*.unreadable-<date>` and the app starts with fresh settings. Nothing is deleted; documents and chats are in the database and untouched |

What it does not do: a key in use is in the memory of the running process, as on any host. A
root user on the active node can read process memory. Use a provider key of its own for this
instance, with a spending limit, so a leak costs at most that limit and is revoked in one click.

## Environment

| Variable | |
|---|---|
| `ANYTHINGLLM_FLUX_KEY` | required, 64 hex characters (32 random bytes) |
| `ANYTHINGLLM_FLUX_KEY_PREVIOUS` | optional, for rotation: files under the old key are re-encrypted with the new one at start |
| `AUTH_TOKEN`, `JWT_SECRET`, `SIG_KEY`, `SIG_SALT` | AnythingLLM's own; set `AUTH_TOKEN` so a fresh instance is not open to whoever comes first |

Model API keys do not belong in the spec: a spec value always wins over the settings file, so a
key changed in the UI would revert on the next restart. Set them in AnythingLLM.

Set by the image: `STORAGE_DIR=/app/server/storage`, `DISABLE_TELEMETRY=true`, and
`ANYTHINGLLM_CHROMIUM_ARGS=--no-sandbox,--disable-setuid-sandbox` (Flux gives no `SYS_ADMIN`, so
Chromium, used to read web pages into a workspace, runs without its own sandbox).

## Flux component

```
image          runonflux/anythingllm-flux:latest
port           3001
containerData  g:/app/server/storage
```

## Updates

`.github/workflows/anythingllm-update.yml` checks for a new stable AnythingLLM release twice a
week and opens a pull request that pins it. Merging publishes `:latest`; FluxOS moves every
instance to it within six hours. The pull request's build runs the image test first.

## Test

```
docker build -t anythingllm-flux:dev .
bash tests/image-test.sh anythingllm-flux:dev
```

First start, a model key set in the UI, a move to a new container, a damaged copy, a wrong key
and a key rotation.

## Versions

- 1.0.1: AnythingLLM 1.21.0 (from 1.20.0; upstream image 1155 MB). Release notes: https://github.com/Mintplex-Labs/anything-llm/releases/tag/v1.21.0

- 1.0.0: AnythingLLM 1.20.0.
