import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from "@jest/globals";
import { context, logs, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemoryLogRecordExporter,
  type ReadableLogRecord,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { components } from "@octokit/openapi-types";
import type { TestReport } from "./test-trace";

jest.unstable_mockModule("@actions/core", () => ({ info: jest.fn(), warning: jest.fn() }));

const { traceWorkflowRun } = await import("./workflow.js");
const { createTracerProvider, extractParentContext } = await import("../tracer.js");
const { spanIds } = await import("./span-ids.js");

type WorkflowRun = components["schemas"]["workflow-run"];
type Job = components["schemas"]["job"];

const REPOSITORY_ID = 4242;
const RUN_ID = 1000;
const JOB_ID = 77;

function aRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: RUN_ID,
    name: "CI",
    workflow_id: 50,
    run_number: 100,
    run_attempt: 1,
    event: "push",
    status: "completed",
    conclusion: "failure",
    html_url: "https://github.com/o/r/actions/runs/1000",
    created_at: "2024-01-01T00:00:00Z",
    updated_at: "2024-01-01T00:02:00Z",
    run_started_at: "2024-01-01T00:00:00Z",
    head_branch: "main",
    head_sha: "abc123def456",
    pull_requests: [],
    head_commit: null,
    repository: { id: REPOSITORY_ID, full_name: "o/r", html_url: "https://github.com/o/r" },
    ...overrides,
  } as WorkflowRun;
}

const job = {
  id: JOB_ID,
  run_id: RUN_ID,
  run_attempt: 1,
  head_sha: "abc123def456",
  html_url: "https://github.com/o/r/actions/runs/1000/job/77",
  status: "completed",
  conclusion: "failure",
  created_at: "2024-01-01T00:00:00Z",
  started_at: "2024-01-01T00:00:05Z",
  completed_at: "2024-01-01T00:01:00Z",
  name: "unit tests",
  labels: ["ubuntu-latest"],
  steps: [
    {
      name: "go test",
      number: 3,
      status: "completed",
      conclusion: "failure",
      started_at: "2024-01-01T00:00:10Z",
      completed_at: "2024-01-01T00:00:50Z",
    },
  ],
} as unknown as Job;

const annotation = {
  path: "math.go",
  start_line: 12,
  annotation_level: "failure",
  message: "an annotation",
} as components["schemas"]["check-annotation"];

const jobLogs = {
  [JOB_ID]: "2024-01-01T00:00:20.0000000Z a step's line\n2024-01-01T00:00:06.0000000Z a line outside every step",
};

const reports: Record<number, TestReport[]> = {
  [JOB_ID]: [
    {
      name: "junit.xml",
      cases: [
        {
          name: "adds",
          classname: "math",
          suite: "math",
          status: "failed",
          timeSeconds: 1,
          leaf: true,
          collateral: false,
          message: "1 + 1 = 3",
        },
      ],
    },
  ],
};

describe("ids shared with the GitHub App's webhook", () => {
  const spanExporter = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
        idGenerator: spanIds,
      }),
    );
    logs.setGlobalLoggerProvider(
      new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }),
    );
  });

  beforeEach(() => {
    spanExporter.reset();
    logExporter.reset();
  });

  afterAll(() => {
    trace.disable();
    logs.disable();
    context.disable();
  });

  async function exported(
    run: WorkflowRun = aRun(),
    options: { sendTraces?: boolean; traceparent?: string } = {},
  ): Promise<{ traceId: string; spans: ReadableSpan[]; levels: unknown[] }> {
    const traceId = await traceWorkflowRun(
      run,
      [job],
      { [JOB_ID]: [annotation] },
      {},
      extractParentContext(options.traceparent),
      undefined,
      jobLogs,
      reports,
      "canonical",
      undefined,
      options.sendTraces ?? true,
    );
    const spans = spanExporter.getFinishedSpans();
    return { traceId, spans, levels: spans.map((span) => span.attributes["cicd.level"]).sort() };
  }

  function idOf(spans: ReadableSpan[], level: string): string | undefined {
    return spans.find((span) => span.attributes["cicd.level"] === level)?.spanContext().spanId;
  }

  // The webhook derives the same ids, and its tests pin these values too.
  it("derives the ids the webhook derives", async () => {
    const { traceId, spans } = await exported();

    expect({
      trace: traceId,
      run: idOf(spans, "run"),
      queue: idOf(spans, "queue"),
      job: idOf(spans, "job"),
      step: idOf(spans, "step"),
    }).toEqual({
      trace: "b4cc62be0483bc216ce6f1308a9091d4",
      run: "480e9b0cdb3fd58e",
      queue: "d8fb24c789bad1b5",
      job: "9a7c064efc7a4cef",
      step: "6c33156e3778a150",
    });
  });

  it("gives every attempt its own trace", async () => {
    const first = await exported(aRun({ run_attempt: 1 }));
    const second = await exported(aRun({ run_attempt: 2 }));

    expect(second.traceId).not.toBe(first.traceId);
  });

  it("keeps test spans' ids random, so a second report can't take the first one's", async () => {
    const first = idOf((await exported()).spans, "test");
    spanExporter.reset();
    const second = idOf((await exported()).spans, "test");

    expect(second).toMatch(/^[0-9a-f]{16}$/);
    expect(second).not.toBe(first);
  });

  it("stays in the traceparent's trace when it is given one", async () => {
    const parent = "0af7651916cd43dd8448eb211c80319c";

    const { traceId } = await exported(aRun(), { traceparent: `00-${parent}-b7ad6b7169203331-01` });

    expect(traceId).toBe(parent);
  });

  it("sends only tests when the webhook sends the run", async () => {
    const { levels } = await exported(aRun(), { sendTraces: false });

    expect(levels).toEqual(["test", "test_report"]);
  });

  it("puts tests under the webhook's job span", async () => {
    const whole = await exported();
    const jobSpanId = idOf(whole.spans, "job");
    spanExporter.reset();

    const { traceId, spans } = await exported(aRun(), { sendTraces: false });

    const report = spans.find((span) => span.attributes["cicd.level"] === "test_report");
    expect(traceId).toBe(whole.traceId);
    expect(report?.spanContext().traceId).toBe(whole.traceId);
    expect(report?.parentSpanContext?.spanId).toBe(jobSpanId);
  });

  it("puts logs and annotations on the webhook's job and step spans", async () => {
    const whole = await exported();
    const jobSpanId = idOf(whole.spans, "job");
    const stepSpanId = idOf(whole.spans, "step");
    logExporter.reset();

    await exported(aRun(), { sendTraces: false });

    const spanOf = (text: string): ReadableLogRecord["spanContext"] =>
      logExporter.getFinishedLogRecords().find((record) => String(record.body).includes(text))?.spanContext;
    expect(spanOf("a step's line")).toMatchObject({ traceId: whole.traceId, spanId: stepSpanId });
    expect(spanOf("outside every step")).toMatchObject({ traceId: whole.traceId, spanId: jobSpanId });
    expect(spanOf("an annotation")).toMatchObject({ traceId: whole.traceId, spanId: jobSpanId });
  });

  it("leaves a job carried over from an earlier attempt to that attempt's trace", async () => {
    const secondAttempt = aRun({ run_attempt: 2, run_started_at: "2024-01-01T01:00:00Z" });

    await exported(secondAttempt, { sendTraces: false });

    expect(spanExporter.getFinishedSpans()).toEqual([]);
    expect(logExporter.getFinishedLogRecords()).toEqual([]);
  });

  it("sends the tests of a job that ran again", async () => {
    const secondAttempt = aRun({ run_attempt: 2, run_started_at: "2024-01-01T00:00:00Z" });

    const { levels } = await exported(secondAttempt, { sendTraces: false });

    expect(levels).toEqual(["test", "test_report"]);
  });

  it("derives them with the tracer provider the action runs with", async () => {
    trace.disable();
    createTracerProvider("http://localhost:4318", "", {});

    const traceId = await traceWorkflowRun(aRun(), [], {}, {});

    expect(traceId).toBe("b4cc62be0483bc216ce6f1308a9091d4");
  });
});
