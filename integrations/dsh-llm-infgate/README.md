# dsh-llm-infgate

DeepSeek Harness provider plugin for [infgate](../../). It registers one route, `infgate`, that sends
OpenAI Chat Completions requests to infgate (default `http://127.0.0.1:8484/v1`).

- Models come only from infgate's `/v1/models`. The plugin serves the list from memory and checks it
  again every 60 s with its ETag. When the list changes, the model picker updates. If infgate is down,
  the plugin keeps the last list it fetched.
- A model whose id carries a provider prefix is labelled `<provider> · <name>`, because the harness shows
  one provider heading (`infgate`) for all of them: that label is what tells `deepseek` and `deepseek-2`
  apart. A route id has no prefix, so it keeps its own name.
- Context window, output cap, image input and reasoning efforts all come from the catalogue entry.
- Images are re-encoded per request (≤ 4M pixels, ≤ 1 MiB each); a request over 20 MiB or 50 images
  throws `IMAGE_OFFLOAD_REQUIRED` so the harness offloads its oldest images instead of sending them
  all again. Images in tool results move to a following user message, since `tool` content is text.
- Config (every field is live): `baseURL`, `maxTokens` (the default cap, and an upper bound on the
  model's own cap), `streamIdleTimeoutMs` (default 300000), `retryPolicy`.

```bash
pnpm install
pnpm run build      # emits lib/, which the harness loads
pnpm run typecheck
pnpm test
```

To mount it, add the plugin to a profile. `cordis.patch.yml` contains the insert entry.

In an agent home (`~/.cordisagent`), copy `lib`, `package.json` and `cordis.patch.yml` to
`node_modules/dsh-llm-infgate`, then add this row to `extensions.yml`:

```yaml
- {id: llm-infgate, name: dsh-llm-infgate, config: {baseURL: http://127.0.0.1:8484/v1}}
```

Peers the home does not hoist (`@deepseek-ai/cordis`, `@deepseek-ai/dsh-llm`,
`@deepseek-ai/dsh-timeout`, `@deepseek-ai/dsh-util-values`, `@deepseek-ai/dsh-attachment`,
`@deepseek-ai/schemastery`, `@deepseek-ai/cosmokit`) must resolve from the harness's own store, linked
under that package's `node_modules`, so the plugin shares the host's module instances rather than loading
a second copy.
