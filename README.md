# Pi OTEL Telemetry Extension

OpenTelemetry tracing and metrics for [pi coding agent](https://github.com/badlogic/pi-mono). Exports spans and counters for sessions, agent prompts, LLM turns, and tool executions.

## Trace Structure

```
session                          (root span, entire session lifecycle)
├── agent.prompt                 (one per user message)
│   └── agent.turn               (one per LLM call + tool execution cycle)
│       ├── llm.request          (span event: before provider API call)
│       ├── tool.bash            (tool execution span)
│       ├── tool.read            (tool execution span)
│       └── tool.edit            (tool execution span)
├── session.stats                (running totals, one per settled run)
├── model.changed                (span event on model switch)
└── session.compacted            (span event on compaction)
```

The `session` span only ends when the process exits, so a long-running
session, a killed sandbox, or a `pi` that never quits leaves Phoenix with
nothing. A short `session.stats` child span with the running totals is
appended at every settled boundary (`agent_settled`) and flushed immediately,
so `session.tokens.*`, turns, tool calls, and cost are visible while the
session is still going.

Session counters are seeded from the session file at startup. Resuming a
session, `/reload`, or restarting a sandbox therefore reports the totals for
the whole session instead of starting again from zero. `session.process_id`
identifies the process that produced a span and `session.seeded_from_file`
marks seeded totals.

## Arize Phoenix compatibility (OpenInference)

Phoenix does **not** ingest OTLP metrics: its REST API has no metrics route
(`POST /v1/metrics` answers `405 Method Not Allowed`) and the database has no
metrics tables. The "Metrics" tab on a Phoenix project is computed from
*spans*: it sums the `llm_token_count_prompt` / `llm_token_count_completion`
columns, which the OTLP receiver fills from OpenInference span attributes on
spans whose kind is `LLM`.

This extension therefore emits OpenInference attributes in addition to its own
names:

| Attribute | Set on | Value |
|-----------|--------|-------|
| `openinference.span.kind` | session, agent.prompt = `AGENT`; agent.turn = `LLM`; tool.* = `TOOL` | Span kind Phoenix indexes |
| `llm.model_name` | session + agent.turn | Model id (e.g. `deepseek-v4.1-flash:cloud`) |
| `llm.system` | session + agent.turn | Provider id (e.g. `ollama`) |
| `llm.token_count.prompt` | agent.turn | Prompt tokens, including cache reads/writes |
| `llm.token_count.completion` | agent.turn | Output tokens |
| `llm.token_count.total` | agent.turn | Prompt + completion |
| `llm.token_count.prompt_details.cache_read` / `.cache_write` | agent.turn | Cache breakdown |
| `llm.cost.total` | agent.turn | Cost reported by the provider |

Without those, every span is stored as `span_kind=UNKNOWN` with no token
columns, and Phoenix's Metrics, token charts, model grouping, and cost views
stay empty even though the custom `llm.usage.*` / `session.tokens.*`
attributes are present.

Prompt and response text is opt-in:

```bash
PI_OTEL_CAPTURE_CONTENT=true pi
```

That adds `input.value` / `output.value` (text/plain, truncated at 20k chars)
to each LLM span, which Phoenix shows in the span's message panes. Leave it
off when the agent runs behind a proxy that rejects credential placeholders in
request bodies: captured text becomes part of the OTLP export body, so an env
dump containing a placeholder would make `/v1/traces` fail the same way model
requests do.

## Metrics

Metrics are exported by default via OTLP. Set `OTEL_METRICS_EXPORTER=none` to disable them. Note that Phoenix ingests traces, not OTLP metrics (it answers `405 Method Not Allowed` on `/v1/metrics`); point `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` at a metrics backend (Prometheus/Mimir/Alloy, etc.) if you want the metrics.

| Metric | Type | Labels | Description |
|--------|------|--------|-------------|
| `pi.tokens.input` | Counter | — | Total input tokens consumed |
| `pi.tokens.output` | Counter | — | Total output tokens produced |
| `pi.tool.calls` | Counter | `tool.name` | Total tool invocations |
| `pi.tool.errors` | Counter | `tool.name` | Total failed tool invocations |
| `pi.tool.duration` | Histogram (ms) | `tool.name` | Tool execution time |
| `pi.turns` | Counter | — | Total LLM turns |
| `pi.prompts` | Counter | — | Total user prompts |
| `pi.session.duration` | Histogram (s) | — | Session duration |

These are OTLP **metrics** (`meter.createCounter`), separate from the span
attributes. Phoenix shows token counts, model grouping, and cost from the
spans (see [Arize Phoenix compatibility](#arize-phoenix-compatibility-openinference)),
not from these counters. Use `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` to send the
counters to Prometheus/Mimir/Alloy if you also want them as metrics.

## Account Identity

The extension automatically resolves user identity at startup and attaches it to all traces and metrics as OTEL resource attributes:

| Resource Attribute | Source | Description |
|-------------------|--------|-------------|
| `user.email` | `PI_OTEL_USER_EMAIL` or `git config user.email` | User email |
| `user.full_name` | `PI_OTEL_USER_NAME` or `git config user.name` | User display name |
| `user.name` | OS `userInfo().username` | OS username |
| `host.name` | OS `hostname()` | Machine hostname |

These propagate to every metric data point and trace span, enabling per-user filtering in Grafana/Tempo without high-cardinality metric labels.

## Trace Attributes

### Session span
| Attribute | Description |
|-----------|-------------|
| `session.id` | Session file path or "ephemeral" |
| `session.cwd` | Working directory |
| `session.turns` | Total turn count (seeded from the session file when resuming) |
| `session.prompts` | User prompts handled in this process |
| `session.tool_calls` | Total tool calls |
| `session.tokens.input` | Total input tokens, including cache reads and writes |
| `session.tokens.output` | Total output tokens |
| `session.tokens.total` | Input + output tokens |
| `session.cost.total` | Total cost reported by the provider, when available |
| `session.duration_s` | Seconds this process has been running the session |
| `session.seeded_from_file` | True when the counters were seeded from the session file |
| `session.process_id` | PID of the process that emitted the span |
| `session.snapshot` | On `session.stats` only: always true |
| `llm.model` | Current model (provider/id) |
| `user.email` | User email (from git config or env) |
| `user.name` | OS username |
| `user.full_name` | User display name (from git config or env) |
| `host.name` | Machine hostname |

### Turn span
| Attribute | Description |
|-----------|-------------|
| `turn.index` | Turn index within agent prompt |
| `turn.number` | Global turn number in session |
| `turn.tool_results` | Number of tool results |
| `llm.usage.input_tokens` | Tokens consumed (input, excluding cache) |
| `llm.usage.output_tokens` | Tokens produced (output) |
| `llm.usage.cache_read_tokens` | Tokens served from the provider cache |
| `llm.usage.cache_write_tokens` | Tokens written to the provider cache |
| `llm.usage.total_tokens` | Total tokens reported by the provider |
| `llm.usage.cost_total` | Cost reported by the provider, when available |

Usage is recorded on every finalized assistant message, so a turn that is
aborted or retried still contributes its tokens.

### Tool span
| Attribute | Description |
|-----------|-------------|
| `tool.name` | Tool name (bash, read, edit, write, etc.) |
| `tool.call_id` | Unique tool call ID |
| `tool.args_summary` | Brief summary of arguments (truncated) |
| `tool.is_error` | Whether execution failed |
| `tool.duration_ms` | Execution time in milliseconds |

## Configuration

| Environment Variable | Default | Description |
|---------------------|---------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | Base OTLP HTTP endpoint. `/v1/traces` and `/v1/metrics` are appended automatically unless per-signal endpoints are set. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | — | Explicit OTLP HTTP traces endpoint override |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | — | Explicit OTLP HTTP metrics endpoint override |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | OTLP/HTTP encoding: `http/protobuf` or `http/json` |
| `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` | — | Per-signal trace encoding override |
| `OTEL_METRICS_EXPORTER` | `otlp` | Set to `none` to disable metric export |
| `PI_OTEL_CAPTURE_CONTENT` | `false` | Set to `true` to add `input.value` / `output.value` to LLM spans |
| `OTEL_SERVICE_NAME` | `pi-coding-agent` | Service name in traces |
| `PI_OTEL_ENABLED` | `true` | Set to `false` to disable |
| `PI_OTEL_DEBUG` | `false` | Set to `true` to also log spans/metrics to console |
| `OTEL_METRIC_EXPORT_INTERVAL` | `10000` | Metric export interval in ms |
| `PI_OTEL_USER_EMAIL` | `git config user.email` | Override user email |
| `PI_OTEL_USER_NAME` | `git config user.name` | Override user display name |

## Grafana Dashboard

A pre-built Grafana dashboard is included in [`pi-otel-telemetry.json`](pi-otel-telemetry.json). Import it into your Grafana instance to visualize pi session traces, token usage, tool call metrics, and more.

![Grafana Dashboard](docs/screenshot.png)

To import: **Grafana → Dashboards → Import → Upload JSON file** → select `pi-otel-telemetry.json`.

## Quick Start

### With Jaeger (local)

```bash
# Start Jaeger with OTLP support
docker run -d --name jaeger \
  -p 16686:16686 \
  -p 4318:4318 \
  jaegertracing/jaeger:2 \
  --set receivers.otlp.protocols.http.endpoint=0.0.0.0:4318

# Start pi (extension auto-discovered from ~/.pi/agent/extensions/)
pi

# Open Jaeger UI
open http://localhost:16686
```

### With Arize Phoenix

Phoenix' OTLP HTTP endpoint only accepts protobuf, which is the default:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006 \
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <phoenix-api-key>,x-project-name=<project>" \
pi
```

Use `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` only for collectors that accept OTLP/JSON.

### With Grafana Tempo / Alloy

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo:4318 pi
```

If your collector exposes OTLP HTTP on a non-default port, point the base endpoint at that port:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://alloy.it-expert.com.ua:14318 pi
```

If traces and metrics need different destinations, use per-signal overrides:

```bash
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://alloy.it-expert.com.ua:14318/v1/traces \
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://alloy.it-expert.com.ua:14318/v1/metrics \
pi
```

### Debug mode (console output)

```bash
PI_OTEL_DEBUG=true pi
```

### Disable

```bash
PI_OTEL_ENABLED=false pi
```

## Installation

Install with:

```bash
pi install git:github.com/mprokopov/pi-otel-telemetry
```

The package is loaded by pi from `~/.pi/agent/git/github.com/mprokopov/pi-otel-telemetry`.

To reinstall dependencies manually:

```bash
cd ~/.pi/agent/git/github.com/mprokopov/pi-otel-telemetry
npm install
```
