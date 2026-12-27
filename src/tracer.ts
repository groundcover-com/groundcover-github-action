import * as core from "@actions/core";
import { credentials, Metadata } from "@grpc/grpc-js";
import {
  type Attributes,
  type Context,
  context,
  diag,
  DiagLogLevel,
  logs,
  ROOT_CONTEXT,
  trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter as GrpcOTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPLogExporter as ProtoOTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPTraceExporter as GrpcOTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { OTLPTraceExporter as ProtoOTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { defaultResource, type Resource, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, type LogRecordExporter, LoggerProvider } from "@opentelemetry/sdk-logs";
import {
  TracerProvider,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  type IdGenerator,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { ATTR_TELEMETRY_SDK_NAME } from "@opentelemetry/semantic-conventions";
import { spanIds } from "./trace/span-ids";

const OTEL_CONSOLE_ONLY = process.env["OTEL_CONSOLE_ONLY"] === "true";
const OTEL_ID_SEED = Number.parseInt(process.env["OTEL_ID_SEED"] ?? "0", 10);

/** Records queued before the final flush; past this the SDK silently drops them. */
const MAX_QUEUE_SIZE = 65_536;
const assignmentRegex = /=(.*)/s;

function stringToRecord(s: string): Record<string, string> {
  const record: Record<string, string> = {};

  for (const pair of s.split(",")) {
    const parts = pair.split(assignmentRegex);
    const key = parts[0];
    const value = parts[1];
    if (key && value) {
      record[key.trim()] = value.trim();
    }
  }
  return record;
}

function isHttpEndpoint(endpoint: string): boolean {
  return endpoint.startsWith("https://") || endpoint.startsWith("http://");
}

function extractParentContext(traceparent: string | undefined): Context {
  if (!traceparent) {
    return ROOT_CONTEXT;
  }

  const TRACEPARENT_REGEX = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
  if (!TRACEPARENT_REGEX.test(traceparent)) {
    core.warning(`Invalid traceparent format: "${traceparent}". Creating new root trace.`);
    return ROOT_CONTEXT;
  }

  const propagator = new W3CTraceContextPropagator();
  const carrier: Record<string, string> = { traceparent };
  return propagator.extract(ROOT_CONTEXT, carrier, {
    get: (c: Record<string, string>, key: string) => c[key],
    keys: (c: Record<string, string>) => Object.keys(c),
  });
}

/** groundcover shows this action's traces and logs with this source. */
const SOURCE = "ci";

/**
 * The attributes groundcover reads a span's or log record's source from, in its order: the first
 * one set wins, so any of the others would hide our source.
 */
const SOURCE_ATTRIBUTES = [ATTR_TELEMETRY_SDK_NAME, "gc_source_type", "source_type", "source"];

/**
 * The default resource (service.name, SDK language and version) plus ours, with source=ci and
 * none of the other source attributes: not the SDK's telemetry.sdk.name, nor any the caller passes.
 */
function buildResource(attributes: Attributes): Resource {
  const merged = Object.entries({ ...defaultResource().attributes, ...attributes }).filter(
    ([key]) => !SOURCE_ATTRIBUTES.includes(key),
  );
  return resourceFromAttributes({ ...Object.fromEntries(merged), source: SOURCE });
}

function buildSignalUrl(baseEndpoint: string, signalPath: string): string {
  if (!isHttpEndpoint(baseEndpoint)) {
    return baseEndpoint;
  }
  const trimmedBase = baseEndpoint.replace(/\/+$/, "");
  if (trimmedBase.endsWith(`/${signalPath}`)) {
    return trimmedBase;
  }
  const normalizedBase = trimmedBase.replace(/\/v1\/(?:traces|logs)$/, "");
  return `${normalizedBase}/${signalPath}`;
}

function createLoggerProvider(endpoint: string, headers: string, attributes: Attributes): LoggerProvider {
  let exporter: LogRecordExporter | undefined;

  if (!OTEL_CONSOLE_ONLY) {
    const logsEndpoint = buildSignalUrl(endpoint, "v1/logs");
    if (isHttpEndpoint(logsEndpoint)) {
      exporter = new ProtoOTLPLogExporter({
        url: logsEndpoint,
        headers: stringToRecord(headers),
      });
    } else {
      exporter = new GrpcOTLPLogExporter({
        url: logsEndpoint,
        credentials: credentials.createSsl(),
        metadata: Metadata.fromHttp2Headers(stringToRecord(headers)),
      });
    }
  }

  const resource = buildResource(attributes);
  const config: Record<string, unknown> = { resource };
  if (exporter) {
    // Like spans, every record is queued before the final flush, and the default queue (2048)
    // silently drops the rest. The flush sends batches one at a time, so no concurrency limit.
    config["processors"] = [new BatchLogRecordProcessor({ exporter, maxQueueSize: MAX_QUEUE_SIZE })];
  }
  const provider = new LoggerProvider(config);

  logs.setGlobalLoggerProvider(provider);
  return provider;
}

function formatDiagArg(arg: unknown): string {
  if (arg instanceof Error) {
    return arg.stack ?? arg.message;
  }
  if (typeof arg === "string") {
    return arg;
  }
  return JSON.stringify(arg, Object.getOwnPropertyNames(arg ?? {}));
}

/** Surface OTEL SDK errors (e.g. dropped export batches) legibly in the action log. */
function enableDiagLogging(): void {
  const log = (message: string, args: unknown[]): string => `OTEL: ${[message, ...args.map(formatDiagArg)].join(" ")}`;
  diag.setLogger(
    {
      error: (message, ...args) => {
        core.warning(log(message, args));
      },
      warn: (message, ...args) => {
        core.warning(log(message, args));
      },
      info: () => undefined,
      debug: () => undefined,
      verbose: () => undefined,
    },
    DiagLogLevel.WARN,
  );
}

function createTracerProvider(endpoint: string, headers: string, attributes: Attributes): TracerProvider {
  enableDiagLogging();
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);

  let exporter: SpanExporter = new ConsoleSpanExporter();

  if (!OTEL_CONSOLE_ONLY) {
    if (isHttpEndpoint(endpoint)) {
      exporter = new ProtoOTLPTraceExporter({
        url: buildSignalUrl(endpoint, "v1/traces"),
        headers: stringToRecord(headers),
        // forceFlush fires every pending batch at once, and the exporter
        // REJECTS (not queues) exports beyond concurrencyLimit — silently.
        // Keep the ceiling above the worst-case batch count implied by the
        // span processor config below (65536 / 2048 = 32 batches).
        concurrencyLimit: 64,
      });
    } else {
      exporter = new GrpcOTLPTraceExporter({
        url: endpoint,
        credentials: credentials.createSsl(),
        metadata: Metadata.fromHttp2Headers(stringToRecord(headers)),
      });
    }
  }

  const resource = buildResource(attributes);

  const provider = new TracerProvider({
    resource,
    // The whole run's spans are created in one synchronous burst before the
    // final flush; the default queue (2048) silently drops everything past it
    // on runs with thousands of test-case spans. Bigger batches keep the
    // flush-time batch count under the exporter's concurrencyLimit above.
    spanProcessors: [new BatchSpanProcessor({ exporter, maxQueueSize: MAX_QUEUE_SIZE, maxExportBatchSize: 2048 })],
    idGenerator: OTEL_ID_SEED ? new DeterministicIdGenerator(OTEL_ID_SEED) : spanIds,
  });

  trace.setGlobalTracerProvider(provider);
  return provider;
}

// Copied from xorshift32amx: https://github.com/bryc/code/blob/master/jshash/PRNGs.md#xorshift
function createRandomWithSeed(seed: number): (max: number) => number {
  let a = seed;
  return function getRandomInt(max: number): number {
    let t = Math.imul(a, 1_597_334_677);
    t = (t >>> 24) | ((t >>> 8) & 65_280) | ((t << 8) & 16_711_680) | (t << 24);
    a ^= a << 13;
    a ^= a >>> 17;
    a ^= a << 5;
    const res = ((a + t) >>> 0) / 4_294_967_296;

    return Math.floor(res * max);
  };
}

/**
 * A deterministic id generator for testing purposes.
 * Uses a seeded PRNG to produce stable trace/span IDs across test runs.
 */
class DeterministicIdGenerator implements IdGenerator {
  readonly characters = "0123456789abcdef";
  getRandomInt: (max: number) => number;

  constructor(seed: number) {
    this.getRandomInt = createRandomWithSeed(seed);
  }

  generateTraceId(): string {
    return this.generateId(32);
  }

  generateSpanId(): string {
    return this.generateId(16);
  }

  private generateId(length: number): string {
    let id = "";

    for (let i = 0; i < length; i++) {
      const idx = this.getRandomInt(this.characters.length);
      id += this.characters.charAt(idx);
    }
    return id;
  }
}

export {
  MAX_QUEUE_SIZE,
  SOURCE_ATTRIBUTES,
  stringToRecord,
  createTracerProvider,
  createLoggerProvider,
  buildSignalUrl,
  extractParentContext,
};
