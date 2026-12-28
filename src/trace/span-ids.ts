import { createHash, randomBytes } from "node:crypto";
import { type Context, type Span, type SpanOptions, trace, TraceFlags, type Tracer } from "@opentelemetry/api";
import type { IdGenerator } from "@opentelemetry/sdk-trace";

/**
 * groundcover's GitHub App webhook derives the same ids from the same numbers, so its spans and this
 * action's tests and logs form one trace. Changing a formula here breaks that.
 */
function sharedId(hexLength: number, ...parts: (string | number)[]): string {
  return createHash("sha256")
    .update(["github", ...parts].join(":"))
    .digest("hex")
    .slice(0, hexLength);
}

interface RunIdentity {
  id: number;
  run_attempt?: number;
  repository: { id: number };
}

function runParts(run: RunIdentity): number[] {
  return [run.repository.id, run.id, run.run_attempt ?? 1];
}

const sharedIds = {
  trace: (run: RunIdentity) => sharedId(32, "trace", ...runParts(run)),
  run: (run: RunIdentity) => sharedId(16, "run", ...runParts(run)),
  queue: (run: RunIdentity) => sharedId(16, "queue", ...runParts(run)),
  job: (jobId: number) => sharedId(16, "job", jobId),
  step: (jobId: number, stepNumber: number) => sharedId(16, "step", jobId, stepNumber),
};

interface SpanIdentity {
  /** Used by a root span only; any other span is in its parent's trace. */
  traceId?: string;
  spanId?: string;
}

/** Gives a span the ids it is started with, and every other span random ones. */
class SpanIds implements IdGenerator {
  private next: SpanIdentity = {};

  generateTraceId(): string {
    return this.next.traceId ?? randomBytes(16).toString("hex");
  }

  generateSpanId(): string {
    return this.next.spanId ?? randomBytes(8).toString("hex");
  }

  startSpan(identity: SpanIdentity, start: () => Span): Span {
    this.next = identity;
    try {
      return start();
    } finally {
      this.next = {};
    }
  }
}

const spanIds = new SpanIds();

/**
 * Starts a run, queue, job or step span. When the webhook sends those (`send` is false), it only
 * stands in for the webhook's span, so that tests and logs land under it; it is never exported.
 */
function startSharedSpan(
  tracer: Tracer,
  send: boolean,
  identity: SpanIdentity,
  name: string,
  options: SpanOptions,
  parent: Context,
): Span {
  if (send) {
    return spanIds.startSpan(identity, () => tracer.startSpan(name, options, parent));
  }
  return trace.wrapSpanContext({
    traceId: identity.traceId ?? trace.getSpanContext(parent)?.traceId ?? "",
    spanId: identity.spanId ?? "",
    traceFlags: TraceFlags.SAMPLED,
  });
}

export { sharedIds, spanIds, startSharedSpan };
