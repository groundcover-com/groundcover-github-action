import { type Attributes, type Span, SpanStatusCode } from "@opentelemetry/api";
import { ATTR_ERROR_TYPE } from "@opentelemetry/semantic-conventions";
import type { TestCase } from "../test-results";

/** Provider-neutral outcome of any span: `cicd.conclusion`. */
type Conclusion = "success" | "failure" | "timed_out" | "cancelled" | "skipped";

function toConclusion(conclusion: string | null | undefined, status?: string | null): Conclusion | undefined {
  if (status === "failure" || status === "startup_failure") {
    return "failure";
  }
  switch (conclusion) {
    case "success":
    case "neutral":
      return "success";
    case "failure":
    case "startup_failure":
    case "action_required":
    case "stale":
      return "failure";
    case "timed_out":
      return "timed_out";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      return undefined;
  }
}

const SEVERITY: Conclusion[] = ["failure", "timed_out", "cancelled", "success", "skipped"];

/**
 * A run exported from inside itself has no conclusion yet; it can only report the jobs that
 * finished before the export, by the precedence GitHub uses to conclude a run.
 */
function finishedJobsConclusion(jobs: { conclusion: string | null }[]): Conclusion | undefined {
  const conclusions = new Set(jobs.map((job) => toConclusion(job.conclusion)));
  return SEVERITY.find((conclusion) => conclusions.has(conclusion));
}

function testConclusion(status: TestCase["status"]): "success" | "failure" | "skipped" {
  switch (status) {
    case "passed":
      return "success";
    case "skipped":
      return "skipped";
    default:
      return "failure";
  }
}

function reportConclusion(cases: TestCase[]): "success" | "failure" | "skipped" {
  const conclusions = cases.map((testCase) => testConclusion(testCase.status));
  if (conclusions.includes("failure")) {
    return "failure";
  }
  return conclusions.length > 0 && conclusions.every((c) => c === "skipped") ? "skipped" : "success";
}

function isError(conclusion: Conclusion | undefined): conclusion is "failure" | "timed_out" {
  return conclusion === "failure" || conclusion === "timed_out";
}

/** groundcover shows `return_code` as the span's status code. */
function conclusionToAttributes(level: string, conclusion: Conclusion | undefined): Attributes {
  return { "cicd.level": level, "cicd.conclusion": conclusion, return_code: conclusion };
}

/**
 * The router narrows failure filters to `status = 'error'`, so every failed or timed-out span must carry it.
 * A successful span is OK: groundcover reads an Unset span's `return_code` by the protocol its name
 * suggests, so a passing step named "grpc…" would otherwise show as an error.
 */
function markStatus(span: Span, conclusion: Conclusion | undefined, message?: string): void {
  if (isError(conclusion)) {
    span.setStatus({ code: SpanStatusCode.ERROR, ...(message ? { message } : {}) });
    span.setAttribute(ATTR_ERROR_TYPE, conclusion);
  } else if (conclusion === "success") {
    span.setStatus({ code: SpanStatusCode.OK });
  }
}

export {
  finishedJobsConclusion,
  conclusionToAttributes,
  isError,
  markStatus,
  reportConclusion,
  testConclusion,
  toConclusion,
  type Conclusion,
};
