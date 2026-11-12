# AGENTS.md

## Project

infgate is a local, single-user LLM gateway: an OpenAI Chat Completions endpoint in front of provider
modules, with live model catalogues, JSONL call records and SQLite stats. It is harness neutral;
`integrations/` holds clients, and nothing in `src/` may depend on them.

## Commands

- `make check`: typecheck and tests. Run before presenting any change.
- `make serve`: run in the foreground. Set `INFGATE_HOME=$(mktemp -d)` to keep real config and data
  untouched.
- `integrations/dsh-llm-infgate` is a separate package: `pnpm run typecheck` and `pnpm test` there.

## Code

- Node 26 runs `.ts` directly (type stripping). No build step, so use erasable syntax only: no enums,
  namespaces or parameter properties, and use `.ts` import extensions.
- Dependencies are pinned exact. Prefer Node built-ins (`node:http`, `node:sqlite`, `util.parseArgs`).
- The web UI is vanilla JS with no build. Insert data with `textContent`, never `innerHTML`.

## Rules that keep it correct

- Model lists come from provider endpoints. Never add a static model list or a hidden alias table;
  models.dev only fills missing metadata. Routes are the one explicit exception: user-defined ids in the
  UI that point at a provider model.
- OpenAI-compatible upstreams pass through byte for byte. Request patches go in the provider's
  `patchRequest`, not the gateway.
- Every call writes exactly one record (`Recorder.write`), including errors and client aborts.
- Never log auth headers or tokens, and never print values from `config.toml`.
- Tests and live checks must not touch the real launchd agent, `~/Library/LaunchAgents`, or real
  provider accounts unless the owner asks.

## Layout

- `src/gateway.ts`: routing, relay, recording. `src/routes.ts`: user-defined model ids. `src/server.ts`:
  HTTP routes and admin API.
- `src/catalog.ts`: catalogue sync. `src/pricing.ts`: time-of-day price rules.
- `src/providers/`: one module per provider.
