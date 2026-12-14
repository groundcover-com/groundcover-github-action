import * as core from "@actions/core";
import type { components } from "@octokit/openapi-types";
import { type Attributes, context, logs, SeverityNumber, SpanKind, trace } from "@opentelemetry/api";
import {
  ATTR_CICD_PIPELINE_TASK_RUN_RESULT,
  ATTR_CICD_PIPELINE_TASK_RUN_URL_FULL,
  ATTR_CICD_PIPELINE_TASK_TYPE,
  ATTR_CICD_WORKER_ID,
  ATTR_CICD_WORKER_NAME,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_CANCELLATION,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_FAILURE,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SKIP,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_SUCCESS,
  CICD_PIPELINE_TASK_RUN_RESULT_VALUE_TIMEOUT,
  CICD_PIPELINE_TASK_TYPE_VALUE_BUILD,
  CICD_PIPELINE_TASK_TYPE_VALUE_DEPLOY,
  CICD_PIPELINE_TASK_TYPE_VALUE_TEST,
} from "@opentelemetry/semantic-conventions/incubating";
import { ATTR_CODE_FILE_PATH, ATTR_CODE_LINE_NUMBER } from "@opentelemetry/semantic-conventions";
import { conclusionToAttributes, markStatus, toConclusion } from "./conclusion";
import { type AttributeNames, legacy, ranOnRunner, type TaskJob, taskIdentity } from "./run-context";
import { traceStep } from "./step";
import { traceTestReports, type TestReport } from "./test-trace";

type CompletedJob = components["schemas"]["job"] & { completed_at: string };

const GITHUB_LOG_LINE_REGEX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)\s(.*)$/;

/** 1-second buffer to account for API second precision vs sub-second log timestamps */
const STEP_TIME_BUFFER_MS = 1000;

interface ParsedLogLine {
  timestamp: number;
  body: string;
  severityNumber: SeverityNumber;
  severityText: string;
}

function parseGitHubLogLines(rawLog: string): ParsedLogLine[] {
  // GitHub log downloads may start with a UTF-8 BOM that prevents the
  // timestamp regex from matching the first line.
  const lines = rawLog.replace(/^\uFEFF/, "").split(/\r?\n/);
  const result: ParsedLogLine[] = [];

  for (const line of lines) {
    if (!line) continue;

    const match = GITHUB_LOG_LINE_REGEX.exec(line);
    const timestamp = match?.[1] ? new Date(match[1]).getTime() : Date.now();
    let body = match?.[2] ?? line;
    let severityNumber = SeverityNumber.INFO;
    let severityText = "INFO";

    if (body.startsWith("##[error]")) {
      severityNumber = SeverityNumber.ERROR;
      severityText = "ERROR";
      body = body.slice(9);
    } else if (body.startsWith("##[warning]")) {
      severityNumber = SeverityNumber.WARN;
      severityText = "WARN";
      body = body.slice(11);
    }

    result.push({ timestamp, body, severityNumber, severityText });
  }

  return result;
}

type Step = NonNullable<components["schemas"]["job"]["steps"]>[number];

interface CorrelatedLogs {
  /** Log lines keyed by step number */
  byStep: Map<number, ParsedLogLine[]>;
  /** Lines that didn't fall into any step's time window */
  unmatched: ParsedLogLine[];
}

function correlateLogsByStep(logLines: ParsedLogLine[], steps: Step[]): CorrelatedLogs {
  const byStep = new Map<number, ParsedLogLine[]>();
  const unmatched: ParsedLogLine[] = [];

  // Build sorted time windows for completed, non-skipped steps
  const windows = steps
    .filter(
      (s): s is Step & { started_at: string; completed_at: string } =>
        !!(s.started_at && s.completed_at) && s.conclusion !== "skipped",
    )
    .map((s) => ({
      number: s.number,
      start: new Date(s.started_at).getTime(),
      end: new Date(s.completed_at).getTime() + STEP_TIME_BUFFER_MS,
    }))
    .sort((a, b) => a.start - b.start);

  for (const line of logLines) {
    let matched = false;
    for (const w of windows) {
      if (line.timestamp >= w.start && line.timestamp <= w.end) {
        let bucket = byStep.get(w.number);
        if (!bucket) {
          bucket = [];
          byStep.set(w.number, bucket);
        }
        bucket.push(line);
        matched = true;
        break;
      }
    }
    if (!matched) {
      unmatched.push(line);
    }
  }

  return { byStep, unmatched };
}

function mergeLogLines(logLines: ParsedLogLine[]): ParsedLogLine {
  const first = logLines[0];
  if (!first) {
    throw new Error("mergeLogLines requires at least one log line");
  }
  const body = logLines.map((l) => l.body).join("\n");
  const timestamp = first.timestamp;

  // Use the highest severity found across all lines
  let severityNumber = SeverityNumber.INFO;
  let severityText = "INFO";
  for (const line of logLines) {
    if (line.severityNumber > severityNumber) {
      severityNumber = line.severityNumber;
      severityText = line.severityText;
    }
  }

  return { timestamp, body, severityNumber, severityText };
}

function emitJobLogs(
  logLines: ParsedLogLine[],
  job: TaskJob,
  conclusion: components["schemas"]["job"]["conclusion"],
  htmlUrl: string | null,
  attributeNames: AttributeNames = "both",
): void {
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
      ...taskIdentity(job),
      [ATTR_CICD_PIPELINE_TASK_RUN_RESULT]: toTaskResult(conclusion),
      [ATTR_CICD_PIPELINE_TASK_RUN_URL_FULL]: htmlUrl ?? undefined,
      ...legacy(attributeNames, { "github.job.id": job.id, "github.job.name": job.name }),
    },
  });
}

function traceJob(
  job: components["schemas"]["job"],
  annotations?: components["schemas"]["check-annotation"][],
  jobLog?: string,
  testReports?: TestReport[],
  attributeNames: AttributeNames = "both",
): void {
  const tracer = trace.getTracer("otel-cicd-export-action");

  if (!job.completed_at) {
    core.info(`Job ${job.id} is not completed yet`);
    return;
  }

  const completedJob: CompletedJob = { ...job, completed_at: job.completed_at };
  const startTime = new Date(completedJob.started_at);
  const completedTime = new Date(completedJob.completed_at);
  const conclusion = toConclusion(job.conclusion);
  const attributes = {
    ...conclusionToAttributes("job", conclusion),
    ...jobToAttributes(completedJob, attributeNames),
    ...legacy(attributeNames, annotationsToAttributes(annotations)),
  };

  tracer.startActiveSpan(job.name, { attributes, startTime, kind: SpanKind.INTERNAL }, (span) => {
    markStatus(span, conclusion);

    const steps = job.steps ?? [];
    const logLines = jobLog ? parseGitHubLogLines(jobLog) : [];
    const correlated = logLines.length > 0 ? correlateLogsByStep(logLines, steps) : undefined;

    for (const step of steps) {
      const stepLogs = correlated?.byStep.get(step.number);
      traceStep(step, stepLogs, job, attributeNames);
    }

    // Emit unmatched log lines at job level as fallback
    if (correlated && correlated.unmatched.length > 0) {
      emitJobLogs(correlated.unmatched, job, job.conclusion, job.html_url, attributeNames);
    }

    emitAnnotationLogs(annotations ?? [], completedJob, attributeNames);

    if (testReports && testReports.length > 0) {
      traceTestReports(testReports, completedJob, attributeNames);
    }

    // Some skipped and post jobs return completed_at dates that are older than started_at
    span.end(new Date(Math.max(startTime.getTime(), completedTime.getTime())));
  });
}

function annotationSeverity(level: string | null | undefined): {
  severityNumber: SeverityNumber;
  severityText: string;
} {
  switch (level) {
    case "failure":
      return { severityNumber: SeverityNumber.ERROR, severityText: "ERROR" };
    case "warning":
      return { severityNumber: SeverityNumber.WARN, severityText: "WARN" };
    default:
      return { severityNumber: SeverityNumber.INFO, severityText: "INFO" };
  }
}

function emitAnnotationLogs(
  annotations: components["schemas"]["check-annotation"][],
  job: CompletedJob,
  attributeNames: AttributeNames,
): void {
  const logger = logs.getLogger("otel-cicd-export-action");
  const activeContext = context.active();
  // Annotations carry no time of their own.
  const timestamp = new Date(Math.max(new Date(job.started_at).getTime(), new Date(job.completed_at).getTime()));

  for (const annotation of annotations) {
    logger.emit({
      timestamp,
      body: annotation.message ?? "",
      ...annotationSeverity(annotation.annotation_level),
      context: activeContext,
      attributes: {
        ...taskIdentity(job),
        [ATTR_CODE_FILE_PATH]: annotation.path,
        [ATTR_CODE_LINE_NUMBER]: annotation.start_line,
        ...legacy(attributeNames, { "github.job.id": job.id, "github.job.name": job.name }),
      },
    });
  }
}

function jobToAttributes(job: CompletedJob, attributeNames: AttributeNames): Attributes {
  let taskType: string | undefined;
  if (job.name.toLowerCase().includes("build")) {
    taskType = CICD_PIPELINE_TASK_TYPE_VALUE_BUILD;
  } else if (job.name.toLowerCase().includes("test")) {
    taskType = CICD_PIPELINE_TASK_TYPE_VALUE_TEST;
  } else if (job.name.toLowerCase().includes("deploy")) {
    taskType = CICD_PIPELINE_TASK_TYPE_VALUE_DEPLOY;
  }

  const labels = job.labels.join(", ");
  return {
    ...taskIdentity(job),
    [ATTR_CICD_PIPELINE_TASK_RUN_RESULT]: toTaskResult(job.conclusion),
    [ATTR_CICD_PIPELINE_TASK_RUN_URL_FULL]: job.html_url ?? undefined,
    [ATTR_CICD_PIPELINE_TASK_TYPE]: taskType,
    // A job that never got a runner has no worker.
    ...(ranOnRunner(job)
      ? {
          [ATTR_CICD_WORKER_ID]: job.runner_id ? String(job.runner_id) : undefined,
          [ATTR_CICD_WORKER_NAME]: job.runner_name || undefined,
          "cicd.worker.labels": labels || undefined,
        }
      : {}),
    // Skipped and post jobs can report started_at before created_at.
    "cicd.pipeline.task.queue_seconds": Math.max(
      0,
      Math.round((new Date(job.started_at).getTime() - new Date(job.created_at).getTime()) / 1000),
    ),
    ...legacy(attributeNames, legacyJobAttributes(job, labels)),
  };
}

/** Everything 4.2.0 sent on the job span. */
function legacyJobAttributes(job: CompletedJob, labels: string): Attributes {
  return {
    "github.job.id": job.id,
    "github.job.name": job.name,
    "github.job.run_id": job.run_id,
    "github.job.run_url": job.run_url,
    "github.job.run_attempt": job.run_attempt ?? 1,
    "github.job.node_id": job.node_id,
    "github.job.head_sha": job.head_sha,
    "github.job.url": job.url,
    "github.job.html_url": job.html_url ?? undefined,
    "github.job.status": job.status,
    "github.job.runner_id": job.runner_id ?? undefined,
    "github.job.runner_group_id": job.runner_group_id ?? undefined,
    "github.job.runner_group_name": job.runner_group_name ?? undefined,
    "github.job.runner_name": job.runner_name ?? undefined,
    "github.job.conclusion": job.conclusion ?? undefined,
    "github.job.labels": labels,
    "github.job.created_at": job.created_at,
    "github.job.started_at": job.started_at,
    "github.job.completed_at": job.completed_at,
    "github.conclusion": job.conclusion ?? undefined,
    "github.job.check_run_url": job.check_run_url,
    "github.job.workflow_name": job.workflow_name ?? undefined,
    "github.job.head_branch": job.head_branch ?? undefined,
    error: job.conclusion === "failure",
  };
}

function toTaskResult(conclusion: components["schemas"]["job"]["conclusion"]): string | undefined {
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

function annotationsToAttributes(annotations: components["schemas"]["check-annotation"][] | undefined): Attributes {
  const attributes: Attributes = {};

  for (let i = 0; annotations && i < annotations.length; i++) {
    const annotation = annotations[i];
    if (annotation) {
      const prefix = `github.job.annotations.${i}`;
      attributes[`${prefix}.level`] = annotation.annotation_level ?? undefined;
      attributes[`${prefix}.message`] = annotation.message ?? undefined;
    }
  }

  return attributes;
}

export { traceJob, emitJobLogs, parseGitHubLogLines, correlateLogsByStep, mergeLogLines, type ParsedLogLine };
