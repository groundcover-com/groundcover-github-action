import type { components } from "@octokit/openapi-types";
import { type Attributes, type Context, context, ROOT_CONTEXT, SpanKind, trace } from "@opentelemetry/api";
import {
  ATTR_CICD_PIPELINE_ACTION_NAME,
  ATTR_CICD_PIPELINE_RESULT,
  ATTR_CICD_PIPELINE_RUN_ID,
  ATTR_CICD_PIPELINE_RUN_STATE,
  ATTR_CICD_PIPELINE_RUN_URL_FULL,
  CICD_PIPELINE_ACTION_NAME_VALUE_RUN,
  CICD_PIPELINE_RESULT_VALUE_CANCELLATION,
  CICD_PIPELINE_RESULT_VALUE_ERROR,
  CICD_PIPELINE_RESULT_VALUE_FAILURE,
  CICD_PIPELINE_RESULT_VALUE_SKIP,
  CICD_PIPELINE_RESULT_VALUE_SUCCESS,
  CICD_PIPELINE_RESULT_VALUE_TIMEOUT,
  CICD_PIPELINE_RUN_STATE_VALUE_EXECUTING,
  CICD_PIPELINE_RUN_STATE_VALUE_FINALIZING,
  CICD_PIPELINE_RUN_STATE_VALUE_PENDING,
} from "@opentelemetry/semantic-conventions/incubating";
import type { TestResultsSummary } from "../test-results";
import {
  type Conclusion,
  conclusionToAttributes,
  finishedJobsConclusion,
  markStatus,
  toConclusion,
} from "./conclusion";
import { traceJob } from "./job";
import { type AttributeNames, baseRef, changeId, legacy, toTrigger } from "./run-context";
import { sharedIds, startSharedSpan } from "./span-ids";
import type { TestReport } from "./test-trace";

function traceWorkflowRun(
  workflowRun: components["schemas"]["workflow-run"],
  jobs: components["schemas"]["job"][],
  jobAnnotations: Record<number, components["schemas"]["check-annotation"][]>,
  prLabels: Record<number, string[]>,
  parentContext?: Context,
  testResults?: TestResultsSummary,
  jobLogs?: Record<number, string>,
  testReportsByJobId?: Record<number, TestReport[]>,
  attributeNames: AttributeNames = "both",
  afterEachJob?: () => Promise<void>,
  sendTraces = true,
): Promise<string> {
  const tracer = trace.getTracer("otel-cicd-export-action");

  const startTime = new Date(workflowRun.run_started_at ?? workflowRun.created_at);
  const conclusion =
    toConclusion(workflowRun.conclusion, workflowRun.status) ??
    (workflowRun.status === "completed" ? undefined : finishedJobsConclusion(jobs));
  const attributes = {
    ...conclusionToAttributes("run", conclusion),
    ...workflowRunToAttributes(workflowRun, prLabels, attributeNames),
    [ATTR_CICD_PIPELINE_RESULT]:
      toPipelineResult(workflowRun.status, workflowRun.conclusion) ?? conclusionToPipelineResult(conclusion),
    ...testResultsToAttributes(testResults, attributeNames),
    // An unfinished run has no conclusion of its own; its finished jobs' failure still counts.
    ...legacy(attributeNames, {
      error: workflowRun.conclusion === "failure" || (workflowRun.conclusion === null && conclusion === "failure"),
    }),
  };
  const activeContext = parentContext ?? ROOT_CONTEXT;

  const spanOptions = {
    attributes,
    startTime,
    kind: SpanKind.SERVER,
    ...(activeContext === ROOT_CONTEXT ? { root: true as const } : {}),
  };

  const actionName = CICD_PIPELINE_ACTION_NAME_VALUE_RUN;
  const pipelineName = workflowRun.name;
  const spanName = pipelineName ? `${actionName} ${pipelineName}` : actionName;

  const rootSpan = startSharedSpan(
    tracer,
    sendTraces,
    { traceId: sharedIds.trace(workflowRun), spanId: sharedIds.run(workflowRun) },
    spanName,
    spanOptions,
    activeContext,
  );
  return context.with(trace.setSpan(activeContext, rootSpan), async () => {
    markStatus(rootSpan, conclusion);

    if (jobs.length > 0) {
      // "Queued" runs from the run's start to the first job a runner picked up after it. A re-run
      // of failed jobs starts at the re-run, but the jobs it carries over from earlier attempts
      // keep their own, earlier times: counting them would end the queue before it started.
      const earliestStart = jobs.reduce((min, j) => {
        const t = j.started_at ? new Date(j.started_at).getTime() : NaN;
        return t >= startTime.getTime() && t < min ? t : min;
      }, Infinity);
      if (Number.isFinite(earliestStart)) {
        const queuedSpan = startSharedSpan(
          tracer,
          sendTraces,
          { spanId: sharedIds.queue(workflowRun) },
          "Queued",
          { startTime, attributes: conclusionToAttributes("queue", "success") },
          context.active(),
        );
        markStatus(queuedSpan, "success");
        queuedSpan.end(new Date(earliestStart));
      }
    }

    try {
      for (const job of jobs) {
        if (!sendTraces && isCarriedOver(job, startTime)) continue;
        traceJob(
          job,
          jobAnnotations[job.id],
          jobLogs?.[job.id],
          testReportsByJobId?.[job.id],
          attributeNames,
          sendTraces,
        );
        if (afterEachJob) await afterEachJob();
      }
    } finally {
      rootSpan.end(new Date(workflowRun.updated_at));
    }
    return rootSpan.spanContext().traceId;
  });
}

/**
 * A re-run of failed jobs lists the jobs it didn't run again under new ids. The webhook hears only of
 * jobs that ran, so nothing would hold their tests and logs, which the earlier attempt's trace has.
 */
function isCarriedOver(job: components["schemas"]["job"], attemptStart: Date): boolean {
  return job.completed_at !== null && new Date(job.completed_at) < attemptStart;
}

function testResultsToAttributes(
  testResults: TestResultsSummary | undefined,
  attributeNames: AttributeNames,
): Attributes {
  if (!testResults) {
    return {};
  }

  return {
    "cicd.tests.suites": testResults.suites,
    "cicd.tests.total": testResults.total,
    "cicd.tests.passed": testResults.passed,
    "cicd.tests.failed": testResults.failed,
    "cicd.tests.skipped": testResults.skipped,
    "cicd.tests.errors": testResults.errors,
    "cicd.tests.duration": testResults.duration,
    ...legacy(attributeNames, {
      "test.suites": testResults.suites,
      "test.total": testResults.total,
      "test.passed": testResults.passed,
      "test.failed": testResults.failed,
      "test.skipped": testResults.skipped,
      "test.errors": testResults.errors,
      "test.duration": testResults.duration,
    }),
  };
}

/** A re-run keeps the run's id, and GitHub opens the bare run URL on its latest attempt. */
function attemptUrl(workflowRun: components["schemas"]["workflow-run"]): string {
  return `${workflowRun.html_url}/attempts/${workflowRun.run_attempt ?? 1}`;
}

function workflowRunToAttributes(
  workflowRun: components["schemas"]["workflow-run"],
  prLabels: Record<number, string[]>,
  attributeNames: AttributeNames,
): Attributes {
  const base = baseRef(workflowRun);
  const firstPR = workflowRun.pull_requests?.[0];
  const id = changeId(workflowRun);
  const headCommit = workflowRun.head_commit;
  return {
    [ATTR_CICD_PIPELINE_ACTION_NAME]: CICD_PIPELINE_ACTION_NAME_VALUE_RUN,
    [ATTR_CICD_PIPELINE_RUN_URL_FULL]: attemptUrl(workflowRun),
    [ATTR_CICD_PIPELINE_RUN_STATE]: toPipelineState(workflowRun.status),
    "cicd.pipeline.run.origin": "ci",
    "cicd.pipeline.run.number": workflowRun.run_number,
    // When the run's first attempt was created. A re-run starts later, but no span of the run
    // starts before this: the jobs it carries over from earlier attempts keep their times.
    "cicd.pipeline.run.created_at": workflowRun.created_at,
    "cicd.pipeline.run.actor": workflowRun.actor?.login,
    "cicd.pipeline.run.triggering_actor": workflowRun.triggering_actor?.login,
    "cicd.pipeline.file": workflowRun.path,
    "cicd.commit.message": headCommit?.message,
    "cicd.commit.author.name": headCommit?.author?.name,
    "cicd.commit.author.email": headCommit?.author?.email,
    "cicd.commit.timestamp": headCommit?.timestamp,
    "vcs.ref.base.name": base?.name,
    "vcs.ref.base.revision": base?.revision,
    "vcs.change.id": id,
    ...(toTrigger(workflowRun.event) === "pull_request" ? { "vcs.change.title": workflowRun.display_title } : {}),
    ...(firstPR ? { "cicd.change.labels": prLabels[firstPR.number] } : {}),
    ...legacy(attributeNames, legacyWorkflowRunAttributes(workflowRun, prLabels)),
  };
}

/** Everything 4.2.0 sent on the run span. */
function legacyWorkflowRunAttributes(
  workflowRun: components["schemas"]["workflow-run"],
  prLabels: Record<number, string[]>,
): Attributes {
  return {
    [ATTR_CICD_PIPELINE_RUN_ID]: String(workflowRun.id),
    "github.workflow_id": workflowRun.workflow_id,
    "github.run_id": workflowRun.id,
    "github.run_number": workflowRun.run_number,
    "github.run_attempt": workflowRun.run_attempt ?? 1,
    ...referencedWorkflowsToAttributes(workflowRun.referenced_workflows),
    "github.url": workflowRun.url,
    "github.html_url": attemptUrl(workflowRun),
    "github.workflow_url": workflowRun.workflow_url,
    "github.event": workflowRun.event,
    "github.workflow": workflowRun.name ?? undefined,
    "github.node_id": workflowRun.node_id,
    "github.check_suite_id": workflowRun.check_suite_id,
    "github.check_suite_node_id": workflowRun.check_suite_node_id,
    "github.status": workflowRun.status ?? undefined,
    "github.conclusion": workflowRun.conclusion ?? undefined,
    "github.created_at": workflowRun.created_at,
    "github.updated_at": workflowRun.updated_at,
    "github.run_started_at": workflowRun.run_started_at,
    "github.jobs_url": workflowRun.jobs_url,
    "github.logs_url": workflowRun.logs_url,
    "github.check_suite_url": workflowRun.check_suite_url,
    "github.artifacts_url": workflowRun.artifacts_url,
    "github.cancel_url": workflowRun.cancel_url,
    "github.rerun_url": workflowRun.rerun_url,
    "github.previous_attempt_url": workflowRun.previous_attempt_url ?? undefined,
    "github.display_title": workflowRun.display_title,
    ...headCommitToAttributes(workflowRun.head_commit),
    "github.head_branch": workflowRun.head_branch ?? undefined,
    "github.head_sha": workflowRun.head_sha,
    "github.path": workflowRun.path,
    "github.actor": workflowRun.actor?.login,
    "github.triggering_actor": workflowRun.triggering_actor?.login,
    "github.repository": workflowRun.repository.full_name,
    ...prsToAttributes(workflowRun.pull_requests, workflowRun.repository.html_url, prLabels),
  };
}

function toPipelineResult(
  status: components["schemas"]["workflow-run"]["status"],
  conclusion: components["schemas"]["workflow-run"]["conclusion"],
): string | undefined {
  if (status === "failure" || status === "startup_failure") {
    return CICD_PIPELINE_RESULT_VALUE_ERROR;
  }

  switch (conclusion) {
    case "startup_failure":
      return CICD_PIPELINE_RESULT_VALUE_ERROR;
    case "failure":
    case "action_required":
    case "stale":
      return CICD_PIPELINE_RESULT_VALUE_FAILURE;
    case "success":
    case "neutral":
      return CICD_PIPELINE_RESULT_VALUE_SUCCESS;
    case "cancelled":
      return CICD_PIPELINE_RESULT_VALUE_CANCELLATION;
    case "skipped":
      return CICD_PIPELINE_RESULT_VALUE_SKIP;
    case "timed_out":
      return CICD_PIPELINE_RESULT_VALUE_TIMEOUT;
    default:
      return undefined;
  }
}

/** An unfinished run's result comes from its finished jobs, like its conclusion. */
function conclusionToPipelineResult(conclusion: Conclusion | undefined): string | undefined {
  switch (conclusion) {
    case "success":
      return CICD_PIPELINE_RESULT_VALUE_SUCCESS;
    case "failure":
      return CICD_PIPELINE_RESULT_VALUE_FAILURE;
    case "timed_out":
      return CICD_PIPELINE_RESULT_VALUE_TIMEOUT;
    case "cancelled":
      return CICD_PIPELINE_RESULT_VALUE_CANCELLATION;
    case "skipped":
      return CICD_PIPELINE_RESULT_VALUE_SKIP;
    default:
      return undefined;
  }
}

function toPipelineState(status: components["schemas"]["workflow-run"]["status"]): string | undefined {
  switch (status) {
    case "requested":
    case "queued":
    case "pending":
    case "waiting":
      return CICD_PIPELINE_RUN_STATE_VALUE_PENDING;
    case "in_progress":
    case "expected":
      return CICD_PIPELINE_RUN_STATE_VALUE_EXECUTING;
    case "completed":
    case "failure":
    case "startup_failure":
      return CICD_PIPELINE_RUN_STATE_VALUE_FINALIZING;
    default:
      return undefined;
  }
}

function referencedWorkflowsToAttributes(
  refs: components["schemas"]["referenced-workflow"][] | null | undefined,
): Attributes {
  const attributes: Attributes = {};

  for (let i = 0; refs && i < refs.length; i++) {
    const ref = refs[i];
    if (ref) {
      const prefix = `github.referenced_workflows.${i}`;
      attributes[`${prefix}.path`] = ref.path;
      attributes[`${prefix}.sha`] = ref.sha;
      attributes[`${prefix}.ref`] = ref.ref;
    }
  }

  return attributes;
}

function headCommitToAttributes(head_commit: components["schemas"]["nullable-simple-commit"]): Attributes {
  return {
    "github.head_commit.id": head_commit?.id,
    "github.head_commit.tree_id": head_commit?.tree_id,
    "github.head_commit.author.name": head_commit?.author?.name,
    "github.head_commit.author.email": head_commit?.author?.email,
    "github.head_commit.committer.name": head_commit?.committer?.name,
    "github.head_commit.committer.email": head_commit?.committer?.email,
    "github.head_commit.message": head_commit?.message,
    "github.head_commit.timestamp": head_commit?.timestamp,
  };
}

function prsToAttributes(
  pullRequests: components["schemas"]["pull-request-minimal"][] | null,
  repoHtmlUrl: string,
  prLabels: Record<number, string[]>,
): Attributes {
  const firstPR = pullRequests?.[0];
  const attributes: Attributes = {
    "github.head_ref": firstPR?.head.ref,
    "github.base_ref": firstPR?.base.ref,
    "github.base_sha": firstPR?.base.sha,
  };

  for (let i = 0; pullRequests && i < pullRequests.length; i++) {
    const pr = pullRequests[i];
    if (pr) {
      const prefix = `github.pull_requests.${i}`;
      attributes[`${prefix}.id`] = pr.id;
      attributes[`${prefix}.url`] = pr.url;
      attributes[`${prefix}.html_url`] = `${repoHtmlUrl}/pull/${pr.number}`;
      attributes[`${prefix}.number`] = pr.number;
      attributes[`${prefix}.labels`] = prLabels[pr.number];
      attributes[`${prefix}.head.sha`] = pr.head.sha;
      attributes[`${prefix}.head.ref`] = pr.head.ref;
      attributes[`${prefix}.head.repo.id`] = pr.head.repo.id;
      attributes[`${prefix}.head.repo.url`] = pr.head.repo.url;
      attributes[`${prefix}.head.repo.name`] = pr.head.repo.name;
      attributes[`${prefix}.base.ref`] = pr.base.ref;
      attributes[`${prefix}.base.sha`] = pr.base.sha;
      attributes[`${prefix}.base.repo.id`] = pr.base.repo.id;
      attributes[`${prefix}.base.repo.url`] = pr.base.repo.url;
      attributes[`${prefix}.base.repo.name`] = pr.base.repo.name;
    }
  }

  return attributes;
}

export { traceWorkflowRun, type AttributeNames };
