import { type Attributes, context, type Span, SpanKind, trace } from "@opentelemetry/api";
import { logs, SeverityNumber } from "@opentelemetry/api-logs";
import { summarizeTestCases, type TestCase } from "../test-results";
import { conclusionToAttributes, markError, reportConclusion, testConclusion } from "./conclusion";
import { type AttributeNames, legacy, taskIdentity } from "./run-context";

interface TestCaseJobContext {
  id: number;
  name: string;
  run_id: number;
  run_attempt?: number;
  head_sha: string;
  head_branch?: string | null;
  started_at: string;
  completed_at: string;
}

/** One parsed JUnit file: its display name and the cases it reported. */
interface TestReport {
  name: string;
  cases: TestCase[];
}

/**
 * Each report gets a wrapper span carrying that file's rollup, so a job with
 * several JUnit files keeps them apart instead of one flat list of tests.
 *
 * JUnit reports carry durations but no per-test timestamps, so every test span
 * is anchored at the job start; durations are exact, overlaps are expected
 * (tests run in parallel anyway). The wrapper covers the job's own window.
 */
function traceTestReports(
  reports: TestReport[],
  job: TestCaseJobContext,
  attributeNames: AttributeNames = "both",
): void {
  const tracer = trace.getTracer("otel-cicd-export-action");
  const startTime = new Date(job.started_at);
  // Some skipped and post jobs report completed_at before started_at.
  const endTime = new Date(Math.max(startTime.getTime(), new Date(job.completed_at).getTime()));

  for (const report of reports) {
    tracer.startActiveSpan(
      `Tests / ${report.name}`,
      { attributes: reportToAttributes(report, job, attributeNames), startTime, kind: SpanKind.INTERNAL },
      (reportSpan) => {
        for (const testCase of report.cases) {
          traceTestCase(testCase, job, tracer, startTime, attributeNames);
        }
        reportSpan.end(endTime);
      },
    );
  }
}

function traceTestCase(
  testCase: TestCase,
  job: TestCaseJobContext,
  tracer: ReturnType<typeof trace.getTracer>,
  startTime: Date,
  attributeNames: AttributeNames,
): void {
  const conclusion = testConclusion(testCase.status);
  const span = tracer.startSpan(testCase.name, {
    attributes: {
      ...conclusionToAttributes("test", conclusion),
      ...testCaseToAttributes(testCase, job, attributeNames),
    },
    startTime,
    kind: SpanKind.INTERNAL,
  });

  markError(span, conclusion, testCase.message);
  if (conclusion === "failure") {
    emitTestFailureLog(testCase, job, span, startTime, attributeNames);
  }

  span.end(new Date(startTime.getTime() + testCase.timeSeconds * 1000));
}

/** Test spans carry no run context of their own; 4.2.0 sent it before the resource did. */
function legacyJobContext(job: TestCaseJobContext): Attributes {
  return {
    "github.job.id": job.id,
    "github.job.name": job.name,
    "github.run_id": job.run_id,
    "github.run_attempt": job.run_attempt ?? 1,
    "github.head_sha": job.head_sha,
    ...(job.head_branch ? { "github.head_branch": job.head_branch } : {}),
  };
}

function reportToAttributes(report: TestReport, job: TestCaseJobContext, attributeNames: AttributeNames): Attributes {
  const summary = summarizeTestCases(report.cases);
  const conclusion = reportConclusion(report.cases);
  return {
    ...conclusionToAttributes("test_report", conclusion),
    ...taskIdentity(job.id, job.name),
    "cicd.test_report.name": report.name,
    "cicd.tests.suites": summary.suites,
    "cicd.tests.total": summary.total,
    "cicd.tests.passed": summary.passed,
    "cicd.tests.failed": summary.failed,
    "cicd.tests.skipped": summary.skipped,
    "cicd.tests.errors": summary.errors,
    "cicd.tests.duration": summary.duration,
    // semconv's suite run status shares these three values.
    "test.suite.run.status": conclusion,
    ...legacy(attributeNames, legacyReportAttributes(report, job)),
  };
}

function legacyReportAttributes(report: TestReport, job: TestCaseJobContext): Attributes {
  const summary = summarizeTestCases(report.cases);
  return {
    "test.report": report.name,
    "test.suites": summary.suites,
    "test.total": summary.total,
    "test.passed": summary.passed,
    "test.failed": summary.failed,
    "test.skipped": summary.skipped,
    "test.errors": summary.errors,
    "test.duration": summary.duration,
    ...legacyJobContext(job),
    error: summary.failed + summary.errors > 0,
  };
}

/**
 * Correlating the record with the test's span is what makes a red span show
 * what the test printed. Only failures: passing-test stdout has no consumer
 * and real volume.
 */
function emitTestFailureLog(
  testCase: TestCase,
  job: TestCaseJobContext,
  span: Span,
  startTime: Date,
  attributeNames: AttributeNames,
): void {
  const body = [testCase.message, testCase.output].filter(Boolean).join("\n");
  if (!body) {
    return;
  }

  const logger = logs.getLogger("otel-cicd-export-action");
  logger.emit({
    timestamp: startTime,
    body,
    severityNumber: SeverityNumber.ERROR,
    severityText: "ERROR",
    context: trace.setSpan(context.active(), span),
    attributes: {
      ...taskIdentity(job.id, job.name),
      ...testCaseIdentity(testCase),
      ...legacy(attributeNames, {
        "test.name": testCase.name,
        "test.classname": testCase.classname,
        "test.suite": testCase.suite,
        "test.status": testCase.status,
        "github.job.id": job.id,
        "github.job.name": job.name,
      }),
    },
  });
}

/** The parser already falls back to the suite name, so an empty classname means neither exists. */
function testCaseIdentity(testCase: TestCase): Attributes {
  return {
    "test.case.name": testCase.classname ? `${testCase.classname}.${testCase.name}` : testCase.name,
    ...(testCase.suite ? { "test.suite.name": testCase.suite } : {}),
    "cicd.test.status": testCase.status,
    ...(testCase.classname ? { "cicd.test.classname": testCase.classname } : {}),
  };
}

const CASE_RESULT_STATUS = { passed: "pass", failed: "fail", error: "fail", skipped: undefined } as const;

function testCaseToAttributes(testCase: TestCase, job: TestCaseJobContext, attributeNames: AttributeNames): Attributes {
  const resultStatus = CASE_RESULT_STATUS[testCase.status];
  return {
    ...taskIdentity(job.id, job.name),
    ...testCaseIdentity(testCase),
    ...(resultStatus ? { "test.case.result.status": resultStatus } : {}),
    "cicd.test.leaf": testCase.leaf,
    "cicd.test.collateral": testCase.collateral,
    ...(testCase.message ? { "cicd.test.failure.message": testCase.message } : {}),
    ...legacy(attributeNames, legacyTestCaseAttributes(testCase, job)),
  };
}

function legacyTestCaseAttributes(testCase: TestCase, job: TestCaseJobContext): Attributes {
  return {
    "test.name": testCase.name,
    "test.classname": testCase.classname,
    "test.suite": testCase.suite,
    "test.status": testCase.status,
    "test.duration_ms": Math.round(testCase.timeSeconds * 1000),
    "test.leaf": testCase.leaf,
    "test.collateral": testCase.collateral,
    ...(testCase.message ? { "test.failure.message": testCase.message } : {}),
    ...legacyJobContext(job),
    error: testCase.status === "failed" || testCase.status === "error",
  };
}

export { traceTestReports, type TestCaseJobContext, type TestReport };
