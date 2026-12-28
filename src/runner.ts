import * as core from "@actions/core";
import { context, getOctokit } from "@actions/github";
import { RequestError } from "@octokit/request-error";
import type { Attributes } from "@opentelemetry/api";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { ATTR_SERVICE_INSTANCE_ID } from "@opentelemetry/semantic-conventions/incubating";
import { findTestResultsSummary, summarizeTestCases } from "./test-results";
import type { TestReport } from "./trace/test-trace";
import { collectTestCasesFromArtifacts } from "./test-artifacts";
import { type AttributeNames, isCarriedOver, parseAttributeNames, runContextToResource } from "./trace/run-context";
import { traceWorkflowRun } from "./trace/workflow";
import {
  createLoggerProvider,
  createTracerProvider,
  extractParentContext,
  SOURCE_ATTRIBUTES,
  stringToRecord,
} from "./tracer";
import {
  getDefaultBranch,
  getJobsAnnotations,
  getJobsLogs,
  getPRsLabels,
  getWorkflowRun,
  listJobsForWorkflowRun,
  upsertPrTraceComment,
} from "./github";
import { version as ACTION_VERSION } from "../package.json";

/**
 * Set from the run and the workload input; extraAttributes can't override them. groundcover reads
 * the namespace from k8s.namespace.name before service.namespace, so the action never sends it.
 */
const RUN_IDENTITY_ATTRIBUTES = ["cicd.pipeline.name", "gc.instance", "service.namespace", "k8s.namespace.name"];

function isOctokitError(err: unknown): err is RequestError {
  return err instanceof RequestError;
}

interface GithubData {
  workflowRun: Awaited<ReturnType<typeof getWorkflowRun>>;
  jobs: Awaited<ReturnType<typeof listJobsForWorkflowRun>>;
  jobAnnotations: Record<number, Awaited<ReturnType<typeof getJobsAnnotations>>[number]>;
  jobLogs: Record<number, string>;
  prLabels: Record<number, string[]>;
}

interface TraceLinkOptions {
  duration: string;
  backendId?: string;
  tenantUUID?: string;
}

function resolveOtlpHeaders(otlpHeaders: string, apiKey: string): string {
  if (otlpHeaders) {
    return otlpHeaders;
  }

  if (apiKey) {
    return `Authorization=Bearer ${apiKey}`;
  }

  throw new Error("Either otlpHeaders or apiKey is required");
}

/** The run endpoint answers with the latest attempt, so a re-run started before this fetch would replace ours. */
function attemptToExport(runId: number): number | undefined {
  const triggering = context.payload["workflow_run"] as { id?: number; run_attempt?: number } | undefined;
  if (triggering?.id === runId) {
    return triggering.run_attempt;
  }
  return runId === context.runId && Number.isInteger(context.runAttempt) ? context.runAttempt : undefined;
}

async function fetchWorkflowRun(
  token: string,
  runId: number,
  attempt: number | undefined,
): Promise<GithubData["workflowRun"]> {
  const octokit = getOctokit(token);
  core.info(`Get workflow run for ${runId}${attempt === undefined ? "" : `, attempt ${attempt}`}`);
  return getWorkflowRun(context, octokit, runId, attempt);
}

/** The PR comment is one per PR, so an older attempt exported late must not replace a newer attempt's. */
async function isLatestAttempt(
  token: string,
  workflowRun: GithubData["workflowRun"],
  attempt: number | undefined,
): Promise<boolean> {
  if (attempt === undefined) {
    return true;
  }
  try {
    const latest = await getWorkflowRun(context, getOctokit(token), workflowRun.id);
    return (latest.run_attempt ?? 1) <= attempt;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    core.info(`Could not tell whether run ${workflowRun.id} has a newer attempt, commenting anyway: ${message}`);
    return true;
  }
}

async function fetchGithubDetails(
  token: string,
  runId: number,
  attempt: number | undefined,
  workflowRun: GithubData["workflowRun"],
  exportLogs: boolean,
  sendTraces: boolean,
): Promise<Omit<GithubData, "workflowRun">> {
  const octokit = getOctokit(token);

  core.info("Get jobs");
  const jobs = await listJobsForWorkflowRun(context, octokit, runId, attempt);

  // traceWorkflowRun leaves out the others.
  const exportedJobs = sendTraces ? jobs : jobs.filter((job) => !isCarriedOver(job, workflowRun));

  core.info("Get job annotations");
  let jobAnnotations: Record<number, Awaited<ReturnType<typeof getJobsAnnotations>>[number]> = {};
  let jobLogs: Record<number, string> = {};
  try {
    jobAnnotations = await getJobsAnnotations(context, octokit, exportedJobs);
  } catch (error: unknown) {
    if (isOctokitError(error)) {
      core.info(`Failed to get job annotations: ${error.message}`);
    } else {
      throw error;
    }
  }

  if (exportLogs) {
    core.info("Get job logs");
    try {
      jobLogs = await getJobsLogs(context, octokit, exportedJobs);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      core.info(`Failed to get job logs: ${message}`);
    }
  }

  // Labels go on the run's span only.
  const prNumbers = sendTraces ? (workflowRun.pull_requests ?? []).map((pr) => pr.number) : [];
  core.info("Get PRs labels");
  let prLabels: Record<number, string[]> = {};
  try {
    prLabels = await getPRsLabels(context, octokit, prNumbers);
  } catch (error: unknown) {
    if (isOctokitError(error)) {
      core.info(`Failed to get PRs labels: ${error.message}`);
    } else {
      throw error;
    }
  }

  return { jobs, jobAnnotations, jobLogs, prLabels };
}

/** The event payload carries the default branch on most events; the API call covers the rest. */
async function fetchDefaultBranch(token: string): Promise<string | undefined> {
  const fromPayload = context.payload.repository?.["default_branch"] as string | undefined;
  if (fromPayload) {
    return fromPayload;
  }
  try {
    return await getDefaultBranch(context, getOctokit(token));
  } catch (error: unknown) {
    if (isOctokitError(error)) {
      core.info(`Failed to get the default branch: ${error.message}`);
      return undefined;
    }
    throw error;
  }
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function buildTracesUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/traces`;
}

function buildPrTracesUrl(baseUrl: string, prNumber: number, options: TraceLinkOptions): string {
  const tracesUrl = buildTracesUrl(baseUrl);
  const filterQuery = `vcs.change.id:${prNumber}`;
  const filters = JSON.stringify([filterQuery]);
  const encodedFilters = encodeURIComponent(filters);
  const params = new URLSearchParams({ duration: options.duration, filters: encodedFilters });
  if (options.backendId) {
    params.set("backendId", options.backendId);
  }
  if (options.tenantUUID) {
    params.set("tenantUUID", options.tenantUUID);
  }
  return `${tracesUrl}?${params.toString()}`;
}

/** Checked before each write: a re-run can start while this export runs. */
async function commentUnlessNewerAttempt(
  token: string,
  workflowRun: GithubData["workflowRun"],
  attempt: number | undefined,
  groundcoverBaseUrl: string,
  traceLinkOptions: TraceLinkOptions,
  traceId?: string,
): Promise<void> {
  if (!(await isLatestAttempt(token, workflowRun, attempt))) {
    core.info("Leave the PR comment to the run's newer attempt");
    return;
  }
  await upsertPrTraceComments(token, workflowRun, groundcoverBaseUrl, traceLinkOptions, traceId);
}

async function upsertPrTraceComments(
  token: string,
  workflowRun: GithubData["workflowRun"],
  groundcoverBaseUrl: string,
  traceLinkOptions: TraceLinkOptions,
  traceId?: string,
): Promise<void> {
  const pullRequests = workflowRun.pull_requests ?? [];
  if (pullRequests.length === 0) {
    return;
  }

  const octokit = getOctokit(token);
  const runUrl =
    workflowRun.html_url || `https://github.com/${workflowRun.repository.full_name}/actions/runs/${workflowRun.id}`;
  for (const pullRequest of pullRequests) {
    const tracesUrl = buildPrTracesUrl(groundcoverBaseUrl, pullRequest.number, traceLinkOptions);
    const lines = [
      "<details>",
      `<summary><a href="${tracesUrl}">Open in groundcover</a></summary>`,
      "<p>",
      "",
      `- PR: #${pullRequest.number}`,
    ];
    if (traceId) {
      lines.push(`- Trace ID: \`${traceId}\``);
    }
    lines.push(`- Workflow run: [View run](${runUrl})`, "", "</p>", "</details>");
    const commentBody = lines.join("\n");

    try {
      await upsertPrTraceComment(context, octokit, { prNumber: pullRequest.number, body: commentBody });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      core.info(`Failed to upsert PR trace comment for #${pullRequest.number}: ${message}`);
    }
  }
}

function parsePositiveInteger(inputName: string, raw: string): number | undefined {
  if (raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${inputName} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/** Defaults to true. A typo must not silently pick a side: the run would be reported twice, or not at all. */
function parseSendTraces(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value !== "" && value !== "true" && value !== "false") {
    throw new Error(`sendTraces must be true or false, got "${raw}"`);
  }
  return value !== "false";
}

async function run(): Promise<void> {
  try {
    const otlpEndpoint = core.getInput("groundcoverEndpoint");
    const otlpHeaders = core.getInput("otlpHeaders");
    const apiKey = core.getInput("apiKey");
    const resolvedOtlpHeaders = resolveOtlpHeaders(otlpHeaders, apiKey);
    const otelServiceName = core.getInput("otelServiceName") || process.env["OTEL_SERVICE_NAME"] || "";
    const runId = Number.parseInt(core.getInput("runId") || `${context.runId}`, 10);
    const extraAttributes = stringToRecord(core.getInput("extraAttributes"));
    const ignoredAttributes = SOURCE_ATTRIBUTES.filter((key) => key in extraAttributes);
    if (ignoredAttributes.length > 0) {
      core.warning(
        `extraAttributes can't set ${ignoredAttributes.join(", ")}: groundcover always shows this action's data with source=ci.`,
      );
    }
    const lockedAttributes = RUN_IDENTITY_ATTRIBUTES.filter((key) => key in extraAttributes);
    if (lockedAttributes.length > 0) {
      core.warning(
        `extraAttributes can't set ${lockedAttributes.join(", ")}: cicd.pipeline.name is the workload, gc.instance is the run id and the namespace is the repository (owner/repo).`,
      );
    }
    const testResultsGlob = core.getInput("testResultsGlob");
    const testResultsArtifactPrefix = core.getInput("testResultsArtifactPrefix");
    const maxFailureMessageLength = parsePositiveInteger(
      "maxFailureMessageLength",
      core.getInput("maxFailureMessageLength"),
    );
    const exportLogs = core.getInput("exportLogs") === "true";
    const sendTraces = parseSendTraces(core.getInput("sendTraces"));
    const env = core.getInput("env") || undefined;
    const workload = core.getInput("workload") || undefined;
    const ghToken = core.getInput("githubToken") || process.env["GITHUB_TOKEN"] || "";
    const traceparent = core.getInput("traceparent") || undefined;
    const groundcoverBaseUrl = core.getInput("groundcoverBaseUrl") || "https://app.groundcover.com";
    const commentOnPr = core.getInput("commentOnPr") === "true";
    const groundcoverDuration = core.getInput("groundcoverDuration") || "Last 6 hours";
    const groundcoverBackendId = core.getInput("groundcoverBackendId") || undefined;
    const groundcoverTenantUUID = core.getInput("groundcoverTenantUUID") || undefined;
    const attributeNames: AttributeNames = parseAttributeNames(core.getInput("attributeNames"));

    if (!sendTraces && traceparent) {
      core.warning(
        "traceparent is ignored when sendTraces is false: the GitHub App's webhook sends the run in a trace of its own.",
      );
    }
    if (!sendTraces && testResultsGlob) {
      core.warning(
        "testResultsGlob is ignored when sendTraces is false: its totals go on the run's span. Use testResultsArtifactPrefix to send tests.",
      );
    }

    if (apiKey) core.setSecret(apiKey);
    core.setSecret(resolvedOtlpHeaders);

    const traceLinkOptions: TraceLinkOptions = {
      duration: groundcoverDuration,
      ...(groundcoverBackendId ? { backendId: groundcoverBackendId } : {}),
      ...(groundcoverTenantUUID ? { tenantUUID: groundcoverTenantUUID } : {}),
    };

    core.info("Use Github API to fetch workflow run");
    const attempt = attemptToExport(runId);
    const workflowRun = await fetchWorkflowRun(ghToken, runId, attempt);

    if (commentOnPr) {
      core.info("Post early PR comment with groundcover link");
      await commentUnlessNewerAttempt(ghToken, workflowRun, attempt, groundcoverBaseUrl, traceLinkOptions);
    }

    core.info("Use Github API to fetch workflow details");
    const { jobs, jobAnnotations, jobLogs, prLabels } = await fetchGithubDetails(
      ghToken,
      runId,
      attempt,
      workflowRun,
      exportLogs,
      sendTraces,
    );

    let testReportsByJobId: Record<number, TestReport[]> = {};
    if (testResultsArtifactPrefix) {
      core.info(`Collect test results from run artifacts prefixed "${testResultsArtifactPrefix}"`);
      const octokit = getOctokit(ghToken);
      testReportsByJobId = await collectTestCasesFromArtifacts(
        context,
        octokit,
        runId,
        testResultsArtifactPrefix,
        jobs,
        workflowRun,
        maxFailureMessageLength,
        sendTraces,
      );
    }

    const allTestCases = Object.values(testReportsByJobId)
      .flat()
      .flatMap((report) => report.cases);
    const testResults =
      (sendTraces ? await findTestResultsSummary(testResultsGlob) : undefined) ??
      (allTestCases.length > 0 ? summarizeTestCases(allTestCases) : undefined);

    const defaultBranch = await fetchDefaultBranch(ghToken);

    core.info(`Create tracer provider for ${otlpEndpoint}`);
    const workloadName = workload || workflowRun.name || `${workflowRun.workflow_id}`;
    const attributes: Attributes = {
      [ATTR_SERVICE_NAME]: otelServiceName || workflowRun.name || `${workflowRun.workflow_id}`,
      [ATTR_SERVICE_INSTANCE_ID]: [
        workflowRun.repository.full_name,
        `${workflowRun.workflow_id}`,
        `${workflowRun.id}`,
        `${workflowRun.run_attempt ?? 1}`,
      ].join("/"),
      [ATTR_SERVICE_VERSION]: workflowRun.head_sha,
      ...runContextToResource(workflowRun, defaultBranch, attributeNames),
      workload: workloadName,
      "groundcover.github_action.name": "groundcover-github-action",
      "groundcover.github_action.version": ACTION_VERSION,
      ...(env ? { env } : {}),
      ...Object.fromEntries(Object.entries(extraAttributes).filter(([key]) => key !== "k8s.namespace.name")),
      // After extraAttributes, which can't change them. extraAttributes may set workload, and
      // cicd.pipeline.name follows it.
      "cicd.pipeline.name": extraAttributes["workload"] || workloadName,
      // groundcover shows gc.instance as the instance.
      "gc.instance": String(workflowRun.id),
      // groundcover shows service.namespace as the namespace.
      "service.namespace": workflowRun.repository.full_name,
    };
    const provider = createTracerProvider(otlpEndpoint, resolvedOtlpHeaders, attributes);

    const hasLogs = exportLogs && Object.keys(jobLogs).length > 0;
    const hasAnnotations = Object.values(jobAnnotations).some((annotations) => annotations.length > 0);
    // Failed test cases ship their output as span-correlated log records even
    // when job-log export is off, so those also need a logger provider.
    const hasFailedTestCases = allTestCases.some(
      (testCase) => testCase.status === "failed" || testCase.status === "error",
    );
    const loggerProvider =
      hasLogs || hasAnnotations || hasFailedTestCases
        ? createLoggerProvider(otlpEndpoint, resolvedOtlpHeaders, attributes)
        : undefined;

    const parentContext = extractParentContext(sendTraces ? traceparent : undefined);

    core.info(`Trace workflow run for ${runId} and export to ${otlpEndpoint}`);
    const traceId = await traceWorkflowRun(
      workflowRun,
      jobs,
      jobAnnotations,
      prLabels,
      parentContext,
      testResults,
      jobLogs,
      testReportsByJobId,
      attributeNames,
      // The queue holds the records of a few hundred jobs at most, so each job's go out before the next's.
      // A failed send loses that job's logs, not the rest of the run's trace.
      loggerProvider
        ? () =>
            loggerProvider.forceFlush().catch((error: unknown) => {
              core.warning(
                `Failed to send a job's log records: ${error instanceof Error ? error.message : String(error)}`,
              );
            })
        : undefined,
      sendTraces,
    );

    core.setOutput("traceId", traceId);
    core.info(`traceId: ${traceId}`);

    core.info("Flush and shutdown providers");
    await provider.forceFlush();
    if (loggerProvider) {
      await loggerProvider.forceFlush();
    }

    if (commentOnPr) {
      core.info("Update PR comment with trace ID");
      await commentUnlessNewerAttempt(ghToken, workflowRun, attempt, groundcoverBaseUrl, traceLinkOptions, traceId);
    }

    await provider.shutdown();
    if (loggerProvider) {
      await loggerProvider.shutdown();
    }
    core.info("Providers shutdown");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    core.setFailed(message);
  }
}

export { run, isOctokitError, resolveOtlpHeaders, buildTracesUrl, buildPrTracesUrl };
