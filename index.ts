/**
 * Pi OTEL Telemetry Extension
 *
 * Exports OpenTelemetry traces AND metrics for pi coding agent sessions.
 *
 * Configuration via environment variables:
 *   OTEL_EXPORTER_OTLP_ENDPOINT         - Base OTLP HTTP endpoint (default: http://localhost:4318)
 *   OTEL_EXPORTER_OTLP_TRACES_ENDPOINT  - Trace endpoint override
 *   OTEL_EXPORTER_OTLP_METRICS_ENDPOINT - Metrics endpoint override
 *   OTEL_EXPORTER_OTLP_PROTOCOL         - OTLP/HTTP encoding: http/protobuf (default) or http/json
 *   OTEL_EXPORTER_OTLP_TRACES_PROTOCOL  - Per-signal trace encoding override
 *   OTEL_METRICS_EXPORTER               - "otlp" enables metric export (default: otlp)
 *   OTEL_SERVICE_NAME                   - Service name (default: pi-coding-agent)
 *   PI_OTEL_ENABLED                     - Enable/disable (default: true)
 *   PI_OTEL_DEBUG                       - Log spans to console (default: false)
 *   PI_OTEL_USER_EMAIL                  - Override user email (default: git config user.email)
 *   PI_OTEL_USER_NAME                   - Override user name (default: git config user.name)
 *
 * Traces:
 *   session (root span)
 *   └── agent.prompt (per user prompt)
 *       └── agent.turn (per LLM turn)
 *           ├── tool.{name} (per tool call)
 *           └── llm.request (LLM API call)
 *
 * Metrics:
 *   pi.tokens.input        - counter, total input tokens
 *   pi.tokens.output       - counter, total output tokens
 *   pi.tool.calls          - counter, tool invocations (by tool.name)
 *   pi.tool.errors         - counter, failed tool invocations (by tool.name)
 *   pi.tool.duration       - histogram, tool execution time in ms (by tool.name)
 *   pi.turns               - counter, LLM turns
 *   pi.prompts             - counter, user prompts (agent starts)
 *   pi.session.duration    - histogram, session duration in seconds
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

import { execSync } from "child_process";
import { hostname, userInfo } from "os";
import { readFileSync } from "node:fs";
import { trace, context, SpanStatusCode, type Span, type Tracer } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  type ReadableSpan,
  type SpanExporter,
} from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter as OTLPTraceExporterHttp } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPTraceExporter as OTLPTraceExporterProto } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  ConsoleMetricExporter,
} from "@opentelemetry/sdk-metrics";
import { Resource } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

export default function (pi: ExtensionAPI) {
  const enabled = process.env.PI_OTEL_ENABLED !== "false";
  if (!enabled) return;

  const debug = process.env.PI_OTEL_DEBUG === "true";
  // Off by default: prompt and response text is sensitive and can be large.
  // Phoenix reads input.value/output.value for the span's message panes.
  const captureContent = process.env.PI_OTEL_CAPTURE_CONTENT === "true";
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://localhost:4318";
  const tracesEndpoint = resolveOtlpHttpEndpoint(
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || endpoint,
    "traces"
  );
  const serviceName = process.env.OTEL_SERVICE_NAME || "pi-coding-agent";
  const traceProtocol =
    process.env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ||
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL ||
    "http/protobuf";
  const metricsExporter = (process.env.OTEL_METRICS_EXPORTER || "otlp").trim().toLowerCase();
  const metricInterval = parseInt(process.env.OTEL_METRIC_EXPORT_INTERVAL || "10000", 10);
  const metricsEndpoint = resolveOtlpHttpEndpoint(
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT || endpoint,
    "metrics"
  );

  // --- Resolve account identity ---
  const account = resolveAccount();

  // --- Resource setup (shared by traces & metrics) ---
  const resourceAttrs: Record<string, string> = {
    [ATTR_SERVICE_NAME]: serviceName,
    [ATTR_SERVICE_VERSION]: "1.0.0",
    "pi.extension": "otel-telemetry",
    "host.name": account.hostname,
    "user.name": account.userName,
  };
  if (account.email) resourceAttrs["user.email"] = account.email;
  if (account.gitName) resourceAttrs["user.full_name"] = account.gitName;

  const envAttrs = process.env.OTEL_RESOURCE_ATTRIBUTES;
  if (envAttrs) {
    for (const pair of envAttrs.split(",")) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        resourceAttrs[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
    }
  }

  const resource = new Resource(resourceAttrs);

  // --- Common metric attributes (promoted to Prometheus labels) ---
  // Resource attributes are NOT auto-promoted by Mimir except service.name → job.
  // To filter by user/machine in Grafana, we pass these as metric-level attributes.
  const commonMetricAttrs: Record<string, string> = {};
  if (resourceAttrs["user.name"]) {
    commonMetricAttrs["user.name"] = resourceAttrs["user.name"];
  }
  if (resourceAttrs["environment"]) {
    commonMetricAttrs["environment"] = resourceAttrs["environment"];
  }
  commonMetricAttrs["host.name"] = hostname();

  // --- Trace provider ---
  const traceProvider = new NodeTracerProvider({ resource });

  const traceExporter = new RetryingSpanExporter(
    usesJsonTraceProtocol(traceProtocol)
      ? new OTLPTraceExporterHttp({ url: tracesEndpoint, keepAlive: false })
      : new OTLPTraceExporterProto({ url: tracesEndpoint, keepAlive: false })
  );

  // Export often so shutdown only has to flush a small batch, and do not
  // reuse idle sockets: the OpenShell egress proxy may close them while pi
  // is idle, which otherwise makes the final flush fail with "socket hang up".
  traceProvider.addSpanProcessor(
    new BatchSpanProcessor(traceExporter, { scheduledDelayMillis: 1000 })
  );
  if (debug) {
    traceProvider.addSpanProcessor(new BatchSpanProcessor(new ConsoleSpanExporter()));
  }
  // Don't use traceProvider.register() — it sets the global provider which
  // can only be done once per process. On /reload the extension re-runs but
  // the global is already set, so the new provider's spans wouldn't export.
  // Instead, get the tracer directly from this provider instance.
  const tracer: Tracer = traceProvider.getTracer("pi-otel-extension", "1.0.0");

  // --- Metric provider ---
  const readers: PeriodicExportingMetricReader[] = [];

  if (metricsExporter === "otlp") {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: metricsEndpoint, keepAlive: false }),
        exportIntervalMillis: metricInterval,
      })
    );
  }

  if (debug) {
    const debugReader = new PeriodicExportingMetricReader({
      exporter: new ConsoleMetricExporter(),
      exportIntervalMillis: metricInterval,
    });
    readers.push(debugReader);
  }

  const meterProvider = new MeterProvider({ resource, readers });
  const meter = meterProvider.getMeter("pi-otel-extension", "1.0.0");

  // --- Metrics ---
  const tokensInputCounter = meter.createCounter("pi.tokens.input", {
    description: "Total input tokens consumed",
    unit: "tokens",
  });
  const tokensOutputCounter = meter.createCounter("pi.tokens.output", {
    description: "Total output tokens produced",
    unit: "tokens",
  });
  const toolCallsCounter = meter.createCounter("pi.tool.calls", {
    description: "Total tool invocations",
  });
  const toolErrorsCounter = meter.createCounter("pi.tool.errors", {
    description: "Total failed tool invocations",
  });
  const toolDurationHistogram = meter.createHistogram("pi.tool.duration", {
    description: "Tool execution duration",
    unit: "ms",
  });
  const turnsCounter = meter.createCounter("pi.turns", {
    description: "Total LLM turns",
  });
  const promptsCounter = meter.createCounter("pi.prompts", {
    description: "Total user prompts (agent starts)",
  });
  const sessionDurationHistogram = meter.createHistogram("pi.session.duration", {
    description: "Session duration",
    unit: "s",
  });

  // --- Span tracking ---
  let sessionSpan: Span | undefined;
  let sessionCtx = context.active();
  let agentSpan: Span | undefined;
  let agentCtx = context.active();
  let turnSpan: Span | undefined;
  let turnCtx = context.active();
  const toolSpans = new Map<string, { span: Span; ctx: typeof agentCtx; startTime: number }>();

  let turnCount = 0;
  let promptCount = 0;
  let totalToolCalls = 0;
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let totalCost = 0;
  let sessionStartTime = 0;
  let sessionId = "ephemeral";
  let currentModel = "";
  let modelName = "";
  let modelSystem = "";
  let seededFromFile = false;

  const rememberModel = (model: { provider?: string; id?: string } | undefined): void => {
    if (!model) return;
    currentModel = model.provider && model.id ? `${model.provider}/${model.id}` : currentModel;
    if (model.id) modelName = model.id;
    if (model.provider) modelSystem = model.provider;
  };

  // Running totals, used for the session span and for the per-run snapshots.
  // `session.tokens.input` includes cache reads and writes, matching the
  // `llm.usage.*` accounting on turn spans.
  const sessionStats = (): Record<string, number | string | boolean> => ({
    "session.id": sessionId,
    "session.turns": turnCount,
    "session.prompts": promptCount,
    "session.tool_calls": totalToolCalls,
    "session.tokens.input": totalTokensIn,
    "session.tokens.output": totalTokensOut,
    "session.tokens.total": totalTokensIn + totalTokensOut,
    "session.cost.total": Number(totalCost.toFixed(6)),
    "session.duration_s":
      sessionStartTime > 0 ? Math.round((Date.now() - sessionStartTime) / 100) / 10 : 0,
    "session.seeded_from_file": seededFromFile,
    "session.process_id": process.pid,
    ...(currentModel ? { "llm.model": currentModel } : {}),
    ...(modelName ? { "llm.model_name": modelName } : {}),
    ...(modelSystem ? { "llm.system": modelSystem } : {}),
  });

  const updateSessionSpan = (): void => {
    if (!sessionSpan) return;
    for (const [key, value] of Object.entries(sessionStats())) {
      sessionSpan.setAttribute(key, value);
    }
  };

  // --- Session lifecycle ---
  pi.on("session_start", async (_event, ctx) => {
    sessionStartTime = Date.now();
    sessionId = ctx.sessionManager.getSessionFile() ?? "ephemeral";
    // model_select does not fire when a session is restored, so read the
    // active model here to initialize model-dependent state.
    rememberModel(ctx.model);
    turnCount = 0;
    promptCount = 0;
    totalToolCalls = 0;
    totalTokensIn = 0;
    totalTokensOut = 0;
    totalCost = 0;

    // A resumed session, a /reload, or a resumed sandbox starts a new process
    // with an existing transcript. Seed the counters from the persisted
    // assistant messages so the session span describes the whole session
    // instead of only the turns this process happened to see.
    const seeded = readSessionTotals(sessionId);
    seededFromFile = seeded !== undefined;
    if (seeded) {
      turnCount = seeded.turns;
      totalToolCalls = seeded.toolCalls;
      totalTokensIn = seeded.tokensIn;
      totalTokensOut = seeded.tokensOut;
      totalCost = seeded.cost;
    }

    sessionSpan = tracer.startSpan("session", {
      attributes: {
        "session.cwd": ctx.cwd,
        "user.email": account.email,
        "user.name": account.userName,
        "user.full_name": account.gitName,
        "host.name": account.hostname,
        // OpenInference: makes the span visible as an agent run in Phoenix.
        "openinference.span.kind": "AGENT",
        ...sessionStats(),
      },
    });
    sessionCtx = trace.setSpan(context.active(), sessionSpan);

    if (debug) {
      ctx.ui.setStatus("otel", ctx.ui.theme.fg("dim", "📡 OTEL active"));
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // Record session duration metric
    if (sessionStartTime > 0) {
      const durationSec = (Date.now() - sessionStartTime) / 1000;
      sessionDurationHistogram.record(durationSec, commonMetricAttrs);
    }

    if (sessionSpan) {
      updateSessionSpan();
      sessionSpan.setStatus({ code: SpanStatusCode.OK });
      sessionSpan.end();
      sessionSpan = undefined;
    }

    // Flush all pending data before exit. Export failures should not break pi.
    for (const [label, op] of [
      ["metrics forceFlush", () => meterProvider.forceFlush()],
      ["traces forceFlush", () => traceProvider.forceFlush()],
      ["metrics shutdown", () => meterProvider.shutdown()],
      ["traces shutdown", () => traceProvider.shutdown()],
    ] as const) {
      try {
        await op();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (debug) {
          ctx.ui.notify(`OTEL ${label} failed: ${message}`, "warning");
        } else {
          console.error(`[pi-otel-telemetry] ${label} failed: ${message}`);
        }
      }
    }
  });

  // --- Agent (per user prompt) ---
  pi.on("agent_start", async (_event, _ctx) => {
    promptCount++;
    promptsCounter.add(1, commonMetricAttrs);

    agentSpan = tracer.startSpan(
      "agent.prompt",
      {
        attributes: {
          "agent.turn_count": 0,
          "openinference.span.kind": "AGENT",
        },
      },
      sessionCtx
    );
    agentCtx = trace.setSpan(sessionCtx, agentSpan);
  });

  pi.on("agent_end", async (event) => {
    if (agentSpan) {
      agentSpan.setAttribute("agent.messages_count", event.messages?.length ?? 0);
      agentSpan.setStatus({ code: SpanStatusCode.OK });
      agentSpan.end();
      agentSpan = undefined;
    }
  });

  // --- Token usage ---
  // Count usage on message_end, not turn_end: an aborted, failed, or retried
  // turn may never reach turn_end, but every finalized assistant message
  // carries its usage. Each message is counted exactly once.
  pi.on("message_end", async (event) => {
    const msg = event.message as any;

    // Capture on the active turn span: the user message is finalized after
    // turn_start, so attaching there keeps input and output on the same span.
    if (captureContent && turnSpan) {
      const text = messageText(msg);
      if (text && msg?.role === "user") {
        turnSpan.setAttribute("input.value", truncate(text, 20_000));
        turnSpan.setAttribute("input.mime_type", "text/plain");
      } else if (text && msg?.role === "assistant") {
        turnSpan.setAttribute("output.value", truncate(text, 20_000));
        turnSpan.setAttribute("output.mime_type", "text/plain");
      }
    }

    if (msg?.role !== "assistant" || !msg.usage) return;

    const inputTokens = msg.usage.input ?? 0;
    const outputTokens = msg.usage.output ?? 0;
    const cacheRead = msg.usage.cacheRead ?? 0;
    const cacheWrite = msg.usage.cacheWrite ?? 0;
    const promptTokens = inputTokens + cacheRead + cacheWrite;
    const cost = msg.usage.cost?.total ?? 0;
    totalTokensIn += promptTokens;
    totalTokensOut += outputTokens;
    totalCost += cost;

    // OpenInference attribute names. Phoenix reads these at ingest to fill its
    // llm_token_count_* columns, which is what the project Metrics tab
    // aggregates; it ignores OTLP metrics and the custom llm.usage.* names.
    if (turnSpan) {
      turnSpan.setAttribute("llm.token_count.prompt", promptTokens);
      turnSpan.setAttribute("llm.token_count.completion", outputTokens);
      turnSpan.setAttribute("llm.token_count.total", promptTokens + outputTokens);
      turnSpan.setAttribute("llm.token_count.prompt_details.cache_read", cacheRead);
      turnSpan.setAttribute("llm.token_count.prompt_details.cache_write", cacheWrite);
      turnSpan.setAttribute("llm.cost.total", cost);
    }

    // Record token metrics (no model label to avoid series fragmentation)
    tokensInputCounter.add(promptTokens, commonMetricAttrs);
    tokensOutputCounter.add(outputTokens, commonMetricAttrs);
    updateSessionSpan();
  });

  // --- Turn (per LLM call + tool execution) ---
  pi.on("turn_start", async (event, ctx) => {
    turnCount++;
    turnsCounter.add(1, commonMetricAttrs);
    rememberModel(ctx.model);

    turnSpan = tracer.startSpan(
      "agent.turn",
      {
        attributes: {
          "turn.index": event.turnIndex,
          "turn.number": turnCount,
          // OpenInference: this is an LLM call, so Phoenix counts its tokens.
          "openinference.span.kind": "LLM",
          ...(modelName ? { "llm.model_name": modelName } : {}),
          ...(modelSystem ? { "llm.system": modelSystem } : {}),
        },
      },
      agentCtx
    );
    turnCtx = trace.setSpan(agentCtx, turnSpan);
  });

  pi.on("turn_end", async (event) => {
    if (turnSpan) {
      const toolResultCount = event.toolResults?.length ?? 0;
      turnSpan.setAttribute("turn.tool_results", toolResultCount);

      // Extract token usage from the assistant message
      // AssistantMessage has .usage with { input, output, cacheRead, cacheWrite, totalTokens }
      const msg = event.message as any;


      if (msg?.role === "assistant" && msg?.usage) {
        const inputTokens = msg.usage.input ?? 0;
        const outputTokens = msg.usage.output ?? 0;
        const cacheRead = msg.usage.cacheRead ?? 0;
        const cacheWrite = msg.usage.cacheWrite ?? 0;
        turnSpan.setAttribute("llm.usage.input_tokens", inputTokens);
        turnSpan.setAttribute("llm.usage.output_tokens", outputTokens);
        turnSpan.setAttribute("llm.usage.cache_read_tokens", cacheRead);
        turnSpan.setAttribute("llm.usage.cache_write_tokens", cacheWrite);
        turnSpan.setAttribute("llm.usage.total_tokens", msg.usage.totalTokens ?? 0);
        turnSpan.setAttribute("llm.usage.cost_total", msg.usage.cost?.total ?? 0);
      }

      turnSpan.setStatus({ code: SpanStatusCode.OK });
      turnSpan.end();
      turnSpan = undefined;
    }
  });

  // --- Tool execution ---
  pi.on("tool_execution_start", async (event) => {
    totalToolCalls++;
    toolCallsCounter.add(1, { "tool.name": event.toolName, ...commonMetricAttrs });

    const span = tracer.startSpan(
      `tool.${event.toolName}`,
      {
        attributes: {
          "tool.name": event.toolName,
          "tool.call_id": event.toolCallId,
          "tool.args_summary": summarizeArgs(event.toolName, event.args),
          "openinference.span.kind": "TOOL",
        },
      },
      turnCtx
    );
    const spanCtx = trace.setSpan(turnCtx, span);
    toolSpans.set(event.toolCallId, { span, ctx: spanCtx, startTime: Date.now() });
  });

  pi.on("tool_execution_end", async (event) => {
    const entry = toolSpans.get(event.toolCallId);
    if (entry) {
      const durationMs = Date.now() - entry.startTime;
      const attrs = { "tool.name": event.toolName, ...commonMetricAttrs };

      // Record tool duration metric
      toolDurationHistogram.record(durationMs, attrs);

      if (event.isError) {
        toolErrorsCounter.add(1, attrs);
        entry.span.setStatus({
          code: SpanStatusCode.ERROR,
          message: "Tool execution failed",
        });
      } else {
        entry.span.setStatus({ code: SpanStatusCode.OK });
      }

      entry.span.setAttribute("tool.is_error", event.isError ?? false);
      entry.span.setAttribute("tool.duration_ms", durationMs);
      entry.span.end();
      toolSpans.delete(event.toolCallId);
    }
  });

  // --- Model selection ---
  pi.on("model_select", async (event) => {
    rememberModel(event.model);

    if (sessionSpan) {
      sessionSpan.setAttribute("llm.model", currentModel);
      if (modelName) sessionSpan.setAttribute("llm.model_name", modelName);
      if (modelSystem) sessionSpan.setAttribute("llm.system", modelSystem);

      if (event.previousModel) {
        const prevId = `${event.previousModel.provider}/${event.previousModel.id}`;
        sessionSpan.addEvent("model.changed", {
          "model.previous": prevId,
          "model.current": currentModel,
          "model.source": event.source,
        });
      }
    }
  });

  // --- Compaction ---
  pi.on("session_compact", async (event) => {
    if (sessionSpan) {
      sessionSpan.addEvent("session.compacted", {
        "compaction.from_extension": event.fromExtension ?? false,
      });
    }
  });

  // --- Provider request (for timing LLM calls) ---
  pi.on("before_provider_request", (event) => {
    if (turnSpan) {
      turnSpan.addEvent("llm.request", {
        "llm.payload_size": JSON.stringify(event.payload).length,
      });
    }
  });

  // --- Session snapshot ---
  // The session span only exports when the process exits, and a sandbox that
  // is killed (or left running) never ends it. Emit a short span with the
  // running totals at every settled boundary and push it out right away, so
  // Phoenix sees session.tokens.* while the session is still going.
  pi.on("agent_settled", async () => {
    if (!sessionSpan) return;
    updateSessionSpan();
    const snapshot = tracer.startSpan(
      "session.stats",
      { attributes: { ...sessionStats(), "session.snapshot": true } },
      sessionCtx
    );
    snapshot.setStatus({ code: SpanStatusCode.OK });
    snapshot.end();
    void traceProvider.forceFlush().catch((error: unknown) => {
      if (debug) {
        console.error(`[pi-otel-telemetry] snapshot flush failed: ${String(error)}`);
      }
    });
  });
}

interface SessionTotals {
  turns: number;
  toolCalls: number;
  tokensIn: number;
  tokensOut: number;
  cost: number;
}

/**
 * Sum assistant-message usage already persisted in a session file.
 *
 * Pi appends one JSON record per line. Reads tolerate malformed or partial
 * records (a session file may end mid-write) and return undefined for
 * ephemeral or unreadable sessions.
 */
function readSessionTotals(file: string): SessionTotals | undefined {
  if (!file || file === "ephemeral") return undefined;

  let source: string;
  try {
    source = readFileSync(file, "utf-8");
  } catch {
    return undefined;
  }

  const totals: SessionTotals = { turns: 0, toolCalls: 0, tokensIn: 0, tokensOut: 0, cost: 0 };

  for (const line of source.split("\n")) {
    if (!line.trim()) continue;
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== "message") continue;
    const message = record.message;
    if (message?.role !== "assistant") continue;

    totals.turns++;
    if (Array.isArray(message.content)) {
      totals.toolCalls += message.content.filter((part: any) => part?.type === "toolCall").length;
    }
    if (message.usage) {
      totals.tokensIn +=
        (message.usage.input ?? 0) +
        (message.usage.cacheRead ?? 0) +
        (message.usage.cacheWrite ?? 0);
      totals.tokensOut += message.usage.output ?? 0;
      totals.cost += message.usage.cost?.total ?? 0;
    }
  }

  return totals.turns > 0 || totals.toolCalls > 0 ? totals : undefined;
}

/**
 * Create a brief summary of tool arguments for span attributes.
 * Avoids dumping large content into traces.
 */
function summarizeArgs(toolName: string, args: any): string {
  if (!args) return "";

  switch (toolName) {
    case "bash":
      return truncate(args.command ?? "", 200);
    case "read":
      return args.path ?? "";
    case "write":
      return args.path ?? "";
    case "edit":
      return args.path ?? "";
    default:
      try {
        return truncate(JSON.stringify(args), 200);
      } catch {
        return "[unserializable]";
      }
  }
}

function truncate(str: string, maxLen: number): string {
  return str.length > maxLen ? str.slice(0, maxLen) + "…" : str;
}

/** Concatenate the text parts of a message, ignoring tool calls and images. */
function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

/**
 * Resolve account identity from env vars, git config, and OS.
 * Priority: env vars > git config > OS defaults.
 */
function resolveAccount(): {
  email: string;
  gitName: string;
  userName: string;
  hostname: string;
} {
  const email = process.env.PI_OTEL_USER_EMAIL || gitConfig("user.email") || "";
  const gitName = process.env.PI_OTEL_USER_NAME || gitConfig("user.name") || "";
  const userName = userInfo().username;
  const host = hostname();

  return { email, gitName, userName, hostname: host };
}

function gitConfig(key: string): string {
  try {
    return execSync(`git config --global ${key}`, { encoding: "utf-8", timeout: 2000 }).trim();
  } catch {
    return "";
  }
}

function resolveOtlpHttpEndpoint(endpoint: string, signal: "traces" | "metrics"): string {
  const trimmed = endpoint.replace(/\/+$/, "");
  if (trimmed.endsWith(`/v1/${signal}`)) return trimmed;
  if (trimmed.endsWith("/v1/traces") || trimmed.endsWith("/v1/metrics")) return trimmed;
  return `${trimmed}/v1/${signal}`;
}

/**
 * This extension only speaks OTLP/HTTP. `http/json` selects the JSON exporter;
 * everything else, including the OTLP default `http/protobuf`, uses protobuf.
 * `grpc` is not supported and falls back to protobuf over HTTP.
 */
function usesJsonTraceProtocol(protocol: string): boolean {
  const normalized = protocol.trim().toLowerCase();
  return normalized === "http/json" || normalized === "json";
}

type ExportCallback = Parameters<SpanExporter["export"]>[1];

// ExportResultCode.SUCCESS from @opentelemetry/core; kept local to avoid
// mixing the trace SDK's core 1.x with the top-level core 2.x.
const EXPORT_RESULT_SUCCESS = 0;

/**
 * The OTLP exporter treats an HTTP "socket hang up" as non-retryable when the
 * error has no code, which is common when an egress proxy closes a connection
 * during shutdown. Retry those network failures once on a fresh connection.
 */
class RetryingSpanExporter implements SpanExporter {
  private readonly exporter: SpanExporter;
  private readonly retries: number;
  private readonly delayMs: number;

  constructor(exporter: SpanExporter, retries = 1, delayMs = 100) {
    this.exporter = exporter;
    this.retries = retries;
    this.delayMs = delayMs;
  }

  export(spans: ReadableSpan[], resultCallback: ExportCallback): void {
    let attempt = 0;
    const run = () => {
      this.exporter.export(spans, (result) => {
        if (
          result.code === EXPORT_RESULT_SUCCESS ||
          attempt >= this.retries ||
          !isRetryableExportError(result.error)
        ) {
          resultCallback(result);
          return;
        }
        attempt++;
        setTimeout(run, this.delayMs);
      });
    };
    run();
  }

  shutdown(): Promise<void> {
    return this.exporter.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.exporter.forceFlush?.() ?? Promise.resolve();
  }
}

function isRetryableExportError(error: Error | undefined): boolean {
  if (!error) return false;
  if (error.message.toLowerCase().includes("socket hang up")) return true;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT";
}
