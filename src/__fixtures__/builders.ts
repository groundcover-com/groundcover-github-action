import type { components } from "@octokit/openapi-types";
import type { TestCase } from "../test-results";

type Job = components["schemas"]["job"];
type WorkflowRun = components["schemas"]["workflow-run"];
type Step = NonNullable<Job["steps"]>[number];
type CompletedJob = Job & { completed_at: string };

let sequence = 0;

/** Values are randomized so a test that depends on one has to state it. */
function unique(): string {
  sequence += 1;
  return `${sequence}${Math.random().toString(36).slice(2, 8)}`;
}

function aNumber(max = 100_000): number {
  return Math.floor(Math.random() * max) + 1;
}

/** Now, in whole seconds, as GitHub reports times. */
function now(): Date {
  return new Date(Math.floor(Date.now() / 1000) * 1000);
}

function aSha(): string {
  return Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
}

function aTestName(): string {
  return `Test${unique()}`;
}

function aPackageName(): string {
  return `example.test/pkg/${unique()}`;
}

function aJobName(): string {
  return `job-${unique()}`;
}

/** A failed or errored test carries its failure message, as real reports do, unless one says it has none. */
function aTestCase(overrides: Omit<Partial<TestCase>, "message"> & { message?: string | undefined } = {}): TestCase {
  const failing = overrides.status === "failed" || overrides.status === "error";
  const { message = "message" in overrides ? undefined : failing ? `failure-${unique()}` : undefined, ...rest } =
    overrides;
  return {
    ...(message === undefined ? {} : { message }),
    name: aTestName(),
    classname: aPackageName(),
    suite: aPackageName(),
    timeSeconds: aNumber(30),
    status: "passed",
    leaf: true,
    collateral: false,
    ...rest,
  };
}

function aJobContext(overrides: Partial<Job> = {}): CompletedJob {
  const startedAt = now();
  return {
    id: aNumber(),
    run_id: aNumber(),
    run_attempt: aNumber(5),
    name: aJobName(),
    head_sha: aSha(),
    head_branch: `branch-${unique()}`,
    workflow_name: `workflow-${unique()}`,
    run_url: `https://api.github.com/repos/acme/repo/actions/runs/${aNumber()}`,
    node_id: `CR_${unique()}`,
    url: `https://api.github.com/repos/acme/repo/actions/jobs/${aNumber()}`,
    html_url: `https://github.com/acme/repo/actions/runs/${aNumber()}`,
    status: "completed",
    conclusion: "success",
    created_at: startedAt.toISOString(),
    started_at: startedAt.toISOString(),
    completed_at: new Date(startedAt.getTime() + aNumber(600) * 1000).toISOString(),
    steps: [aStep()],
    check_run_url: `https://api.github.com/repos/acme/repo/check-runs/${aNumber()}`,
    labels: ["ubuntu-latest"],
    runner_id: aNumber(),
    runner_name: `runner-${unique()}`,
    runner_group_id: aNumber(),
    runner_group_name: "default",
    ...overrides,
  } as CompletedJob;
}

function aStep(overrides: Partial<Step> = {}): Step {
  const startedAt = now();
  return {
    name: `step-${unique()}`,
    number: aNumber(20),
    status: "completed",
    conclusion: "success",
    started_at: startedAt.toISOString(),
    completed_at: new Date(startedAt.getTime() + aNumber(60) * 1000).toISOString(),
    ...overrides,
  };
}

/** By default the most common real run: a pull request's, whose head branch is the PR's. */
function aRepository(): Pick<WorkflowRun["repository"], "name" | "full_name" | "owner" | "html_url"> {
  const owner = `owner-${unique()}`;
  const name = `repo-${unique()}`;
  return {
    name,
    full_name: `${owner}/${name}`,
    owner: { login: owner } as WorkflowRun["repository"]["owner"],
    html_url: `https://github.com/${owner}/${name}`,
  };
}

function aWorkflowRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  const pr = aPullRequest();
  const repository = aRepository();
  const owner = repository.owner.login;
  const repo = repository.name;
  const id = aNumber();
  const createdAt = now();
  return {
    id,
    name: `workflow-${unique()}`,
    display_title: `title-${unique()}`,
    workflow_id: aNumber(),
    run_number: aNumber(),
    run_attempt: aNumber(5),
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    url: `https://api.github.com/repos/${owner}/${repo}/actions/runs/${id}`,
    html_url: `https://github.com/${owner}/${repo}/actions/runs/${id}`,
    created_at: createdAt.toISOString(),
    updated_at: new Date(createdAt.getTime() + 3_600_000).toISOString(),
    run_started_at: createdAt.toISOString(),
    head_branch: pr.head.ref,
    head_sha: pr.head.sha,
    path: ".github/workflows/ci.yml",
    pull_requests: [pr],
    referenced_workflows: [],
    head_commit: {
      id: aSha(),
      tree_id: aSha(),
      message: `commit-${unique()}`,
      timestamp: createdAt.toISOString(),
      author: { name: `author-${unique()}`, email: `author-${unique()}@example.com` },
      committer: { name: `committer-${unique()}`, email: `committer-${unique()}@example.com` },
    },
    actor: { login: `actor-${unique()}`, id: aNumber() },
    triggering_actor: { login: `actor-${unique()}`, id: aNumber() },
    repository,
    head_repository: { full_name: repository.full_name },
    ...overrides,
  } as WorkflowRun;
}

type PullRequest = components["schemas"]["pull-request-minimal"];
type Annotation = components["schemas"]["check-annotation"];

function anAnnotation(overrides: Partial<Annotation> = {}): Annotation {
  return {
    path: `src/${unique()}.ts`,
    start_line: aNumber(500),
    end_line: aNumber(500),
    start_column: null,
    end_column: null,
    annotation_level: "failure",
    title: `title-${unique()}`,
    message: `message-${unique()}`,
    raw_details: null,
    blob_href: `https://github.com/o/r/blob/${aSha()}/x`,
    ...overrides,
  };
}

function aPullRequest(overrides: { number?: number; baseRef?: string } = {}): PullRequest {
  const repo = { id: aNumber(), url: `https://api.github.com/repos/o/${unique()}`, name: `repo-${unique()}` };
  return {
    id: aNumber(),
    number: overrides.number ?? aNumber(),
    url: `https://api.github.com/repos/o/r/pulls/${aNumber()}`,
    head: { ref: `branch-${unique()}`, sha: aSha(), repo },
    base: { ref: overrides.baseRef ?? `base-${unique()}`, sha: aSha(), repo },
  };
}

export { aStep, aWorkflowRun, aPullRequest, aRepository, anAnnotation };
export { aTestCase, aJobContext, aTestName, aPackageName, aJobName, aSha, aNumber, unique, type CompletedJob };
