# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Versions before 1.0.0 may include breaking changes in minor releases.

## [Unreleased]

### Added

- Core contract types: `ReasoningEffort`, `PromptCacheMode`, `PromptCacheRetention`, `PromptCacheConfig`, `providerMetadata` across messages/tool calls/responses/stream chunks (with deep namespace merging in `ToolCallStreamAssembler`/`finalizeStream` and round-trip preservation in `Agent`), `ModelCapabilities.requestCacheControl` / `reasoningEffort`, `ModelConfig`/`ModelRequest` `promptCache` / `reasoningEffort` / `store`, and `UsageMetrics` fields (`reportedCostUSD`, `serviceTier`, `toolUsePromptTokens`, `promptTokensInclusiveOfCacheRead`, `promptTokensInclusiveOfCacheWrite`).
- `GeminiDecisionAdapter` (`createGeminiDecisionModel`) for Gemini's native `:decide` endpoint, registered in `DecisionRegistry` as `'gemini-decision'` and auto-routed for `provider : 'gemini'` with `gemini-decision*` model ids.
- MCP `2026-07-28` stateless mode: `server/discover` before session/initialized checks, `_meta[MCP_META_KEYS.PROTOCOL_VERSION]` validation, stateless `http-handler` session bypass, `mcp-method`/`mcp-name` HTTP headers, and `MCPClient` `mode : 'stateful' | 'stateless' | 'auto'` (exporting `STATELESS_PROTOCOL_VERSION`, `LEGACY_LATEST_PROTOCOL_VERSION`, `MCP_META_KEYS`, `isStatelessProtocolVersion`, `MCPDiscoverResult`, `MCPProtocolMode`).
- Gemini 4 support: `promptCache : 'off'` (`cache_control : { mode : 'off' }`), `reasoningEffort` (`thinkingConfig`), `store`, `part.thought` reasoning routing, `thoughtSignature`/`thoughtParts` capture and round-trip, and extended `usageMetadata` parsing (including `SDKBridgeAdapter.callGeminiSDK` and `GeminiEmbeddingAdapter`).
- OpenAI / Anthropic / Spend / Trace: `reportedCostUSD` gateway billing precedence (`costSource : 'provider' | 'calculated'`), `serviceTier` multipliers, `ScheduledModelPricing` and date-gated Gemini 4 implicit cache-write billing (starting 2027-01-12), OpenAI `promptCache`/`reasoningEffort`/`store` forwarding and `usage.cost`/`service_tier`/`cache_write_tokens` parsing, Anthropic adaptive `reasoningEffort` and thinking block/signature round-trips, and `GENAI_ATTR.USAGE_COST_USD` / `RESPONSE_SERVICE_TIER`.
- Capability table now includes `Reasoning effort` and `Request cache` columns.

### Changed

- OpenAI selects `max_completion_tokens` for `o*`, `gpt-5*`, and `gpt-6*` models and keeps `max_tokens` elsewhere (including DeepSeek, Groq, and Mistral subclasses).
- Anthropic switches structured outputs to native `output_config.format` (coexisting with `tools`, removing `STRUCTURED_TOOL_NAME` interception) and omits `anthropic-beta` when no extended cache TTL is requested.
- `LanguageModelDecisionAdapter` defaults to `promptCache : 'off'` on Gemini when not explicitly configured (avoiding implicit cache-write charges on one-shot decision calls).
- 2026 pricing catalog refreshed (Gemini 4, Gemini 3.6/3.8 scheduled rates, Gemini 3.5 Flash-Lite/Decision-1/Embeddings, OpenAI GPT-6/5.2/5/4.1, Anthropic Claude 5.x/4.x, DeepSeek, Mistral, Groq) with redirects for `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-3.5-flash`, `gemini-3.7-flash`, and `gemini-embedding-2-preview`.
- Metering bills the provider-served model id when present (`ModelResponse.model` / stream chunks), forwards `promptCacheMode`, and learns request→served redirects into `PricingRegistry`.
- Bumped `@webergency-utils/typechecker` dependency to `^0.12.2`.
- CI: dropped `macos-latest` from the test matrix and synced `github/codeql-action` to `v4`.

### Fixed

- Spend calculator: respected explicit `promptTokensInclusiveOfCacheRead` / `promptTokensInclusiveOfCacheWrite` flags (plus `cache_write_tokens` heuristic fallback) to avoid double-counting cached tokens.
- Spend calculator: applied tiered `cacheWrite5mPerMillion` / `cacheWrite1hPerMillion` rates using total prompt tokens including cache writes.
- Pricing sync: mapped OpenRouter and LiteLLM provider prefixes to canonical `provider:model` keys and parsed OpenRouter cache/reasoning rates plus LiteLLM 1h cache-write and 200K/272K tier rates.
- `src/spend/pricing.ts`: resolved `TS7053` in `resolvePricingModelId` using `Object.hasOwn`.
- OpenAI pre-flight now rejects `promptCache` `mode : 'off'` with `CapabilityError`.

## [0.1.0] - Unreleased

First public release.

### Added

- Provider-agnostic `LanguageModel` contract with adapters for OpenAI, Anthropic, Gemini, Groq, Mistral, DeepSeek and Ollama, built on `fetch` (vendor SDKs are optional peers).
- Structured output, tool calls, reasoning content, multimodal input, prompt-cache controls and capability flags.
- Embedding models and vector stores.
- Decision models (TypeSafe Jev and any structured-output `LanguageModel`) and workflow decision steps.
- Agent runtime with streaming, guardrails and parallel tool execution; workflow engine.
- MCP client with HTTP transports, auth and resources.
- Storage adapters (memory, local disk, S3, Redis, Postgres/pgvector).
- Spend calculation with a unit registry and metered models.
- Tracing with opt-in content capture, redaction, W3C `traceparent` propagation and OTLP/HTTP export.

### Notes

- ESM-only. Requires Node.js `>=20.3.0`.
- Release gates: tarball allowlist, packed-artifact smoke test, `publint`, `@arethetypeswrong/cli`, measured coverage thresholds.

[Unreleased]: https://github.com/webergency-utils/ai/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/webergency-utils/ai/releases/tag/v0.1.0
