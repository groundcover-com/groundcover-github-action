import { afterAll, beforeAll, expect, it, jest } from "@jest/globals";
import { context, logs, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BatchLogRecordProcessor, InMemoryLogRecordExporter, LoggerProvider } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { aJobContext, aStep, aWorkflowRun, unique } from "../__fixtures__/builders";

jest.unstable_mockModule("@actions/core", () => ({ info: jest.fn(), warning: jest.fn() }));
jest.unstable_mockModule("@actions/github", () => ({ context: { eventName: "workflow_run", runId: 0, payload: {} } }));

const { traceWorkflowRun } = await import("./workflow.js");

/** Like the action's log queue, but small enough that one run's logs overflow it. */
const QUEUE_SIZE = 10;
const RECORDS_PER_JOB = 6;
const JOBS = 5;

const spans = new InMemorySpanExporter();
const exporter = new InMemoryLogRecordExporter();
const loggerProvider = new LoggerProvider({
  processors: [new BatchLogRecordProcessor({ exporter, maxQueueSize: QUEUE_SIZE, maxExportBatchSize: QUEUE_SIZE })],
});

beforeAll(() => {
  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }));
  logs.setGlobalLoggerProvider(loggerProvider);
});

afterAll(async () => {
  await loggerProvider.shutdown();
  trace.disable();
  logs.disable();
  context.disable();
});

/** A job whose one step printed `RECORDS_PER_JOB` lines, each too long to share a record. */
function aJobThatPrinted(): { job: ReturnType<typeof aJobContext>; log: string; lines: string[] } {
  const step = aStep();
  const startedAt = new Date(step.started_at ?? 0);
  const lines = Array.from({ length: RECORDS_PER_JOB }, () => `${unique()} `.padEnd(3_000, "x"));
  const log = lines.map((text, i) => `${new Date(startedAt.getTime() + i).toISOString()} ${text}`).join("\n");
  return { job: aJobContext({ steps: [step] }), log, lines };
}

it("sends every job's log, even when the run's logs together overflow the log queue", async () => {
  const printed = Array.from({ length: JOBS }, aJobThatPrinted);

  await traceWorkflowRun(
    aWorkflowRun(),
    printed.map((p) => p.job),
    {},
    {},
    undefined,
    undefined,
    Object.fromEntries(printed.map((p) => [p.job.id, p.log])),
    undefined,
    "both",
    () => loggerProvider.forceFlush(),
  );
  await loggerProvider.forceFlush();

  const sent = exporter.getFinishedLogRecords().map((r) => r.body);
  expect(sent).toEqual(expect.arrayContaining(printed.flatMap((p) => p.lines)));
});

it("ends the run's span even when a job's hook fails", async () => {
  const run = aWorkflowRun();
  const { job, log } = aJobThatPrinted();

  await expect(
    traceWorkflowRun(run, [job], {}, {}, undefined, undefined, { [job.id]: log }, undefined, "both", () =>
      Promise.reject(new Error("flush failed")),
    ),
  ).rejects.toThrow("flush failed");

  expect(spans.getFinishedSpans().map((s) => s.name)).toContain(`RUN ${run.name ?? ""}`);
});
