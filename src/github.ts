import * as core from "@actions/core";
import type { context } from "@actions/github";
import type { GitHub } from "@actions/github/lib/utils";
import type { components } from "@octokit/openapi-types";
import { RequestError } from "@octokit/request-error";

type Context = typeof context;
type Octokit = InstanceType<typeof GitHub>;

/** Without an attempt, GitHub answers with the run's latest attempt. */
async function getWorkflowRun(
  context: Context,
  octokit: Octokit,
  runId: number,
  attempt?: number,
): Promise<components["schemas"]["workflow-run"]> {
  const res =
    attempt === undefined
      ? await octokit.rest.actions.getWorkflowRun({ ...context.repo, run_id: runId })
      : await octokit.rest.actions.getWorkflowRunAttempt({ ...context.repo, run_id: runId, attempt_number: attempt });
  return res.data;
}

async function listJobsForWorkflowRun(
  context: Context,
  octokit: Octokit,
  runId: number,
  attempt?: number,
): Promise<components["schemas"]["job"][]> {
  if (attempt === undefined) {
    return await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
      ...context.repo,
      run_id: runId,
      filter: "latest",
      per_page: 100,
    });
  }
  return await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRunAttempt, {
    ...context.repo,
    run_id: runId,
    attempt_number: attempt,
    per_page: 100,
  });
}

type JobSummary = Pick<components["schemas"]["job"], "id" | "conclusion" | "runner_id" | "runner_name" | "steps">;

/**
 * A job that `if:` skipped has no annotations. A job cancelled before it got a
 * runner can still have one that says why (a concurrency cancellation), so it
 * is still asked for. A job whose annotations GitHub refuses loses only its
 * own: the other jobs keep theirs.
 */
async function getJobsAnnotations(
  context: Context,
  octokit: Octokit,
  jobs: JobSummary[],
): Promise<Record<number, components["schemas"]["check-annotation"][]>> {
  const annotations: Record<number, components["schemas"]["check-annotation"][]> = {};

  for (const { id: jobId } of jobs.filter((job) => job.conclusion !== "skipped")) {
    try {
      annotations[jobId] = await listAnnotations(context, octokit, jobId);
    } catch (error: unknown) {
      if (!(error instanceof RequestError)) throw error;
      core.info(`Skipping annotations for job ${jobId}: ${error.message}`);
    }
  }
  return annotations;
}

async function listAnnotations(
  context: Context,
  octokit: Octokit,
  checkRunId: number,
): Promise<components["schemas"]["check-annotation"][]> {
  return await octokit.paginate(octokit.rest.checks.listAnnotations, {
    ...context.repo,
    check_run_id: checkRunId,
  });
}

async function getDefaultBranch(context: Context, octokit: Octokit): Promise<string> {
  const res = await octokit.rest.repos.get({ ...context.repo });
  return res.data.default_branch;
}

async function getPRsLabels(
  context: Context,
  octokit: Octokit,
  prNumbers: number[],
): Promise<Record<number, string[]>> {
  const labels: Record<number, string[]> = {};

  for (const prNumber of prNumbers) {
    labels[prNumber] = await listLabelsOnIssue(context, octokit, prNumber);
  }
  return labels;
}

async function listLabelsOnIssue(context: Context, octokit: Octokit, prNumber: number): Promise<string[]> {
  return await octokit.paginate(
    octokit.rest.issues.listLabelsOnIssue,
    {
      ...context.repo,
      issue_number: prNumber,
    },
    (response) => response.data.map((issue) => issue.name),
  );
}

/**
 * A job that `if:` turned off, or that no runner ever picked up (cancelled or
 * failed to start before getting one, or still queued), has no log on GitHub:
 * asking only fails. GitHub gives such a job no runner (`runner_id` null or 0,
 * `runner_name` null or "") and no steps; a job with either of them is asked for.
 */
function neverRan(job: JobSummary): boolean {
  return job.conclusion === "skipped" || (!job.runner_id && !job.runner_name && !job.steps?.length);
}

async function getJobsLogs(context: Context, octokit: Octokit, jobs: JobSummary[]): Promise<Record<number, string>> {
  const logs: Record<number, string> = {};

  const notStarted = jobs.filter(neverRan).map((job) => job.id);
  if (notStarted.length > 0) {
    core.info(`Not fetching logs for jobs that never ran: ${notStarted.join(", ")}`);
  }

  for (const { id: jobId } of jobs.filter((job) => !neverRan(job))) {
    try {
      logs[jobId] = await downloadJobLog(context, octokit, jobId);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      core.warning(`Skipping logs for job ${jobId}: ${message}`);
    }
  }

  return logs;
}

async function downloadJobLog(context: Context, octokit: Octokit, jobId: number): Promise<string> {
  const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
    ...context.repo,
    job_id: jobId,
  });

  // Octokit auto-follows the 302 redirect, so response.data contains the log
  // content directly. The OpenAPI spec types the 302 as content: never, but at
  // runtime data is the plain-text log body from the redirect target.
  const { data } = response;
  if (typeof data !== "string" || data.length === 0) {
    throw new Error(`Empty log content for job ${jobId}`);
  }

  return data;
}

async function listWorkflowRunArtifacts(
  context: Context,
  octokit: Octokit,
  runId: number,
): Promise<components["schemas"]["artifact"][]> {
  return await octokit.paginate(octokit.rest.actions.listWorkflowRunArtifacts, {
    ...context.repo,
    run_id: runId,
    per_page: 100,
  });
}

async function downloadArtifactZip(context: Context, octokit: Octokit, artifactId: number): Promise<Buffer> {
  const response = await octokit.rest.actions.downloadArtifact({
    ...context.repo,
    artifact_id: artifactId,
    archive_format: "zip",
  });

  // Octokit follows the 302 redirect; data is the zip body as an ArrayBuffer.
  return Buffer.from(response.data as ArrayBuffer);
}

const TRACE_COMMENT_MARKER = "<!-- groundcover-trace-comment -->";

interface UpsertPrTraceCommentInput {
  prNumber: number;
  body: string;
}

async function upsertPrTraceComment(
  context: Context,
  octokit: Octokit,
  input: UpsertPrTraceCommentInput,
): Promise<void> {
  const commentBody = `${TRACE_COMMENT_MARKER}\n${input.body}`;
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    ...context.repo,
    issue_number: input.prNumber,
    per_page: 100,
  });

  const existingComment = [...comments]
    .reverse()
    .find((comment) => typeof comment.body === "string" && comment.body.startsWith(`${TRACE_COMMENT_MARKER}\n`));

  if (!existingComment) {
    await octokit.rest.issues.createComment({
      ...context.repo,
      issue_number: input.prNumber,
      body: commentBody,
    });
    return;
  }

  if (existingComment.body === commentBody) {
    return;
  }

  await octokit.rest.issues.updateComment({
    ...context.repo,
    comment_id: existingComment.id,
    body: commentBody,
  });
}

export {
  getDefaultBranch,
  getWorkflowRun,
  listJobsForWorkflowRun,
  getJobsAnnotations,
  getPRsLabels,
  getJobsLogs,
  listWorkflowRunArtifacts,
  downloadArtifactZip,
  upsertPrTraceComment,
  type Octokit,
  type JobSummary,
};
