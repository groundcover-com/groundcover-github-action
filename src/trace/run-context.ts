import { context as githubContext } from "@actions/github";
import type { components } from "@octokit/openapi-types";
import type { Attributes } from "@opentelemetry/api";

type WorkflowRun = components["schemas"]["workflow-run"];

/** `both` keeps the pre-canonical names beside the canonical ones, for routers that still read them. */
type AttributeNames = "both" | "canonical";

// The trailing SHA is the merge group's parent commit, what the merge_group event calls base_sha.
const QUEUE_BRANCH = /^gh-readonly-queue\/(.+)\/pr-(\d+)-([0-9a-f]+)$/;

function parseAttributeNames(raw: string): AttributeNames {
  if (raw === "" || raw === "both") {
    return "both";
  }
  if (raw === "canonical") {
    return "canonical";
  }
  throw new Error(`attributeNames must be "both" or "canonical", got "${raw}"`);
}

/** The old names, only in `both` mode. */
function legacy(attributeNames: AttributeNames, attributes: Attributes): Attributes {
  return attributeNames === "both" ? attributes : {};
}

/** The job, and the runner it ran on when the job says. */
interface TaskJob {
  id: number;
  name: string;
  runner_id?: number | null;
  runner_name?: string | null;
  labels?: string[];
}

/** A skipped job, or one cancelled before it started, never got a runner. */
function ranOnRunner(job: TaskJob): boolean {
  return Boolean(job.runner_name || job.runner_id);
}

/**
 * `cicd.pipeline.task.*` always means the job, on every span and log record under it. `host.*` is the
 * runner: groundcover shows a log record's `host.name` as its host. A job that never got a runner,
 * like a skipped one, has no host.
 */
function taskIdentity(job: TaskJob): Attributes {
  return {
    "cicd.pipeline.task.name": job.name,
    "cicd.pipeline.task.run.id": String(job.id),
    ...(job.runner_name ? { "host.name": job.runner_name } : {}),
    ...(job.runner_id ? { "host.id": String(job.runner_id) } : {}),
    ...(ranOnRunner(job) && job.labels?.length ? { "host.type": job.labels.join(", ") } : {}),
  };
}

function toTrigger(event: string): string {
  switch (event) {
    case "push":
      return "push";
    case "pull_request":
    case "pull_request_target":
      return "pull_request";
    case "merge_group":
      return "merge_queue";
    case "schedule":
      return "schedule";
    case "workflow_dispatch":
      return "manual";
    case "workflow_run":
    case "repository_dispatch":
      return "upstream";
    case "release":
      return "release";
    default:
      return "other";
  }
}

function parseQueueBranch(
  headBranch: string | null | undefined,
): { base: string; prNumber: string; baseSha: string } | undefined {
  const match = headBranch ? QUEUE_BRANCH.exec(headBranch) : null;
  return match?.[1] && match[2] && match[3] ? { base: match[1], prNumber: match[2], baseSha: match[3] } : undefined;
}

/**
 * The `merge_group` payload exists only when the action runs inside the merge-queue run itself;
 * the recommended `workflow_run` export sees the `workflow_run` payload instead.
 */
function ownMergeGroupPayload(workflowRun: WorkflowRun): { base_ref?: string; base_sha?: string } | undefined {
  if (githubContext.eventName !== "merge_group" || githubContext.runId !== workflowRun.id) {
    return undefined;
  }
  return githubContext.payload["merge_group"] as { base_ref?: string; base_sha?: string } | undefined;
}

/** The branch a PR or merge-queue run merges into; undefined on other runs. */
function baseRef(workflowRun: WorkflowRun): { name?: string; revision?: string } | undefined {
  if (workflowRun.event === "merge_group") {
    const payload = ownMergeGroupPayload(workflowRun);
    const queue = parseQueueBranch(workflowRun.head_branch);
    const name = payload?.base_ref?.replace(/^refs\/heads\//, "") ?? queue?.base;
    const revision = payload?.base_sha ?? queue?.baseSha;
    return { ...(name ? { name } : {}), ...(revision ? { revision } : {}) };
  }
  const pr = workflowRun.pull_requests?.[0];
  return pr ? { name: pr.base.ref, revision: pr.base.sha } : undefined;
}

function changeId(workflowRun: WorkflowRun): string | undefined {
  const pr = workflowRun.pull_requests?.[0];
  if (pr) {
    return String(pr.number);
  }
  return parseQueueBranch(workflowRun.head_branch)?.prNumber;
}

/** PR and merge-queue runs target their base branch; a fork's PR run lists no PR, so its target is unknown. */
function onDefaultBranch(workflowRun: WorkflowRun, defaultBranch: string | undefined): boolean | undefined {
  if (!defaultBranch) {
    return undefined;
  }
  const trigger = toTrigger(workflowRun.event);
  const target =
    trigger === "pull_request" || trigger === "merge_queue" ? baseRef(workflowRun)?.name : workflowRun.head_branch;
  return target ? target === defaultBranch : undefined;
}

/** Run context every span and log record inherits. */
function runContextToResource(
  workflowRun: WorkflowRun,
  defaultBranch: string | undefined,
  attributeNames: AttributeNames,
): Attributes {
  const id = changeId(workflowRun);
  const isOnDefaultBranch = onDefaultBranch(workflowRun, defaultBranch);
  return {
    "vcs.provider.name": "github",
    "vcs.owner.name": workflowRun.repository.owner.login,
    "vcs.repository.name": workflowRun.repository.name,
    "vcs.repository.url.full": workflowRun.repository.html_url,
    "cicd.system.name": "github_actions",
    ...(defaultBranch ? { "cicd.default_branch": defaultBranch } : {}),
    ...(isOnDefaultBranch === undefined ? {} : { "cicd.pipeline.run.on_default_branch": isOnDefaultBranch }),
    "cicd.pipeline.run.id": String(workflowRun.id),
    "cicd.pipeline.run.attempt": workflowRun.run_attempt ?? 1,
    "cicd.pipeline.run.trigger": toTrigger(workflowRun.event),
    "cicd.pipeline.run.provider_event": workflowRun.event,
    "vcs.ref.head.name": workflowRun.head_branch ?? undefined,
    "vcs.ref.head.revision": workflowRun.head_sha,
    ...(id ? { "vcs.change.id": id } : {}),
    ...legacy(attributeNames, { "github.repository": workflowRun.repository.full_name }),
  };
}

/**
 * A re-run of failed jobs lists the jobs it didn't run again under new ids. The webhook hears only of
 * jobs that ran, so nothing would hold their tests and logs, which the earlier attempt's trace has.
 */
function isCarriedOver(
  job: Pick<components["schemas"]["job"], "completed_at">,
  attempt: Pick<WorkflowRun, "run_started_at" | "created_at">,
): boolean {
  return (
    job.completed_at !== null && new Date(job.completed_at) < new Date(attempt.run_started_at ?? attempt.created_at)
  );
}

export {
  baseRef,
  changeId,
  isCarriedOver,
  legacy,
  parseAttributeNames,
  runContextToResource,
  ranOnRunner,
  taskIdentity,
  type TaskJob,
  toTrigger,
  type AttributeNames,
};
