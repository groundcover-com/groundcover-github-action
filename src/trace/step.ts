import * as core from "@actions/core";
import type { components } from "@octokit/openapi-types";
import { type Attributes, context, SpanKind, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { type ParsedLogLine, mergeLogLines } from "./job";
import { conclusionToAttributes, markError, toConclusion } from "./conclusion";
import { type AttributeNames, legacy, taskIdentity } from "./run-context";
import {
  ATTR_CICD_PIPELINE_TASK_RUN_RESULT,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_CANCELLATION,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_FAILURE,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SKIP,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SUCCESS,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_TIMEOUT,
} from "@opentelemetry/semantic-conventions/incubating";

type Step = NonNullable<components["schemas"]["job"]["steps"]>[number];
type CompletedStep = Step & { started_at: string; completed_at: string };

function traceStep(
  step: Step,
  logLines?: ParsedLogLine[],
  jobId?: number,
  jobName?: string,
  attributeNames: AttributeNames = "both",
): void {
  const tracer = trace.getTracer("otel-cicd-export-action");

  if (!(step.completed_at && step.started_at)) {
    core.info(`Step ${step.name} is not completed yet.`);
    return;
  }

  if (step.conclusion === "skipped") {
    core.info(`Step ${step.name} did not run.`);
    return;
  }

  const completedStep: CompletedStep = { ...step, started_at: step.started_at, completed_at: step.completed_at };
  const startTime = new Date(completedStep.started_at);
  const completedTime = new Date(completedStep.completed_at);
  const conclusion = toConclusion(step.conclusion);
  const job = jobId != null && jobName != null ? taskIdentity(jobId, jobName) : {};
  const identity = {
    ...job,
    "cicd.pipeline.task.step.name": step.name,
    "cicd.pipeline.task.step.number": step.number,
  };
  const attributes = {
    ...conclusionToAttributes("step", conclusion),
    ...identity,
    ...legacy(attributeNames, legacyStepAttributes(completedStep)),
  };

  tracer.startActiveSpan(step.name, { attributes, startTime, kind: SpanKind.INTERNAL }, (span) => {
    markError(span, conclusion);

    if (logLines && logLines.length > 0) {
      const logger = logs.getLogger("otel-cicd-export-action");
      const activeContext = context.active();
      const merged = mergeLogLines(logLines);

      logger.emit({
        timestamp: new Date(merged.timestamp),
        body: merged.body,
        severityNumber: merged.severityNumber,
        severityText: merged.severityText,
        context: activeContext,
        attributes: {
          ...identity,
          ...legacy(attributeNames, {
            [ATTR_CICD_PIPELINE_TASK_RUN_RESULT]: toStepResult(step.conclusion),
            "github.job.id": jobId,
            "github.job.name": jobName,
            "github.job.step.name": step.name,
            "github.job.step.number": step.number,
          }),
        },
      });
    }

    // Some skipped and post jobs return completed_at dates that are older than started_at
    span.end(new Date(Math.max(startTime.getTime(), completedTime.getTime())));
  });
}

/** Everything 4.2.0 sent on the step span; 4.2.0's step name and id now hold the job's. */
function legacyStepAttributes(step: CompletedStep): Attributes {
  return {
    [ATTR_CICD_PIPELINE_TASK_RUN_RESULT]: toStepResult(step.conclusion),
    "github.job.step.status": step.status,
    "github.job.step.conclusion": step.conclusion ?? undefined,
    "github.job.step.name": step.name,
    "github.job.step.number": step.number,
    "github.job.step.started_at": step.started_at,
    "github.job.step.completed_at": step.completed_at,
    error: step.conclusion === "failure",
  };
}

function toStepResult(conclusion: Step["conclusion"]): string | undefined {
  switch (conclusion) {
    case "failure":
    case "action_required":
      return CICD_PIPELINE_TASK_RUN_RESULT_VALUE_FAILURE;
    case "success":
    case "neutral":
      return CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SUCCESS;
    case "cancelled":
      return CICD_PIPELINE_TASK_RUN_RESULT_VALUE_CANCELLATION;
    case "skipped":
      return CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SKIP;
    case "timed_out":
      return CICD_PIPELINE_TASK_RUN_RESULT_VALUE_TIMEOUT;
    default:
      return undefined;
  }
}

export { traceStep };
