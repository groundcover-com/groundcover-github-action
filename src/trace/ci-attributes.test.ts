import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import {
  type Attributes,
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  logs,
  type LoggerProvider,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { TracerProvider, InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { components } from "@octokit/openapi-types";
import type { TestResultsSummary } from "../test-results";
import type { TestReport } from "./test-trace";
import {
  aJobContext,
  aNumber,
  anAnnotation,
  aPackageName,
  aPullRequest,
  aSha,
  aStep,
  aTestCase,
  aWorkflowRun,
  type CompletedJob,
  unique,
} from "../__fixtures__/builders";

jest.unstable_mockModule("@actions/core", () => ({ info: jest.fn(), warning: jest.fn() }));

// The workflow the action runs in; by default a separate export workflow triggered by workflow_run.
const githubContext = { eventName: "workflow_run", runId: 0, payload: {} as Record<string, unknown> };
jest.unstable_mockModule("@actions/github", () => ({ context: githubContext }));

interface EmittedLog {
  body: string;
  severityText: string;
  attributes: Attributes;
}
const emit = jest.fn<(record: EmittedLog) => void>();
logs.disable();
logs.setGlobalLoggerProvider({ getLogger: () => ({ emit }) } as unknown as LoggerProvider);

const { traceWorkflowRun } = await import("./workflow.js");

type WorkflowRun = components["schemas"]["workflow-run"];
type Annotation = components["schemas"]["check-annotation"];
type AttributeNames = "both" | "canonical";

interface RunInput {
  run?: WorkflowRun;
  job?: CompletedJob;
  reports?: TestReport[];
  annotations?: Annotation[];
  jobLog?: string;
  testResults?: TestResultsSummary;
  prLabels?: Record<number, string[]>;
}

interface ExportedRun {
  run: ReadableSpan;
  queue: ReadableSpan;
  job: ReadableSpan;
  step: ReadableSpan;
  report: ReadableSpan;
  spans: ReadableSpan[];
  logs: EmittedLog[];
  spanNamed: (name: string) => ReadableSpan;
}

// DX-842's "Keys in canonical mode" table, by the span or log record each key may appear on.
// The job a span or log record belongs to: every level under the job carries its name and run id,
// and the runner it ran on as host.*.
const JOB_IDENTITY = ["cicd.pipeline.task.name", "cicd.pipeline.task.run.id", "host.name", "host.id", "host.type"];
// return_code repeats cicd.conclusion: groundcover shows it as the span's status code.
const OUTCOME = ["cicd.level", "cicd.conclusion", "return_code"];
const TESTS_ROLLUP = ["suites", "total", "passed", "failed", "skipped", "errors", "duration"].map(
  (count) => `cicd.tests.${count}`,
);
const TEST_IDENTITY = ["test.case.name", "test.suite.name", "cicd.test.status", "cicd.test.classname"];
const SPAN_SCHEMA: Record<string, string[]> = {
  run: [
    ...OUTCOME,
    "error.type",
    "cicd.pipeline.run.origin",
    "cicd.pipeline.run.number",
    "cicd.pipeline.run.created_at",
    "cicd.pipeline.run.actor",
    "cicd.pipeline.run.triggering_actor",
    "cicd.pipeline.file",
    "cicd.commit.message",
    "cicd.commit.author.name",
    "cicd.commit.author.email",
    "cicd.commit.timestamp",
    "cicd.change.labels",
    "cicd.pipeline.action.name",
    "cicd.pipeline.result",
    "cicd.pipeline.run.state",
    "cicd.pipeline.run.url.full",
    "vcs.ref.base.name",
    "vcs.ref.base.revision",
    "vcs.change.id",
    "vcs.change.title",
    ...TESTS_ROLLUP,
  ],
  queue: OUTCOME,
  job: [
    ...OUTCOME,
    "error.type",
    ...JOB_IDENTITY,
    "cicd.pipeline.task.run.result",
    "cicd.pipeline.task.run.url.full",
    "cicd.pipeline.task.type",
    "cicd.worker.id",
    "cicd.worker.name",
    "cicd.worker.labels",
    "cicd.pipeline.task.queue_seconds",
  ],
  step: [...OUTCOME, "error.type", ...JOB_IDENTITY, "cicd.pipeline.task.step.name", "cicd.pipeline.task.step.number"],
  test_report: [...OUTCOME, ...JOB_IDENTITY, "cicd.test_report.name", ...TESTS_ROLLUP, "test.suite.run.status"],
  test: [
    ...OUTCOME,
    "error.type",
    ...JOB_IDENTITY,
    ...TEST_IDENTITY,
    "test.case.result.status",
    "cicd.test.leaf",
    "cicd.test.collateral",
    "cicd.test.failure.message",
  ],
};
const LOG_SCHEMA = {
  job: [...JOB_IDENTITY, "cicd.pipeline.task.run.result", "cicd.pipeline.task.run.url.full"],
  step: [...JOB_IDENTITY, "cicd.pipeline.task.step.name", "cicd.pipeline.task.step.number"],
  annotation: [...JOB_IDENTITY, "code.file.path", "code.line.number"],
  failed_test: [...JOB_IDENTITY, ...TEST_IDENTITY],
};

function logKind(attributes: Attributes): keyof typeof LOG_SCHEMA {
  if (attributes["code.file.path"]) return "annotation";
  if (attributes["test.case.name"]) return "failed_test";
  if (attributes["cicd.pipeline.task.step.name"]) return "step";
  return "job";
}

function aTestResultsSummary(): TestResultsSummary {
  return {
    suites: aNumber(10),
    total: aNumber(),
    passed: aNumber(),
    failed: aNumber(),
    skipped: aNumber(),
    errors: aNumber(),
    duration: aNumber(),
  };
}

function jobIdentityOf(attributes: Attributes): Attributes {
  return Object.fromEntries(JOB_IDENTITY.map((key) => [key, attributes[key]]));
}

function aLogLineBefore(step: { started_at?: string | null }, body: string): string {
  const anHourEarlier = new Date(new Date(step.started_at ?? Date.now()).getTime() - 3_600_000);
  return `${anHourEarlier.toISOString().replace(/\.\d+Z$/, ".0000000Z")} ${body}`;
}

function aLogLineDuring(step: { started_at?: string | null }, body: string): string {
  // GitHub's log timestamps carry seven fractional digits.
  return `${step.started_at?.replace(/\.\d+Z$/, ".5000000Z") ?? ""} ${body}`;
}

describe("CI attribute names", () => {
  const exporter = new InMemorySpanExporter();

  beforeAll(() => {
    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(
      new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: exporter })] }),
    );
  });

  afterEach(() => {
    exporter.reset();
    emit.mockClear();
    Object.assign(githubContext, { eventName: "workflow_run", runId: 0, payload: {} });
  });

  afterAll(() => {
    trace.disable();
  });

  /**
   * Whatever a test leaves out comes from a real failing pull-request run, so every span level and
   * log record kind appears: a failed step, a failed test among passed and skipped ones, an annotation,
   * log lines inside and outside the step, labels on the PR and the run's test results.
   */
  function exportRun(attributeNames: AttributeNames, input: RunInput = {}): ExportedRun {
    const run = input.run ?? aWorkflowRun({ conclusion: "failure" });
    const job = input.job ?? aJobContext({ conclusion: "failure", steps: [aStep({ conclusion: "failure" })] });
    const reports = input.reports ?? [
      {
        name: aPackageName(),
        cases: [aTestCase(), aTestCase({ status: "failed" }), aTestCase({ status: "skipped" })],
      },
    ];
    const step = job.steps?.[0];
    const report = reports[0];
    if (!(step && report)) throw new Error("exportRun needs a step and a report");
    const jobLog = input.jobLog ?? [aLogLineDuring(step, "in the step"), aLogLineBefore(step, "before it")].join("\n");
    const pr = run.pull_requests?.[0];
    // With no per-job hook it finishes synchronously, so the spans are all ended here.
    void traceWorkflowRun(
      run,
      [job],
      { [job.id]: input.annotations ?? [anAnnotation()] },
      input.prLabels ?? (pr ? { [pr.number]: [`label-${unique()}`] } : {}),
      undefined,
      input.testResults ?? aTestResultsSummary(),
      { [job.id]: jobLog },
      { [job.id]: reports },
      attributeNames,
    );
    const spans = exporter.getFinishedSpans();
    const spanNamed = (name: string): ReadableSpan => {
      const span = spans.find((s) => s.name === name);
      if (!span) throw new Error(`no span named ${name}`);
      return span;
    };
    return {
      run: spanNamed(`RUN ${run.name}`),
      queue: spanNamed("Queued"),
      job: spanNamed(job.name),
      step: spanNamed(step.name),
      report: spanNamed(`Tests / ${report.name}`),
      spans,
      logs: emit.mock.calls.map(([record]) => record),
      spanNamed,
    };
  }

  describe("in canonical mode", () => {
    it("sends only the schema's keys, per span level and log record kind", () => {
      const exported = exportRun("canonical");

      const outsideSchema = (attributes: Attributes, allowed: string[]): string[] =>
        Object.keys(attributes).filter((key) => !allowed.includes(key));
      const levels = exported.spans.map((span) => {
        const level = String(span.attributes["cicd.level"]);
        return { level, extra: outsideSchema(span.attributes, SPAN_SCHEMA[level] ?? []) };
      });
      const logKinds = exported.logs.map((log) => {
        const kind = logKind(log.attributes);
        return { kind, extra: outsideSchema(log.attributes, LOG_SCHEMA[kind]) };
      });

      expect(new Set(levels.map((l) => l.level))).toEqual(new Set(Object.keys(SPAN_SCHEMA)));
      expect(new Set(logKinds.map((l) => l.kind))).toEqual(new Set(Object.keys(LOG_SCHEMA)));
      expect(levels.filter((l) => l.extra.length > 0)).toEqual([]);
      expect(logKinds.filter((l) => l.extra.length > 0)).toEqual([]);
    });

    it("makes the run the only SERVER span", () => {
      const exported = exportRun("canonical");

      expect(exported.spans.filter((span) => span.kind === SpanKind.SERVER)).toEqual([exported.run]);
    });

    it("never records a negative wait for a runner", () => {
      const startedAt = new Date();
      const job = aJobContext({
        started_at: startedAt.toISOString(),
        created_at: new Date(startedAt.getTime() + aNumber(60) * 1000).toISOString(),
      });

      const { job: span } = exportRun("canonical", { job });

      expect(span.attributes["cicd.pipeline.task.queue_seconds"]).toBe(0);
    });

    it("sends no github.* key on any span or log record", () => {
      const exported = exportRun("canonical");

      const keys = [...exported.spans.map((s) => s.attributes), ...exported.logs.map((l) => l.attributes)].flatMap(
        (attributes) => Object.keys(attributes),
      );
      expect(keys.filter((key) => key.startsWith("github."))).toEqual([]);
    });

    it("describes the run with cicd.* and vcs.* keys and generic cicd.* ones", () => {
      const pr = aPullRequest();
      const labels = [`label-${unique()}`, `label-${unique()}`];
      const run = aWorkflowRun({ pull_requests: [pr] });

      const { run: span } = exportRun("canonical", { run, prLabels: { [pr.number]: labels } });

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.action.name": "RUN",
        "cicd.pipeline.result": "success",
        "vcs.ref.base.name": pr.base.ref,
        "vcs.ref.base.revision": pr.base.sha,
        "vcs.change.id": String(pr.number),
        "vcs.change.title": run.display_title,
        "cicd.pipeline.run.origin": "ci",
        "cicd.pipeline.run.number": run.run_number,
        "cicd.pipeline.run.actor": run.actor?.login,
        "cicd.pipeline.run.triggering_actor": run.triggering_actor?.login,
        "cicd.pipeline.file": run.path,
        "cicd.commit.message": run.head_commit?.message,
        "cicd.commit.author.name": run.head_commit?.author?.name,
        "cicd.commit.author.email": run.head_commit?.author?.email,
        "cicd.commit.timestamp": run.head_commit?.timestamp,
        "cicd.change.labels": labels,
      });
    });

    it.each<AttributeNames>(["canonical", "both"])(
      "says when the run's first attempt was created, which a re-run's start is not (%s)",
      (attributeNames) => {
        const createdAt = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
        const rerunAt = new Date(Date.now() - 3600 * 1000).toISOString();
        const run = aWorkflowRun({ run_attempt: 2, created_at: createdAt, run_started_at: rerunAt });

        const { run: span } = exportRun(attributeNames, { run });

        expect(span.attributes["cicd.pipeline.run.created_at"]).toBe(createdAt);
      },
    );

    it("links the run to its own attempt on GitHub, which a re-run's bare run URL does not", () => {
      const run = aWorkflowRun({ run_attempt: 2 });

      const { run: span } = exportRun("canonical", { run });

      expect(span.attributes["cicd.pipeline.run.url.full"]).toBe(`${run.html_url}/attempts/${run.run_attempt}`);
    });

    it("titles the change only on pull-request runs", () => {
      const { run } = exportRun("canonical", { run: aWorkflowRun({ event: "push" }) });

      expect(run.attributes).not.toHaveProperty(["vcs.change.title"]);
    });

    it("takes a merge-queue run's base branch and revision from its queue branch", () => {
      const base = `release/${unique()}`;
      const baseSha = aSha();
      const run = aWorkflowRun({
        event: "merge_group",
        pull_requests: [],
        head_branch: `gh-readonly-queue/${base}/pr-${aNumber()}-${baseSha}`,
      });

      const { run: span } = exportRun("canonical", { run });

      expect(span.attributes).toMatchObject({ "vcs.ref.base.name": base, "vcs.ref.base.revision": baseSha });
    });

    it("takes a merge-queue run's base from its merge_group event when the action runs inside that run", () => {
      const base = `release/${unique()}`;
      const baseSha = aSha();
      const run = aWorkflowRun({
        event: "merge_group",
        pull_requests: [],
        head_branch: `gh-readonly-queue/${base}/pr-${aNumber()}-${aSha()}`,
      });
      Object.assign(githubContext, {
        eventName: "merge_group",
        runId: run.id,
        payload: { merge_group: { base_ref: `refs/heads/${base}`, base_sha: baseSha } },
      });

      const { run: span } = exportRun("canonical", { run });

      expect(span.attributes).toMatchObject({ "vcs.ref.base.name": base, "vcs.ref.base.revision": baseSha });
    });

    it("rolls the run's test results up under cicd.tests.*", () => {
      const testResults = aTestResultsSummary();

      const { run } = exportRun("canonical", { testResults });

      expect(run.attributes).toMatchObject({
        "cicd.tests.suites": testResults.suites,
        "cicd.tests.total": testResults.total,
        "cicd.tests.passed": testResults.passed,
        "cicd.tests.failed": testResults.failed,
        "cicd.tests.skipped": testResults.skipped,
        "cicd.tests.errors": testResults.errors,
        "cicd.tests.duration": testResults.duration,
      });
    });

    it("identifies the job with cicd.pipeline.task.* and cicd.worker.*, and its runner as host.*", () => {
      const labels = ["ubuntu-latest", "x64"];
      const job = aJobContext({ labels, conclusion: "success" });

      const { job: span } = exportRun("canonical", { job });

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": String(job.id),
        "host.name": job.runner_name,
        "host.id": String(job.runner_id),
        "host.type": job.labels.join(", "),
        "cicd.pipeline.task.run.result": "success",
        "cicd.pipeline.task.run.url.full": job.html_url,
        "cicd.worker.id": String(job.runner_id),
        "cicd.worker.name": job.runner_name,
        "cicd.worker.labels": labels.join(", "),
      });
    });

    it("repeats each span's cicd.conclusion as return_code, groundcover's status code", () => {
      const exported = exportRun("canonical", { job: aJobContext({ conclusion: "failure" }) });

      for (const span of exported.spans) {
        expect(span.attributes["return_code"]).toBe(span.attributes["cicd.conclusion"]);
      }
      expect(exported.job.attributes["return_code"]).toBe("failure");
    });

    it("marks every successful span OK, so groundcover never reads a passing span's return_code as an error", () => {
      const step = aStep({ name: `grpc codegen ${unique()}`, conclusion: "success" });
      const exported = exportRun("canonical", { job: aJobContext({ conclusion: "success", steps: [step] }) });

      const successful = exported.spans.filter((span) => span.attributes["cicd.conclusion"] === "success");
      expect(successful.map((span) => span.attributes["cicd.level"])).toEqual(
        expect.arrayContaining(["queue", "job", "step"]),
      );
      for (const span of successful) {
        expect(span.status.code).toBe(SpanStatusCode.OK);
      }
    });

    it("leaves cicd.pipeline.name to the resource, where it is the workload", () => {
      const { run } = exportRun("both", {});

      expect(run.attributes["cicd.pipeline.name"]).toBeUndefined();
    });

    it("gives a job that never got a runner no host.* or cicd.worker.*", () => {
      const job = aJobContext({ labels: ["ubuntu-latest"], runner_id: 0, runner_name: null, conclusion: "cancelled" });

      const { job: span } = exportRun("canonical", { job });

      expect(
        Object.keys(span.attributes).filter((key) => key.startsWith("host.") || key.startsWith("cicd.worker.")),
      ).toEqual([]);
    });

    it("records the job's wait for a runner in seconds", () => {
      const createdAt = new Date();
      const waitSeconds = aNumber(600);
      const job = aJobContext({
        created_at: createdAt.toISOString(),
        started_at: new Date(createdAt.getTime() + waitSeconds * 1000).toISOString(),
      });

      const { job: span } = exportRun("canonical", { job });

      expect(span.attributes["cicd.pipeline.task.queue_seconds"]).toBe(waitSeconds);
    });

    it("sends the job's annotations as log records on its span, at their severity", () => {
      const failure = anAnnotation({ annotation_level: "failure" });
      const warning = anAnnotation({ annotation_level: "warning" });
      const notice = anAnnotation({ annotation_level: "notice" });
      const exported = exportRun("canonical", { annotations: [failure, warning, notice] });

      const annotationLogs = exported.logs.filter((log) => log.attributes["code.file.path"]);
      expect(annotationLogs).toEqual([
        expect.objectContaining({ body: failure.message, severityText: "ERROR" }),
        expect.objectContaining({ body: warning.message, severityText: "WARN" }),
        expect.objectContaining({ body: notice.message, severityText: "INFO" }),
      ]);
      expect(annotationLogs[0]?.attributes).toMatchObject({
        ...jobIdentityOf(exported.job.attributes),
        "code.file.path": failure.path,
        "code.line.number": failure.start_line,
      });
    });

    it("identifies a step with cicd.pipeline.task.step.*", () => {
      const step = aStep();

      const { step: span } = exportRun("canonical", { job: aJobContext({ steps: [step] }) });

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.task.step.name": step.name,
        "cicd.pipeline.task.step.number": step.number,
      });
    });

    it("names every span and log record under a job with that job's name and run id", () => {
      const exported = exportRun("canonical");

      const underJob = [
        ...exported.spans.filter((span) => !["run", "queue", "job"].includes(String(span.attributes["cicd.level"]))),
        ...exported.logs,
      ];
      expect(underJob.map(({ attributes }) => jobIdentityOf(attributes))).toEqual(
        underJob.map(() => jobIdentityOf(exported.job.attributes)),
      );
    });

    it("names a step's log record like its span", () => {
      const step = aStep();
      const message = `message-${unique()}`;

      const exported = exportRun("canonical", {
        job: aJobContext({ steps: [step] }),
        jobLog: aLogLineDuring(step, message),
      });

      expect(exported.logs.find((log) => log.body === message)?.attributes).toEqual({
        ...jobIdentityOf(exported.job.attributes),
        "cicd.pipeline.task.step.name": step.name,
        "cicd.pipeline.task.step.number": step.number,
      });
    });

    it("names a log record outside any step with its job's name, run id, result and URL", () => {
      const step = aStep();
      const job = aJobContext({ steps: [step], conclusion: "success" });
      const message = `message-${unique()}`;

      const { logs } = exportRun("canonical", { job, jobLog: aLogLineBefore(step, message) });

      expect(logs.find((log) => log.body === message)?.attributes).toEqual({
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": String(job.id),
        "host.name": job.runner_name,
        "host.id": String(job.runner_id),
        "host.type": job.labels.join(", "),
        "cicd.pipeline.task.run.result": "success",
        "cicd.pipeline.task.run.url.full": job.html_url,
      });
    });

    it("describes a test report with cicd.tests.* rollups", () => {
      const passed = [aTestCase({ status: "passed" }), aTestCase({ status: "passed" })];
      const failed = [aTestCase({ status: "failed" })];
      const report = { name: aPackageName(), cases: [...passed, ...failed] };

      const { report: span } = exportRun("canonical", { reports: [report] });

      expect(span.attributes).toMatchObject({
        "cicd.test_report.name": report.name,
        "cicd.tests.total": report.cases.length,
        "cicd.tests.passed": passed.length,
        "cicd.tests.failed": failed.length,
        "test.suite.run.status": "failure",
      });
    });

    it("names a test case with test.case.* and test.suite.name, and its gaps with cicd.test.*", () => {
      const passed = aTestCase({ status: "passed" });
      const failed = aTestCase({ status: "failed" });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [passed, failed] }] });

      expect(exported.spanNamed(passed.name).attributes).toEqual({
        "cicd.level": "test",
        "cicd.conclusion": "success",
        return_code: "success",
        ...jobIdentityOf(exported.job.attributes),
        "test.case.name": `${passed.classname}.${passed.name}`,
        "test.case.result.status": "pass",
        "test.suite.name": passed.suite,
        "cicd.test.status": "passed",
        "cicd.test.classname": passed.classname,
        "cicd.test.leaf": passed.leaf,
        "cicd.test.collateral": passed.collateral,
      });
      expect(exported.spanNamed(failed.name).attributes).toMatchObject({
        "test.case.result.status": "fail",
        "cicd.test.status": "failed",
        "cicd.test.failure.message": failed.message,
      });
    });

    it("names a test with no classname by its name alone", () => {
      const unnamed = aTestCase({ classname: "" });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [unnamed] }] });

      const attributes = exported.spanNamed(unnamed.name).attributes;
      expect(attributes["test.case.name"]).toBe(unnamed.name);
      expect(attributes).not.toHaveProperty(["cicd.test.classname"]);
    });

    it("leaves a skipped test without a semconv result status", () => {
      const skipped = aTestCase({ status: "skipped" });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [skipped] }] });

      expect(exported.spanNamed(skipped.name).attributes).not.toHaveProperty(["test.case.result.status"]);
    });

    it("names a failed test's log record like its span", () => {
      const failed = aTestCase({ status: "failed" });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [failed] }] });

      expect(exported.logs.find((log) => log.attributes["test.case.name"])?.attributes).toEqual({
        ...jobIdentityOf(exported.job.attributes),
        "test.case.name": `${failed.classname}.${failed.name}`,
        "test.suite.name": failed.suite,
        "cicd.test.status": "failed",
        "cicd.test.classname": failed.classname,
      });
    });

    it("marks timed-out runs, jobs and steps as errors", () => {
      const step = aStep({ conclusion: "timed_out" });

      const exported = exportRun("canonical", {
        run: aWorkflowRun({ conclusion: "timed_out" }),
        job: aJobContext({ conclusion: "timed_out", steps: [step] }),
      });

      expect(exported.run.status.code).toBe(SpanStatusCode.ERROR);
      expect(exported.job.status.code).toBe(SpanStatusCode.ERROR);
      expect(exported.step.status.code).toBe(SpanStatusCode.ERROR);
    });
  });

  describe("on every span, in either mode", () => {
    it.each<AttributeNames>(["both", "canonical"])("marks each span's level (%s)", (attributeNames) => {
      const testCase = aTestCase();

      const exported = exportRun(attributeNames, { reports: [{ name: aPackageName(), cases: [testCase] }] });

      expect(exported.run.attributes["cicd.level"]).toBe("run");
      expect(exported.queue.attributes["cicd.level"]).toBe("queue");
      expect(exported.job.attributes["cicd.level"]).toBe("job");
      expect(exported.step.attributes["cicd.level"]).toBe("step");
      expect(exported.report.attributes["cicd.level"]).toBe("test_report");
      expect(exported.spanNamed(testCase.name).attributes["cicd.level"]).toBe("test");
    });

    it("concludes the Queued span as a success", () => {
      const { queue } = exportRun("canonical");

      expect(queue.attributes["cicd.conclusion"]).toBe("success");
    });

    it.each([
      { status: "completed", conclusion: "success", expected: "success" },
      { status: "completed", conclusion: "failure", expected: "failure" },
      { status: "startup_failure", conclusion: null, expected: "failure" },
      { status: "completed", conclusion: "startup_failure", expected: "failure" },
      { status: "completed", conclusion: "timed_out", expected: "timed_out" },
      { status: "completed", conclusion: "cancelled", expected: "cancelled" },
      { status: "completed", conclusion: "skipped", expected: "skipped" },
    ] as const)("gives a run with $status/$conclusion the conclusion $expected", ({ status, conclusion, expected }) => {
      const { run } = exportRun("canonical", { run: aWorkflowRun({ status, conclusion }) });

      expect(run.attributes["cicd.conclusion"]).toBe(expected);
    });

    it.each([
      { jobConclusion: "success", expected: "success", result: "success", status: SpanStatusCode.OK },
      { jobConclusion: "failure", expected: "failure", result: "failure", status: SpanStatusCode.ERROR },
      { jobConclusion: "timed_out", expected: "timed_out", result: "timeout", status: SpanStatusCode.ERROR },
    ] as const)(
      "concludes a run still in progress with its finished jobs' outcome, $expected",
      ({ jobConclusion, expected, result, status }) => {
        const exported = exportRun("canonical", {
          run: aWorkflowRun({ status: "in_progress", conclusion: null }),
          job: aJobContext({ conclusion: jobConclusion }),
        });

        expect(exported.run.attributes["cicd.conclusion"]).toBe(expected);
        expect(exported.run.attributes["cicd.pipeline.result"]).toBe(result);
        expect(exported.run.status.code).toBe(status);
      },
    );

    it.each([
      { conclusion: "success", expected: "success" },
      { conclusion: "failure", expected: "failure" },
      { conclusion: "timed_out", expected: "timed_out" },
      { conclusion: "cancelled", expected: "cancelled" },
      { conclusion: "skipped", expected: "skipped" },
    ] as const)("gives a job that ended $conclusion the conclusion $expected", ({ conclusion, expected }) => {
      const { job } = exportRun("canonical", { job: aJobContext({ conclusion }) });

      expect(job.attributes["cicd.conclusion"]).toBe(expected);
    });

    // A skipped step exports no span.
    it.each([
      { conclusion: "success", expected: "success" },
      { conclusion: "failure", expected: "failure" },
      { conclusion: "timed_out", expected: "timed_out" },
      { conclusion: "cancelled", expected: "cancelled" },
    ] as const)("gives a step that ended $conclusion the conclusion $expected", ({ conclusion, expected }) => {
      const { step } = exportRun("canonical", { job: aJobContext({ steps: [aStep({ conclusion })] }) });

      expect(step.attributes["cicd.conclusion"]).toBe(expected);
    });

    it.each([
      { status: "passed", expected: "success" },
      { status: "failed", expected: "failure" },
      { status: "error", expected: "failure" },
      { status: "skipped", expected: "skipped" },
    ] as const)("gives a $status test the conclusion $expected", ({ status, expected }) => {
      const testCase = aTestCase({ status });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [testCase] }] });

      expect(exported.spanNamed(testCase.name).attributes["cicd.conclusion"]).toBe(expected);
    });

    it.each([
      {
        name: "a failure",
        cases: () => [aTestCase({ status: "passed" }), aTestCase({ status: "failed" })],
        expected: "failure",
      },
      { name: "an error", cases: () => [aTestCase({ status: "error" })], expected: "failure" },
      {
        name: "passes and skips",
        cases: () => [aTestCase({ status: "passed" }), aTestCase({ status: "skipped" })],
        expected: "success",
      },
      { name: "only skips", cases: () => [aTestCase({ status: "skipped" })], expected: "skipped" },
    ])("gives a test report with $name the conclusion $expected", ({ cases, expected }) => {
      const { report } = exportRun("canonical", { reports: [{ name: aPackageName(), cases: cases() }] });

      expect(report.attributes["cicd.conclusion"]).toBe(expected);
    });
    it.each([
      { status: "completed", conclusion: "failure", expected: "failure" },
      { status: "startup_failure", conclusion: null, expected: "failure" },
      { status: "completed", conclusion: "startup_failure", expected: "failure" },
      { status: "completed", conclusion: "action_required", expected: "failure" },
      { status: "completed", conclusion: "timed_out", expected: "timed_out" },
    ] as const)("classifies a $status/$conclusion run's error as $expected", ({ status, conclusion, expected }) => {
      const { run } = exportRun("canonical", { run: aWorkflowRun({ status, conclusion }) });

      expect(run.attributes["error.type"]).toBe(expected);
    });

    it.each([
      { conclusion: "failure", expected: "failure" },
      { conclusion: "action_required", expected: "failure" },
      { conclusion: "timed_out", expected: "timed_out" },
    ] as const)("classifies a job's and a step's $conclusion error as $expected", ({ conclusion, expected }) => {
      const exported = exportRun("canonical", {
        job: aJobContext({ conclusion, steps: [aStep({ conclusion })] }),
      });

      expect(exported.job.attributes["error.type"]).toBe(expected);
      expect(exported.step.attributes["error.type"]).toBe(expected);
    });

    it.each(["failed", "error"] as const)("classifies a test with status %s as a failure", (status) => {
      const testCase = aTestCase({ status });

      const exported = exportRun("canonical", { reports: [{ name: aPackageName(), cases: [testCase] }] });

      expect(exported.spanNamed(testCase.name).attributes["error.type"]).toBe("failure");
    });
  });

  describe("in both mode", () => {
    it("keeps the old run keys beside the canonical ones", () => {
      const pr = aPullRequest();
      const run = aWorkflowRun({ pull_requests: [pr] });

      const labels = [`label-${unique()}`];

      const { run: span } = exportRun("both", {
        run,
        prLabels: { [pr.number]: labels },
        testResults: aTestResultsSummary(),
      });

      expect(span.attributes).toMatchObject({
        "vcs.ref.base.name": pr.base.ref,
        "cicd.pipeline.run.actor": run.actor?.login,
        "cicd.pipeline.run.id": String(run.id),
        "github.workflow": run.name,
        "github.run_id": run.id,
        "github.run_attempt": run.run_attempt,
        "github.event": run.event,
        "github.html_url": `${run.html_url}/attempts/${run.run_attempt}`,
        "github.status": run.status,
        "github.conclusion": run.conclusion,
        "github.head_branch": run.head_branch,
        "github.head_sha": run.head_sha,
        "github.head_ref": pr.head.ref,
        "github.base_ref": pr.base.ref,
        "github.base_sha": pr.base.sha,
        "github.actor": run.actor?.login,
        "github.head_commit.message": run.head_commit?.message,
        "github.pull_requests.0.number": pr.number,
        "github.pull_requests.0.labels": labels,
        "test.total": expect.any(Number),
        error: false,
      });
    });

    it("keeps the old job keys beside the canonical ones", () => {
      const annotation = anAnnotation();
      const job = aJobContext();

      const { job: span } = exportRun("both", { job, annotations: [annotation] });

      expect(span.attributes).toMatchObject({
        "cicd.worker.labels": job.labels.join(", "),
        "github.job.id": job.id,
        "github.job.name": job.name,
        "github.job.html_url": job.html_url,
        "github.job.conclusion": job.conclusion,
        "github.job.runner_name": job.runner_name,
        "github.job.runner_id": job.runner_id,
        "github.job.workflow_name": job.workflow_name,
        "github.job.run_id": job.run_id,
        "github.job.run_attempt": job.run_attempt,
        "github.job.head_branch": job.head_branch,
        "github.job.head_sha": job.head_sha,
        "github.job.labels": job.labels.join(", "),
        "github.job.created_at": job.created_at,
        "github.conclusion": job.conclusion,
        "github.job.annotations.0.message": annotation.message,
        error: false,
      });
    });

    it("keeps the step's own result in cicd.pipeline.task.run.result and its github.job.step.* keys", () => {
      const step = aStep({ conclusion: "failure" });

      const { step: span } = exportRun("both", { job: aJobContext({ steps: [step] }) });

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.task.step.name": step.name,
        "cicd.pipeline.task.run.result": "failure",
        "github.job.step.name": step.name,
        "github.job.step.number": step.number,
        "github.job.step.conclusion": step.conclusion,
        "github.job.step.status": step.status,
      });
    });

    it("keeps the old test report and test case keys beside the canonical ones", () => {
      const job = aJobContext();
      const report = { name: aPackageName(), cases: [aTestCase()] };
      const testCase = report.cases[0];
      if (!testCase) throw new Error("no test case");

      const exported = exportRun("both", { job, reports: [report] });

      const oldContext = {
        "github.job.id": job.id,
        "github.job.name": job.name,
        "github.run_id": job.run_id,
        "github.run_attempt": job.run_attempt,
        "github.head_sha": job.head_sha,
        "github.head_branch": job.head_branch,
      };
      expect(exported.report.attributes).toMatchObject({
        "cicd.test_report.name": report.name,
        "test.report": report.name,
        "test.total": report.cases.length,
        ...oldContext,
      });
      expect(exported.spanNamed(testCase.name).attributes).toMatchObject({
        "test.case.name": `${testCase.classname}.${testCase.name}`,
        "cicd.test.status": testCase.status,
        "test.name": testCase.name,
        "test.suite": testCase.suite,
        "test.classname": testCase.classname,
        "test.status": testCase.status,
        "test.duration_ms": Math.round(testCase.timeSeconds * 1000),
        "test.leaf": testCase.leaf,
        "test.collateral": testCase.collateral,
        ...oldContext,
      });
    });

    it("keeps the old keys on log records", () => {
      const step = aStep();
      const job = aJobContext({ steps: [step] });
      const failed = aTestCase({ status: "failed" });
      const message = `message-${unique()}`;

      const { logs } = exportRun("both", {
        job,
        reports: [{ name: aPackageName(), cases: [failed] }],
        jobLog: aLogLineDuring(step, message),
      });

      expect(logs.find((log) => log.attributes["test.case.name"])?.attributes).toMatchObject({
        "test.name": failed.name,
        "test.suite": failed.suite,
        "test.status": failed.status,
        "github.job.id": job.id,
        "github.job.name": job.name,
      });
      expect(logs.find((log) => log.body === message)?.attributes).toMatchObject({
        "cicd.pipeline.task.step.name": step.name,
        "github.job.id": job.id,
        "github.job.name": job.name,
        "github.job.step.name": step.name,
      });
    });
  });
});
