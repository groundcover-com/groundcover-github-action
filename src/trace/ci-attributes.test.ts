import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { type Attributes, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import type { components } from "@octokit/openapi-types";
import type { TestReport } from "./test-trace";
import {
  aJobContext,
  aNumber,
  aPackageName,
  aPullRequest,
  aStep,
  aTestCase,
  aWorkflowRun,
  type CompletedJob,
} from "../__fixtures__/builders";

const info = jest.fn<(message: string | number) => void>();
jest.unstable_mockModule("@actions/core", () => ({ info, warning: jest.fn() }));

const emit = jest.fn<(record: { attributes: Attributes }) => void>();
jest.unstable_mockModule("@opentelemetry/api-logs", () => ({
  logs: { getLogger: () => ({ emit }) },
  SeverityNumber: { INFO: 9, WARN: 13, ERROR: 17 },
}));

const { traceWorkflowRun } = await import("./workflow.js");

type WorkflowRun = components["schemas"]["workflow-run"];
type AttributeNames = "both" | "canonical";

interface ExportedRun {
  run: ReadableSpan;
  queue: ReadableSpan;
  job: ReadableSpan;
  step: ReadableSpan;
  report: ReadableSpan;
  testCase: (name: string) => ReadableSpan;
}

describe("CI attribute names", () => {
  const exporter = new InMemorySpanExporter();

  beforeAll(() => {
    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
  });

  afterEach(() => {
    exporter.reset();
    emit.mockClear();
  });

  afterAll(() => {
    trace.disable();
  });

  function exportRun(
    attributeNames: AttributeNames,
    run: WorkflowRun = aWorkflowRun(),
    job: CompletedJob = aJobContext({ steps: [aStep()] }),
    reports: TestReport[] = [{ name: aPackageName(), cases: [aTestCase()] }],
  ): ExportedRun {
    traceWorkflowRun(run, [job], {}, {}, undefined, undefined, {}, { [job.id]: reports }, attributeNames);
    const spans = exporter.getFinishedSpans();
    const byName = (name: string): ReadableSpan => {
      const span = spans.find((s) => s.name === name);
      if (!span) throw new Error(`no span named ${name}`);
      return span;
    };
    const step = job.steps?.[0];
    const report = reports[0];
    if (!(step && report)) throw new Error("exportRun needs a step and a report");
    return {
      run: byName(`RUN ${run.name}`),
      queue: byName("Queued"),
      job: byName(job.name),
      step: byName(step.name),
      report: byName(`Tests / ${report.name}`),
      testCase: byName,
    };
  }

  describe("in canonical mode", () => {
    it("names the run's refs and change with vcs.* and marks it as a CI run", () => {
      const pr = aPullRequest();
      const run = aWorkflowRun({ event: "pull_request", pull_requests: [pr] });

      const { run: span } = exportRun("canonical", run);

      expect(span.attributes).toMatchObject({
        "vcs.ref.head.name": run.head_branch,
        "vcs.ref.head.revision": run.head_sha,
        "vcs.ref.base.name": pr.base.ref,
        "vcs.ref.base.revision": pr.base.sha,
        "vcs.change.id": String(pr.number),
        "vcs.change.title": run.display_title,
        "groundcover.ci.run.origin": "ci",
        "github.run_attempt": run.run_attempt,
        "github.event": run.event,
      });
    });

    it("drops the run's github.* duplicates of cicd.* and vcs.* keys", () => {
      const run = aWorkflowRun({ pull_requests: [aPullRequest()] });

      const { run: span } = exportRun("canonical", run);

      for (const key of [
        "github.workflow",
        "github.run_id",
        "github.html_url",
        "github.status",
        "github.conclusion",
        "github.head_branch",
        "github.head_sha",
        "github.base_ref",
        "github.base_sha",
      ]) {
        expect(span.attributes).not.toHaveProperty([key]);
      }
    });

    it("keeps the job's identity in cicd.pipeline.task.* and drops its github.job.* duplicates", () => {
      const job = aJobContext({ steps: [aStep()] });

      const { job: span } = exportRun("canonical", aWorkflowRun(), job);

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": job.id,
        "cicd.pipeline.task.run.url.full": job.html_url,
        "cicd.worker.name": job.runner_name,
        "github.job.labels": job.labels.join(", "),
        "github.job.created_at": job.created_at,
        "github.job.started_at": job.started_at,
        "github.job.completed_at": job.completed_at,
      });
      for (const key of [
        "github.job.id",
        "github.job.name",
        "github.job.html_url",
        "github.job.conclusion",
        "github.job.runner_name",
        "github.job.runner_id",
        "github.job.workflow_name",
        "github.job.run_id",
        "github.job.head_branch",
        "github.job.head_sha",
        "github.conclusion",
      ]) {
        expect(span.attributes).not.toHaveProperty([key]);
      }
    });

    it("records the job's wait for a runner in seconds", () => {
      const createdAt = new Date(Date.UTC(2024, 0, 1));
      const waitSeconds = aNumber(600);
      const job = aJobContext({
        steps: [aStep()],
        created_at: createdAt.toISOString(),
        started_at: new Date(createdAt.getTime() + waitSeconds * 1000).toISOString(),
      });

      const { job: span } = exportRun("canonical", aWorkflowRun(), job);

      expect(span.attributes["groundcover.ci.queue_seconds"]).toBe(waitSeconds);
    });

    it("identifies a step by github.job.step.* and gives it its job's task identity", () => {
      const step = aStep();
      const job = aJobContext({ steps: [step] });

      const { step: span } = exportRun("canonical", aWorkflowRun(), job);

      expect(span.attributes).toMatchObject({
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": job.id,
        "github.job.step.name": step.name,
        "github.job.step.number": step.number,
        "github.job.step.conclusion": step.conclusion,
      });
      expect(span.attributes).not.toHaveProperty(["cicd.pipeline.task.run.result"]);
    });

    it("gives a test report its job's task identity instead of github.job.* and run keys", () => {
      const job = aJobContext({ steps: [aStep()] });

      const { report } = exportRun("canonical", aWorkflowRun(), job);

      expect(report.attributes).toMatchObject({
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": job.id,
      });
      for (const key of [
        "github.job.id",
        "github.job.name",
        "github.run_id",
        "github.head_sha",
        "github.head_branch",
      ]) {
        expect(report.attributes).not.toHaveProperty([key]);
      }
    });

    it("names a test case with test.case.* and test.suite.name, keeping the gaps", () => {
      const job = aJobContext({ steps: [aStep()] });
      const passed = aTestCase({ status: "passed" });
      const failed = aTestCase({ status: "failed", message: "boom" });

      const exported = exportRun("canonical", aWorkflowRun(), job, [{ name: aPackageName(), cases: [passed, failed] }]);

      const passedSpan = exported.testCase(passed.name);
      expect(passedSpan.attributes).toMatchObject({
        "test.case.name": `${passed.classname}.${passed.name}`,
        "test.case.result.status": "pass",
        "test.suite.name": passed.suite,
        "test.classname": passed.classname,
        "test.status": passed.status,
        "test.leaf": passed.leaf,
        "test.collateral": passed.collateral,
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": job.id,
      });
      for (const key of [
        "test.suite",
        "github.job.id",
        "github.job.name",
        "github.run_id",
        "github.head_sha",
        "github.head_branch",
      ]) {
        expect(passedSpan.attributes).not.toHaveProperty([key]);
      }
      expect(exported.testCase(failed.name).attributes["test.case.result.status"]).toBe("fail");
    });

    it("names a failed test's log record like its span", () => {
      const job = aJobContext({ steps: [aStep()] });
      const failed = aTestCase({ status: "failed", message: "boom" });

      exportRun("canonical", aWorkflowRun(), job, [{ name: aPackageName(), cases: [failed] }]);

      const attributes = emit.mock.calls.map(([record]) => record.attributes).find((a) => a["test.status"]);
      expect(attributes).toMatchObject({
        "test.case.name": `${failed.classname}.${failed.name}`,
        "test.suite.name": failed.suite,
        "cicd.pipeline.task.name": job.name,
        "cicd.pipeline.task.run.id": job.id,
      });
      expect(attributes).not.toHaveProperty(["test.suite"]);
      expect(attributes).not.toHaveProperty(["github.job.id"]);
      expect(attributes).not.toHaveProperty(["github.job.name"]);
    });
  });

  describe("on every span, in either mode", () => {
    it.each<AttributeNames>(["both", "canonical"])("marks each span's level (%s)", (attributeNames) => {
      const exported = exportRun(attributeNames);
      const testCase = exporter.getFinishedSpans().find((s) => s.attributes["test.status"]);

      expect(exported.run.attributes["groundcover.ci.level"]).toBe("run");
      expect(exported.queue.attributes["groundcover.ci.level"]).toBe("queue");
      expect(exported.job.attributes["groundcover.ci.level"]).toBe("job");
      expect(exported.step.attributes["groundcover.ci.level"]).toBe("step");
      expect(exported.report.attributes["groundcover.ci.level"]).toBe("test_report");
      expect(testCase?.attributes["groundcover.ci.level"]).toBe("test");
    });

    it.each([
      { status: "completed", conclusion: "success", expected: "success" },
      { status: "completed", conclusion: "failure", expected: "failure" },
      { status: "startup_failure", conclusion: null, expected: "failure" },
      { status: "completed", conclusion: "timed_out", expected: "timed_out" },
      { status: "completed", conclusion: "cancelled", expected: "cancelled" },
      { status: "completed", conclusion: "skipped", expected: "skipped" },
    ] as const)("gives a run with $status/$conclusion the conclusion $expected", ({ status, conclusion, expected }) => {
      const { run } = exportRun("canonical", aWorkflowRun({ status, conclusion }));

      expect(run.attributes["groundcover.ci.conclusion"]).toBe(expected);
    });

    it.each([
      { conclusion: "success", expected: "success" },
      { conclusion: "failure", expected: "failure" },
      { conclusion: "timed_out", expected: "timed_out" },
      { conclusion: "cancelled", expected: "cancelled" },
      { conclusion: "skipped", expected: "skipped" },
    ] as const)("gives a job that ended $conclusion the conclusion $expected", ({ conclusion, expected }) => {
      const { job } = exportRun("canonical", aWorkflowRun(), aJobContext({ conclusion, steps: [aStep()] }));

      expect(job.attributes["groundcover.ci.conclusion"]).toBe(expected);
    });

    // A skipped step exports no span.
    it.each([
      { conclusion: "success", expected: "success" },
      { conclusion: "failure", expected: "failure" },
      { conclusion: "cancelled", expected: "cancelled" },
    ] as const)("gives a step that ended $conclusion the conclusion $expected", ({ conclusion, expected }) => {
      const { step } = exportRun("canonical", aWorkflowRun(), aJobContext({ steps: [aStep({ conclusion })] }));

      expect(step.attributes["groundcover.ci.conclusion"]).toBe(expected);
    });

    it.each([
      { status: "passed", expected: "success" },
      { status: "failed", expected: "failure" },
      { status: "error", expected: "failure" },
      { status: "skipped", expected: "skipped" },
    ] as const)("gives a $status test the conclusion $expected", ({ status, expected }) => {
      const testCase = aTestCase({ status });

      const exported = exportRun("canonical", aWorkflowRun(), aJobContext({ steps: [aStep()] }), [
        { name: aPackageName(), cases: [testCase] },
      ]);

      expect(exported.testCase(testCase.name).attributes["groundcover.ci.conclusion"]).toBe(expected);
    });

    it.each([
      {
        name: "a failure",
        cases: () => [aTestCase({ status: "passed" }), aTestCase({ status: "failed" })],
        expected: "failure",
      },
      { name: "an error", cases: () => [aTestCase({ status: "error" })], expected: "failure" },
      {
        name: "only passes and skips",
        cases: () => [aTestCase({ status: "passed" }), aTestCase({ status: "skipped" })],
        expected: "success",
      },
      { name: "only skips", cases: () => [aTestCase({ status: "skipped" })], expected: "skipped" },
    ])("gives a test report with $name the conclusion $expected", ({ cases, expected }) => {
      const { report } = exportRun("canonical", aWorkflowRun(), aJobContext({ steps: [aStep()] }), [
        { name: aPackageName(), cases: cases() },
      ]);

      expect(report.attributes["groundcover.ci.conclusion"]).toBe(expected);
    });
  });

  describe("in both mode", () => {
    it("keeps every old run key beside the canonical ones", () => {
      const pr = aPullRequest();
      const run = aWorkflowRun({ pull_requests: [pr] });

      const { run: span } = exportRun("both", run);

      expect(span.attributes).toMatchObject({
        "vcs.ref.head.name": run.head_branch,
        "github.workflow": run.name,
        "github.run_id": run.id,
        "github.html_url": run.html_url,
        "github.status": run.status,
        "github.conclusion": run.conclusion,
        "github.head_branch": run.head_branch,
        "github.head_sha": run.head_sha,
        "github.base_ref": pr.base.ref,
        "github.base_sha": pr.base.sha,
      });
    });

    it("keeps every old job key beside the canonical ones", () => {
      const job = aJobContext({ steps: [aStep()] });

      const { job: span } = exportRun("both", aWorkflowRun(), job);

      expect(span.attributes).toMatchObject({
        "groundcover.ci.queue_seconds": expect.any(Number),
        "github.job.id": job.id,
        "github.job.name": job.name,
        "github.job.html_url": job.html_url,
        "github.job.conclusion": job.conclusion,
        "github.job.runner_name": job.runner_name,
        "github.job.runner_id": job.runner_id,
        "github.job.workflow_name": job.workflow_name,
        "github.job.run_id": job.run_id,
        "github.job.head_branch": job.head_branch,
        "github.job.head_sha": job.head_sha,
        "github.conclusion": job.conclusion,
      });
    });

    it("keeps the step's own result in cicd.pipeline.task.run.result", () => {
      const step = aStep({ conclusion: "failure" });

      const { step: span } = exportRun("both", aWorkflowRun(), aJobContext({ steps: [step] }));

      expect(span.attributes["cicd.pipeline.task.run.result"]).toBe("failure");
    });

    it("keeps the old test report and test case keys beside the canonical ones", () => {
      const job = aJobContext({ steps: [aStep()] });
      const testCase = aTestCase();

      const exported = exportRun("both", aWorkflowRun(), job, [{ name: aPackageName(), cases: [testCase] }]);

      const oldContext = {
        "github.job.id": job.id,
        "github.job.name": job.name,
        "github.run_id": job.run_id,
        "github.run_attempt": job.run_attempt,
        "github.head_sha": job.head_sha,
        "github.head_branch": job.head_branch,
      };
      expect(exported.report.attributes).toMatchObject({ "cicd.pipeline.task.run.id": job.id, ...oldContext });
      expect(exported.testCase(testCase.name).attributes).toMatchObject({
        "test.case.name": `${testCase.classname}.${testCase.name}`,
        "test.suite.name": testCase.suite,
        "test.suite": testCase.suite,
        ...oldContext,
      });
    });

    it("keeps the old keys on a failed test's log record", () => {
      const job = aJobContext({ steps: [aStep()] });
      const failed = aTestCase({ status: "failed", message: "boom" });

      exportRun("both", aWorkflowRun(), job, [{ name: aPackageName(), cases: [failed] }]);

      const attributes = emit.mock.calls.map(([record]) => record.attributes).find((a) => a["test.status"]);
      expect(attributes).toMatchObject({
        "test.case.name": `${failed.classname}.${failed.name}`,
        "test.suite": failed.suite,
        "github.job.id": job.id,
        "github.job.name": job.name,
      });
    });
  });
});
