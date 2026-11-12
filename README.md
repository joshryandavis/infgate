# infgate

A local LLM gateway. One OpenAI-compatible endpoint for every provider, one place for tokens,
per-call stats, and a JSONL record of every model call.

Providers: DeepSeek, OpenCode Go and Zen, OpenRouter, Groq, Fireworks, and any OpenAI-compatible endpoint.

## Quick start

Requires Node 26 and pnpm.

```sh
make install link              # deps, and `infgate` in ~/.local/bin (add it to PATH)
infgate config edit            # add API keys
make service                   # launchd agent, starts at login
infgate status
```

Point any OpenAI client at `http://127.0.0.1:8484/v1`. There is no API key; any value works.

```sh
curl http://127.0.0.1:8484/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"deepseek/deepseek-flash","messages":[{"role":"user","content":"hi"}]}'
```

Web UI: <http://127.0.0.1:8484/>. Overview is a live dashboard (calls, tokens, spend and latency against
the previous period, tokens per hour, top models, the quota windows closest to a limit). Usage breaks the
same period down by model, including output tokens per second of generation, Calls is the request log, and
each record opens its full request, response and timing. Storage adds up what infgate has written — call
files, blobs, database, WAL and log — with the bytes per UTC day and the days of disk left.

## Models

Model ids are `<provider>/<upstream id>`, split at the first `/`
(`openrouter/anthropic/claude-x` → provider `openrouter`, model `anthropic/claude-x`), or a route id
(see [Routes](#routes)).

The catalogue comes from each provider's own model endpoint: at startup, every
`catalog.refreshInterval`, on `infgate models --refresh`, and when an upstream reports an unknown model.
Missing metadata (context window, prices) is filled from [models.dev](https://models.dev); it never adds
or removes models. A failed refresh keeps the last good list. Unlisted ids are still forwarded, so a new
model works before the next refresh.

OpenCode Go and Zen models that only speak Anthropic Messages, Responses or Google are listed in the UI as
unsupported and left out of `/v1/models`.

Untick a model's **Served** box in the UI to stop offering it: it disappears from `/v1/models`, so
harness model pickers drop it, and `/v1/chat/completions` returns 404 for it. The choice lives in
`infgate.db` and survives restarts. The same box on the Providers page turns off a whole provider: every
model goes, calls fail, and automatic catalogue refreshes pause until it is back on.

## Routes

A route publishes a custom model id and forwards it to one provider model. Add one on the Routes tab:
pick an id (`fast`), a provider, and the target model (suggested from the catalogue). Changes apply
immediately.

- A route id is flat: no `/`, and it cannot equal a provider id.
- Routes appear in `/v1/models` with the target's metadata when the catalogue has it, so harness pickers
  offer them.
- `POST /v1/chat/completions` with `"model": "fast"` sends the target model upstream. The call record,
  cost and stats stay on the target provider/model; the record's `request.model` keeps the route id.
- A route stops being served, and leaves `/v1/models`, when its provider or target model is turned off
  or the target's protocol is unsupported. A target the provider has not listed yet is still forwarded.
- Routes live in `infgate.db`; delete one on the Routes tab to remove it.

## Configuration

`~/.config/infgate/config.toml` (mode 600, created on first run):

```toml
port = 8484

[catalog]
refreshInterval = "1h"

[providers.deepseek]
apiKey = "sk-..."

[providers.opencode-go]
apiKey = "..."

[providers.opencode-zen]   # same OpenCode key; pay-as-you-go models from the Zen balance
apiKey = "..."

[providers.openrouter]
apiKey = "sk-or-..."

[providers.groq]
apiKey = "gsk_..."

[providers.fireworks]
apiKey = "fw_..."

# Any other OpenAI-compatible endpoint:
[providers.together]
type = "openai"
baseURL = "https://api.together.xyz/v1"
apiKey = "..."
modelsDev = "togetherai"   # optional: models.dev key used to fill missing metadata
```

The table name is the model prefix. Set `type` to run several accounts of one provider, each with its own
key, prefix, catalogue and stats:

```toml
[providers.deepseek-2]
type = "deepseek"
apiKey = "sk-..."
```

`baseURL` overrides the models and chat endpoint of an OpenAI-compatible provider. `groq` and
`fireworks` are presets of the generic `openai` type. Non-chat models in a listing
(speech, embeddings) are counted as unsupported and hidden by default; untick **Hide unsupported** to see
them. Changes apply when the service restarts.

## Data

| What | Where |
|---|---|
| Call records (JSONL, one file per UTC day) | `~/.local/share/infgate/calls/` |
| Message and tool content the records point at | `~/.local/share/infgate/blobs/` |
| Stats, catalogue, toggles and routes (SQLite) | `~/.local/share/infgate/infgate.db` |
| Service log | `~/Library/Logs/infgate/infgate.log` |

`INFGATE_HOME` moves all of these, and the config, under one directory.

Each record holds the client request, the exact upstream request, the assembled response, usage, cost,
timings, error and upstream request id. Auth headers are never logged.

A client that sends `x-session-id` groups its calls by it: the Calls tab shows a Session column and
filter, and the detail drawer lists the session's other calls. Clients that send nothing are left
untagged.

A client re-sends the whole conversation on every turn, so storing each request in full would keep the
same messages once per call. Instead a message, or a whole tool list, is written once to `blobs/` under
the first 16 hex digits of its SHA-256, and the record holds that id — in the client request and, when it
carries the same messages, in the upstream request. `GET /api/calls/:id` resolves the ids, so a reader
sees the call as it was sent.

Nothing is deleted automatically. A record costs its envelope plus whatever content it introduced, so the
Storage tab is where to watch growth. `infgate compact` rewrites calls stored before the blob store, and
is safe to repeat; stop the service first, because it moves the byte offsets.

Cost is the provider-reported figure when given (OpenRouter), otherwise catalogue price × tokens with
time-of-day multipliers (DeepSeek and OpenCode Go peak hours).

## Accounts

Each provider reports its billing model, shown on the UI Providers page and by `infgate accounts`:

| Provider | Billing | Shown |
|---|---|---|
| DeepSeek | Pay as you go | Prepaid balance |
| OpenRouter | Pay as you go | Remaining credits; the key's spend limit, if set |
| Groq, Fireworks, generic | Pay as you go | Nothing (no balance API) |
| OpenCode Go | Subscription | 5-hour, weekly and monthly limits in dollars, reset times, Zen balance, whether overage uses it |
| OpenCode Zen | Pay as you go | Zen balance (shared with Go overage) |

Snapshots are cached for a minute. OpenCode figures come from the console API (`/console/api/go/status`,
`/console/api/billing/status`), which accepts the API key but is undocumented; if it fails, Go falls back to
the public `/zen/go/v1/usage` (percentages only).

## CLI

```
infgate serve | install | uninstall | start | stop | restart | status
infgate log | tail [--json]
infgate models [provider] [--refresh]
infgate stats [--since 24h]
infgate accounts [--refresh]
infgate compact
infgate config path | edit
```

## Security

No authentication, by design. The server refuses any `host` but `127.0.0.1` or `localhost`, only accepts
`Host: 127.0.0.1|localhost`, and requires `application/json` POSTs, so web pages cannot reach it through
DNS rebinding or cross-site forms. Anything else running as you on this machine can use your tokens.

Config is written 600, and the data directory 700, because records hold full prompts.

## Integrations

`integrations/dsh-llm-infgate`: DeepSeek Harness provider plugin. It reads the live catalogue from
`/v1/models`, so the harness model picker follows the providers without updates.

## Development

```sh
make check   # typecheck + tests
make serve   # foreground
```

`install`, `start`, `stop` and `uninstall` drive a launchd agent and are macOS only; on Linux run
`infgate serve` under your own supervisor.

To add a provider, write a module implementing `Provider` (`src/providers/types.ts`) and register it in
`src/providers/index.ts`. OpenAI-compatible upstreams reuse `openaiCompatible()`; a plain one needs only a
preset in `src/providers/generic.ts`.

## License

MIT. See [LICENSE](LICENSE).
