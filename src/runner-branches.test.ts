import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { RequestError } from "@octokit/request-error";
import {
  aJobContext,
  aNumber,
  aPullRequest,
  aRepository,
  aSha,
  aTestName,
  aWorkflowRun,
  unique,
} from "./__fixtures__/builders";

const core = {
  getInput: jest.fn<(name: string) => string>(),
  setOutput: jest.fn<(name: string, value: string) => void>(),
  setFailed: jest.fn<(message: string) => void>(),
  setSecret: jest.fn<(value: string) => void>(),
  info: jest.fn<(message: string | number) => void>(),
  warning: jest.fn<(message: string) => void>(),
};

const github = {
  context: {
    runId: 123,
    runAttempt: 1,
    repo: { owner: "o", repo: "r" },
    payload: {} as {
      repository?: { default_branch?: string };
      workflow_run?: { id?: number; run_attempt?: number };
    },
  },
  getOctokit: jest.fn(() => ({ mocked: true })),
};

const getWorkflowRun = jest.fn<() => Promise<unknown>>();
const listJobsForWorkflowRun = jest.fn<() => Promise<unknown>>();
const getJobsAnnotations = jest.fn<() => Promise<unknown>>();
const getJobsLogs = jest.fn<() => Promise<unknown>>();
const getPRsLabels = jest.fn<() => Promise<unknown>>();
const getDefaultBranch = jest.fn<() => Promise<string>>();
const listWorkflowRunArtifacts = jest.fn<() => Promise<unknown>>().mockResolvedValue([]);
const downloadArtifactZip = jest.fn<() => Promise<unknown>>();
const collectTestCasesFromArtifacts = jest.fn<() => Promise<Record<number, unknown[]>>>().mockResolvedValue({});
const upsertPrTraceComment = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const createTracerProvider = jest.fn(() => ({
  forceFlush: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  shutdown: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
}));
const loggerForceFlush = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const loggerShutdown = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const createLoggerProvider = jest.fn(() => ({
  forceFlush: loggerForceFlush,
  shutdown: loggerShutdown,
}));
const extractParentContext = jest.fn<() => undefined>(() => undefined);
const stringToRecord = jest.fn<() => Record<string, string>>(() => ({}));
const traceWorkflowRun = jest.fn<(...args: unknown[]) => Promise<string>>(() => Promise.resolve("trace-id"));
const findTestResultsSummary = jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined);

jest.unstable_mockModule("@actions/core", () => core);
jest.unstable_mockModule("@actions/github", () => github);
jest.unstable_mockModule("./github.js", () => ({
  getWorkflowRun,
  listJobsForWorkflowRun,
  getJobsAnnotations,
  getJobsLogs,
  getPRsLabels,
  getDefaultBranch,
  listWorkflowRunArtifacts,
  downloadArtifactZip,
  upsertPrTraceComment,
}));
jest.unstable_mockModule("./tracer.js", () => ({
  createTracerProvider,
  createLoggerProvider,
  extractParentContext,
  SOURCE_ATTRIBUTES: ["telemetry.sdk.name", "gc_source_type", "source_type", "source"],
  stringToRecord,
}));
jest.unstable_mockModule("./trace/workflow.js", () => ({ traceWorkflowRun }));
const summarizeTestCases = jest.fn(() => ({
  suites: 1,
  total: 2,
  passed: 1,
  failed: 1,
  skipped: 0,
  errors: 0,
  duration: 4,
}));
jest.unstable_mockModule("./test-results.js", () => ({ findTestResultsSummary, summarizeTestCases }));
jest.unstable_mockModule("./test-artifacts.js", () => ({ collectTestCasesFromArtifacts }));
jest.unstable_mockModule("../package.json", () => ({ version: "0.0.0-test" }));

const { run, resolveOtlpHeaders, buildTracesUrl, buildPrTracesUrl } = await import("./runner.js");

/** groundcover's traces page reads `filters` as a JSON list, URL-encoded once more inside the query string. */
function changeFilter(prNumber: number): string {
  return encodeURIComponent(JSON.stringify([`vcs.change.id:${prNumber}`]));
}

function linkInComment(prNumber: number): URL {
  const call = upsertPrTraceComment.mock.calls
    .map((args) => (args as unknown[])[2] as { prNumber: number; body: string })
    .findLast((comment) => comment.prNumber === prNumber);
  const href = call ? /href="([^"]+)"/.exec(call.body)?.[1] : undefined;
  if (!href) throw new Error(`no trace link in the comment on PR ${prNumber}`);
  return new URL(href);
}

describe("run branch coverage", () => {
  beforeEach(() => {
    core.getInput.mockReset();
    core.setOutput.mockReset();
    core.setFailed.mockReset();
    core.setSecret.mockReset();
    core.info.mockReset();
    github.getOctokit.mockClear();
    getWorkflowRun.mockReset();
    listJobsForWorkflowRun.mockReset();
    getJobsAnnotations.mockReset();
    getJobsLogs.mockReset();
    getPRsLabels.mockReset();
    upsertPrTraceComment.mockClear();
    createTracerProvider.mockClear();
    createLoggerProvider.mockClear();
    loggerForceFlush.mockClear();
    loggerShutdown.mockClear();
    extractParentContext.mockClear();
    stringToRecord.mockClear();
    traceWorkflowRun.mockClear();
    findTestResultsSummary.mockReset();
    findTestResultsSummary.mockResolvedValue(undefined);
    collectTestCasesFromArtifacts.mockReset();
    collectTestCasesFromArtifacts.mockResolvedValue({});
    summarizeTestCases.mockClear();
    getJobsLogs.mockResolvedValue({});
    delete process.env["OTEL_SERVICE_NAME"];
    delete process.env["GITHUB_TOKEN"];
  });

  it("still outputs the trace id and fails nothing when sending a job's logs fails", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({ 10: "job logs" });
    getPRsLabels.mockResolvedValue({});
    const failure = `export failed ${unique()}`;
    loggerForceFlush.mockRejectedValueOnce(new Error(failure));
    traceWorkflowRun.mockImplementationOnce(async (...args: unknown[]) => {
      await (args[9] as () => Promise<void>)();
      return "trace-id";
    });

    await run();

    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
    expect(core.setFailed).not.toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining(failure));
  });

  it("exports job logs when exportLogs is enabled", async () => {
    const repository = aRepository();
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository,
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({ 10: "job logs" });
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(getJobsLogs).toHaveBeenCalledWith(github.context, { mocked: true }, [{ id: 10 }]);
    expect(traceWorkflowRun).toHaveBeenCalledWith(
      expect.any(Object),
      [{ id: 10 }],
      {},
      {},
      undefined,
      undefined,
      {
        10: "job logs",
      },
      {},
      "both",
      expect.any(Function),
      true,
    );
    expect(createLoggerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({
        "github.repository": repository.full_name,
      }),
    );
    expect(loggerForceFlush).toHaveBeenCalledTimes(1);
    expect(loggerShutdown).toHaveBeenCalledTimes(1);
  });

  it("does not create a logger provider when exportLogs is enabled but no job logs exist", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(createLoggerProvider).not.toHaveBeenCalled();
    expect(loggerForceFlush).not.toHaveBeenCalled();
    expect(loggerShutdown).not.toHaveBeenCalled();
  });

  it("flushes and shuts down logger provider during provider lifecycle", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({ 10: "job logs" });
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(loggerForceFlush).toHaveBeenCalledTimes(1);
    expect(loggerShutdown).toHaveBeenCalledTimes(1);
  });

  it("logs and continues when job log export fails", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockRejectedValue(new Error("log download failed"));
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.info).toHaveBeenCalledWith("Failed to get job logs: log download failed");
    expect(traceWorkflowRun).toHaveBeenCalledWith(
      expect.any(Object),
      [{ id: 10 }],
      {},
      {},
      undefined,
      undefined,
      {},
      {},
      "both",
      undefined,
      true,
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("stringifies non-Error job log failures", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "exportLogs") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    const nonErrorThrower = (function* (): Generator<never, never, unknown> {
      yield undefined as never;
      return undefined as never;
    })();
    getJobsLogs.mockImplementationOnce(() => {
      const result = nonErrorThrower.throw(null);
      return result as never;
    });
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.info).toHaveBeenCalledWith("Failed to get job logs: null");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("uses environment and workflow fallbacks for tracer attributes", async () => {
    const repository = aRepository();
    process.env["OTEL_SERVICE_NAME"] = "svc-from-env";
    process.env["GITHUB_TOKEN"] = "token-from-env";

    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "extraAttributes") return "team=platform";
      if (name === "env") return "prod";
      if (name === "traceparent") return "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01";
      return "";
    });
    const workflowRun = {
      id: 11,
      workflow_id: 22,
      run_attempt: undefined,
      name: null,
      head_sha: "abc",
      repository,
      pull_requests: null,
      updated_at: "2024-01-01T00:00:00Z",
    };
    getWorkflowRun.mockResolvedValue(workflowRun);
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(github.getOctokit).toHaveBeenCalledWith("token-from-env");
    expect(getPRsLabels).toHaveBeenCalledWith(github.context, { mocked: true }, []);
    expect(findTestResultsSummary).toHaveBeenCalledWith("");
    expect(stringToRecord).toHaveBeenCalledWith("team=platform");
    expect(extractParentContext).toHaveBeenCalledWith("00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01");
    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({
        "service.name": "svc-from-env",
        // A run with no attempt counts as its first.
        "service.instance.id": `${repository.full_name}/${workflowRun.workflow_id}/${workflowRun.id}/1`,
        "github.repository": repository.full_name,
        "service.version": "abc",
        workload: "22",
        "cicd.pipeline.name": "22",
        "gc.instance": String(workflowRun.id),
        env: "prod",
        "groundcover.github_action.name": "groundcover-github-action",
        "groundcover.github_action.version": "0.0.0-test",
      }),
    );
    expect(core.setSecret).toHaveBeenCalledWith("gc-secret");
    expect(core.setSecret).toHaveBeenCalledWith("Authorization=Bearer gc-secret");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("warns that extraAttributes can't set the source attributes", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "extraAttributes") return "source=mine,gc_source_type=x,team=platform";
      return "";
    });
    stringToRecord.mockReturnValueOnce({ source: "mine", gc_source_type: "x", team: "platform" });
    getWorkflowRun.mockResolvedValue({
      id: 11,
      workflow_id: 22,
      run_attempt: 1,
      name: "wf",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: null,
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.warning).toHaveBeenCalledWith(
      "extraAttributes can't set gc_source_type, source: groundcover always shows this action's data with source=ci.",
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("keeps cicd.pipeline.name and gc.instance from the run, and warns when extraAttributes sets them", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "workload") return "payments";
      if (name === "extraAttributes") return "cicd.pipeline.name=other,gc.instance=x,team=platform";
      return "";
    });
    stringToRecord.mockReturnValueOnce({ "cicd.pipeline.name": "other", "gc.instance": "x", team: "platform" });
    getWorkflowRun.mockResolvedValue({
      id: 11,
      workflow_id: 22,
      run_attempt: 1,
      name: "wf",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: null,
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.warning).toHaveBeenCalledWith(
      "extraAttributes can't set cicd.pipeline.name, gc.instance: cicd.pipeline.name is the workload, gc.instance is the run id and the namespace is the repository (owner/repo).",
    );
    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({ "cicd.pipeline.name": "payments", "gc.instance": "11", team: "platform" }),
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("sets the namespace to the repository as owner/repo, and extraAttributes can't change it", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "extraAttributes") return "service.namespace=a,k8s.namespace.name=b,team=platform";
      return "";
    });
    stringToRecord.mockReturnValueOnce({ "service.namespace": "a", "k8s.namespace.name": "b", team: "platform" });
    const repository = aRepository();
    getWorkflowRun.mockResolvedValue({
      id: 11,
      workflow_id: 22,
      run_attempt: 1,
      name: "wf",
      head_sha: "abc",
      repository,
      pull_requests: null,
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.warning).toHaveBeenCalledWith(
      "extraAttributes can't set service.namespace, k8s.namespace.name: cicd.pipeline.name is the workload, gc.instance is the run id and the namespace is the repository (owner/repo).",
    );
    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({ "service.namespace": repository.full_name, team: "platform" }),
    );
    expect(createTracerProvider).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ "k8s.namespace.name": expect.anything() }),
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("names the pipeline after a workload that extraAttributes sets", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      if (name === "workload") return "payments";
      if (name === "extraAttributes") return "workload=billing";
      return "";
    });
    stringToRecord.mockReturnValueOnce({ workload: "billing" });
    core.warning.mockClear();
    getWorkflowRun.mockResolvedValue({
      id: 11,
      workflow_id: 22,
      run_attempt: 1,
      name: "wf",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: null,
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({ workload: "billing", "cicd.pipeline.name": "billing" }),
    );
    expect(core.warning).not.toHaveBeenCalled();
  });

  it("derives Authorization header from apiKey input", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.any(Object),
    );
    expect(core.setSecret).toHaveBeenCalledWith("gc-secret");
    expect(core.setSecret).toHaveBeenCalledWith("Authorization=Bearer gc-secret");
  });

  it("prefers explicit inputs for service name, workload, headers, and run id", async () => {
    const repository = aRepository();
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "apiKey") return "gc-secret";
      if (name === "otelServiceName") return "svc-input";
      if (name === "workload") return "payments";
      if (name === "githubToken") return "token-input";
      if (name === "runId") return "789";
      return "";
    });
    const workflowRun = {
      id: 1,
      workflow_id: 2,
      run_attempt: 3,
      name: "CI",
      head_sha: "abc",
      repository,
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    };
    getWorkflowRun.mockResolvedValue(workflowRun);
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(github.getOctokit).toHaveBeenCalledWith("token-input");
    expect(getWorkflowRun).toHaveBeenCalledWith(github.context, { mocked: true }, 789, undefined);
    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "auth=token",
      expect.objectContaining({
        "service.name": "svc-input",
        workload: "payments",
        "cicd.pipeline.name": "payments",
        "gc.instance": String(workflowRun.id),
        "service.instance.id": `${repository.full_name}/${workflowRun.workflow_id}/${workflowRun.id}/${workflowRun.run_attempt}`,
      }),
    );
    expect(core.setSecret).toHaveBeenCalledWith("gc-secret");
    expect(core.setSecret).toHaveBeenCalledWith("auth=token");
  });

  it("fails when neither otlpHeaders nor apiKey is provided", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      return "";
    });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith("Either otlpHeaders or apiKey is required");
  });

  it("falls back to workflow name for service name and stringifies non-Error failures", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "Workflow Name",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});
    const nonErrorThrower = (function* (): Generator<never, never, unknown> {
      yield undefined as never;
      return undefined as never;
    })();
    createTracerProvider.mockImplementationOnce(() => {
      const result = nonErrorThrower.throw({ code: "EFAIL" });
      return result as never;
    });

    await run();

    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({
        "service.name": "Workflow Name",
      }),
    );
    expect(core.setFailed).toHaveBeenCalledWith('{"code":"EFAIL"}');
  });

  it("falls back to workflow id when neither input, env, nor workflow name exist", async () => {
    const repository = aRepository();
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "apiKey") return "gc-secret";
      return "";
    });
    const workflowRun = {
      id: 4,
      workflow_id: 99,
      run_attempt: 2,
      name: null,
      head_sha: "def",
      repository,
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    };
    getWorkflowRun.mockResolvedValue(workflowRun);
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(createTracerProvider).toHaveBeenCalledWith(
      "https://localhost",
      "Authorization=Bearer gc-secret",
      expect.objectContaining({
        "service.name": String(workflowRun.workflow_id),
        workload: String(workflowRun.workflow_id),
        "service.instance.id": `${repository.full_name}/${workflowRun.workflow_id}/${workflowRun.id}/${workflowRun.run_attempt}`,
      }),
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("logs and continues when job annotations throw an Octokit-style error", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockRejectedValue(
      new RequestError("annotations forbidden", 403, {
        response: { headers: {}, status: 403, url: "", data: {} },
        request: { method: "GET", url: "/test", headers: {} },
      }),
    );
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.info).toHaveBeenCalledWith("Failed to get job annotations: annotations forbidden");
    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("logs and continues when PR labels throw an Octokit-style error", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 7 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockRejectedValue(
      new RequestError("labels unavailable", 404, {
        response: { headers: {}, status: 404, url: "", data: {} },
        request: { method: "GET", url: "/test", headers: {} },
      }),
    );

    await run();

    expect(core.info).toHaveBeenCalledWith("Failed to get PRs labels: labels unavailable");
    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("does not post PR comments when commentOnPr is disabled", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 42,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 7 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).not.toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
  });

  it("posts early comment without trace ID then updates with trace ID after export", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 42,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      html_url: "https://github.com/o/r/actions/runs/42",
      pull_requests: [{ number: 7 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalledTimes(2);
    const earlyBody = (upsertPrTraceComment.mock.calls[0] as unknown[])[2] as { body: string };
    const finalBody = (upsertPrTraceComment.mock.calls[1] as unknown[])[2] as { body: string };
    expect(earlyBody.body).not.toContain("Trace ID");
    expect(earlyBody.body).toContain("Open in groundcover");
    expect(finalBody.body).toContain("Trace ID: `trace-id`");
    expect(finalBody.body).toContain("Open in groundcover");
  });

  it("upserts a PR comment with trace details when workflow run is linked to PRs", async () => {
    const firstPr = aNumber();
    const secondPr = aNumber();
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 42,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      html_url: "https://github.com/o/r/actions/runs/42",
      pull_requests: [{ number: firstPr }, { number: secondPr }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalledTimes(4);

    // Early comment (no trace ID)
    expect(upsertPrTraceComment).toHaveBeenNthCalledWith(
      1,
      github.context,
      { mocked: true },
      {
        prNumber: firstPr,
        body: expect.not.stringContaining("Trace ID"),
      },
    );
    expect(upsertPrTraceComment).toHaveBeenNthCalledWith(
      2,
      github.context,
      { mocked: true },
      {
        prNumber: secondPr,
        body: expect.not.stringContaining("Trace ID"),
      },
    );

    // Final comment (with trace ID)
    expect(upsertPrTraceComment).toHaveBeenNthCalledWith(
      3,
      github.context,
      { mocked: true },
      {
        prNumber: firstPr,
        body: expect.stringContaining("Trace ID: `trace-id`"),
      },
    );
    expect(upsertPrTraceComment).toHaveBeenNthCalledWith(
      4,
      github.context,
      { mocked: true },
      {
        prNumber: secondPr,
        body: expect.stringContaining("Trace ID: `trace-id`"),
      },
    );
    expect(linkInComment(firstPr).searchParams.get("filters")).toBe(changeFilter(firstPr));
  });

  it("uses custom groundcover base URL for the trace link in PR comment", async () => {
    const prNumber = aNumber();
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      if (name === "groundcoverBaseUrl") return "https://gc.example.com/custom/";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 77,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: prNumber }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalledWith(
      github.context,
      { mocked: true },
      {
        prNumber,
        body: expect.stringContaining("https://gc.example.com/custom/traces?"),
      },
    );
    expect(linkInComment(prNumber).searchParams.get("filters")).toBe(changeFilter(prNumber));
  });

  it("adds optional backend and tenant params to PR comment trace link", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      if (name === "groundcoverBackendId") return "groundcover";
      if (name === "groundcoverTenantUUID") return "a038dbeb-8971-33fa-aede-b11ad2731d36";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 78,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 11 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalledWith(
      github.context,
      { mocked: true },
      {
        prNumber: 11,
        body: expect.stringContaining("backendId=groundcover&tenantUUID=a038dbeb-8971-33fa-aede-b11ad2731d36"),
      },
    );
  });

  it("logs and continues when upserting PR comment fails", async () => {
    upsertPrTraceComment.mockRejectedValueOnce(new Error("permission denied"));
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 42,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 7 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(core.info).toHaveBeenCalledWith("Failed to upsert PR trace comment for #7: permission denied");
    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("continues commenting remaining PRs when one PR comment upsert fails", async () => {
    upsertPrTraceComment.mockRejectedValueOnce(new Error("first failed"));
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 52,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 7 }, { number: 8 }],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalledTimes(4);
    expect(core.info).toHaveBeenCalledWith("Failed to upsert PR trace comment for #7: first failed");
    expect(core.setOutput).toHaveBeenCalledWith("traceId", "trace-id");
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("does not attempt PR comments when workflow run has no pull requests", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      if (name === "commentOnPr") return "true";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 44,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});

    await run();

    expect(upsertPrTraceComment).not.toHaveBeenCalled();
  });

  it("fails when job annotations throw a non-Octokit error", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockRejectedValue(new Error("boom"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith("boom");
  });

  it("fails when PR labels throw a non-Octokit error", async () => {
    core.getInput.mockImplementation((name: string) => {
      if (name === "groundcoverEndpoint") return "https://localhost";
      if (name === "otlpHeaders") return "auth=token";
      return "";
    });
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [{ number: 7 }],
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockRejectedValue(new Error("label boom"));

    await run();

    expect(core.setFailed).toHaveBeenCalledWith("label boom");
  });
});

describe("resolveOtlpHeaders", () => {
  it("prefers explicit otlpHeaders over apiKey", () => {
    expect(resolveOtlpHeaders("authorization=custom", "gc-secret")).toBe("authorization=custom");
  });

  it("builds Authorization bearer header from apiKey", () => {
    expect(resolveOtlpHeaders("", "gc-secret")).toBe("Authorization=Bearer gc-secret");
  });
});

describe("buildTracesUrl", () => {
  it("normalizes trailing slash and appends traces path", () => {
    expect(buildTracesUrl("https://app.groundcover.com/")).toBe("https://app.groundcover.com/traces");
    expect(buildTracesUrl("https://gc.example.com/custom")).toBe("https://gc.example.com/custom/traces");
  });
});

describe("buildPrTracesUrl", () => {
  it("filters the traces URL on the change id", () => {
    const prNumber = aNumber();
    const duration = "Last 6 hours";

    const url = new URL(buildPrTracesUrl("https://gc.example.com/custom/", prNumber, { duration }));

    expect(`${url.origin}${url.pathname}`).toBe("https://gc.example.com/custom/traces");
    expect(url.searchParams.get("duration")).toBe(duration);
    expect(url.searchParams.get("filters")).toBe(changeFilter(prNumber));
  });

  it("adds optional backend and tenant parameters", () => {
    const backendId = `backend-${unique()}`;
    const tenantUUID = crypto.randomUUID();

    const url = new URL(
      buildPrTracesUrl("https://app.groundcover.com", aNumber(), { duration: "Last 6 hours", backendId, tenantUUID }),
    );

    expect(url.searchParams.get("backendId")).toBe(backendId);
    expect(url.searchParams.get("tenantUUID")).toBe(tenantUUID);
  });
});

describe("run with testResultsArtifactPrefix", () => {
  beforeEach(() => {
    core.getInput.mockReset();
    core.setFailed.mockReset();
    getWorkflowRun.mockReset();
    listJobsForWorkflowRun.mockReset();
    getJobsAnnotations.mockReset();
    getJobsLogs.mockReset();
    getJobsLogs.mockResolvedValue({});
    getPRsLabels.mockReset();
    traceWorkflowRun.mockClear();
    findTestResultsSummary.mockReset();
    findTestResultsSummary.mockResolvedValue(undefined);
    collectTestCasesFromArtifacts.mockReset();
    summarizeTestCases.mockClear();
  });

  function mockRun(inputs: Record<string, string>): void {
    core.getInput.mockImplementation((name: string) => inputs[name] ?? "");
    getWorkflowRun.mockResolvedValue({
      id: 1,
      workflow_id: 2,
      run_attempt: 1,
      name: "CI",
      head_sha: "abc",
      repository: aRepository(),
      pull_requests: [],
      updated_at: "2024-01-01T00:00:00Z",
    });
    listJobsForWorkflowRun.mockResolvedValue([{ id: 10 }]);
    getJobsAnnotations.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});
  }

  it("collects test cases from artifacts, summarizes them, and forwards them per job", async () => {
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
    });
    const firstTest = aTestName();
    const secondTest = aTestName();
    const reports = { 10: [{ name: aTestName(), cases: [{ name: firstTest }, { name: secondTest }] }] };
    collectTestCasesFromArtifacts.mockResolvedValue(reports);

    await run();

    expect(collectTestCasesFromArtifacts).toHaveBeenCalledWith(
      github.context,
      { mocked: true },
      123,
      "test-reports-",
      [{ id: 10 }],
      expect.anything(),
      undefined,
      true,
    );
    expect(summarizeTestCases).toHaveBeenCalledWith([{ name: firstTest }, { name: secondTest }]);
    expect(traceWorkflowRun).toHaveBeenCalledWith(
      expect.any(Object),
      [{ id: 10 }],
      {},
      {},
      undefined,
      expect.objectContaining({ total: 2 }),
      {},
      reports,
      "both",
      undefined,
      true,
    );
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it("leaves the run's spans to the webhook when sendTraces is false", async () => {
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      sendTraces: "false",
      traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      testResultsGlob: "reports/*.xml",
    });

    findTestResultsSummary.mockRejectedValueOnce(new Error("unreadable report"));

    await run();

    expect(traceWorkflowRun.mock.calls[0]?.at(-1)).toBe(false);
    expect(extractParentContext).toHaveBeenCalledWith(undefined);
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("traceparent is ignored"));
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining("testResultsGlob is ignored"));
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it.each([
    { sendTraces: "true", labelsOf: [7] },
    { sendTraces: "False", labelsOf: [] },
  ])(
    "asks for the labels of pull requests $labelsOf when sendTraces is $sendTraces",
    async ({ sendTraces, labelsOf }) => {
      mockRun({ groundcoverEndpoint: "https://localhost", apiKey: "gc-secret", sendTraces });
      getWorkflowRun.mockResolvedValue({ ...aWorkflowRun(), pull_requests: [{ number: 7 }] });

      await run();

      expect(getPRsLabels).toHaveBeenCalledWith(expect.anything(), expect.anything(), labelsOf);
    },
  );

  it.each([
    { sendTraces: "true", fetched: "every job", carriedOverToo: true },
    { sendTraces: "false", fetched: "only the jobs that ran again", carriedOverToo: false },
  ])(
    "fetches the logs and annotations of $fetched when sendTraces is $sendTraces",
    async ({ sendTraces, carriedOverToo }) => {
      mockRun({ groundcoverEndpoint: "https://localhost", apiKey: "gc-secret", exportLogs: "true", sendTraces });
      getWorkflowRun.mockResolvedValue({ ...aWorkflowRun(), run_started_at: "2024-01-01T01:00:00Z" });
      const carriedOver = { id: aNumber(), completed_at: "2024-01-01T00:10:00Z" };
      const ranAgain = { id: aNumber(), completed_at: "2024-01-01T01:10:00Z" };
      listJobsForWorkflowRun.mockResolvedValue([carriedOver, ranAgain]);

      await run();

      const expected = carriedOverToo ? [carriedOver, ranAgain] : [ranAgain];
      expect(getJobsLogs).toHaveBeenCalledWith(expect.anything(), expect.anything(), expected);
      expect(getJobsAnnotations).toHaveBeenCalledWith(expect.anything(), expect.anything(), expected);
    },
  );

  it("fails the run on a sendTraces that is neither true nor false", async () => {
    mockRun({ groundcoverEndpoint: "https://localhost", apiKey: "gc-secret", sendTraces: "no" });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining("sendTraces"));
  });

  it("caps failure messages at the configured length", async () => {
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
      maxFailureMessageLength: "8192",
    });
    collectTestCasesFromArtifacts.mockResolvedValue({});

    await run();

    expect(collectTestCasesFromArtifacts).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      8192,
      true,
    );
  });

  it("fails the run on a failure-message length that is not a positive integer", async () => {
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
      maxFailureMessageLength: "64k",
    });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining("maxFailureMessageLength"));
    expect(collectTestCasesFromArtifacts).not.toHaveBeenCalled();
  });

  it("prefers the glob summary over the artifact-derived one", async () => {
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
      testResultsGlob: "reports/*.xml",
    });
    const passingTest = aTestName();
    const reports = { 10: [{ name: aTestName(), cases: [{ name: passingTest }] }] };
    collectTestCasesFromArtifacts.mockResolvedValue(reports);
    const globSummary = { suites: 9, total: 9, passed: 9, failed: 0, skipped: 0, errors: 0, duration: 1 };
    findTestResultsSummary.mockResolvedValue(globSummary as never);

    await run();

    expect(summarizeTestCases).not.toHaveBeenCalled();
    expect(traceWorkflowRun).toHaveBeenCalledWith(
      expect.any(Object),
      [{ id: 10 }],
      {},
      {},
      undefined,
      globSummary,
      {},
      reports,
      "both",
      undefined,
      true,
    );
  });

  it("skips artifact collection when the prefix input is empty", async () => {
    mockRun({ groundcoverEndpoint: "https://localhost", apiKey: "gc-secret" });

    await run();

    expect(collectTestCasesFromArtifacts).not.toHaveBeenCalled();
    expect(summarizeTestCases).not.toHaveBeenCalled();
  });

  it("creates a logger provider for failed test cases even when job-log export is off", async () => {
    createLoggerProvider.mockClear();
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
    });
    collectTestCasesFromArtifacts.mockResolvedValue({
      10: [{ name: aTestName(), cases: [{ name: aTestName(), status: "failed" }] }],
    });

    await run();

    expect(createLoggerProvider).toHaveBeenCalledTimes(1);
  });

  it("creates no logger provider when all test cases passed and job-log export is off", async () => {
    createLoggerProvider.mockClear();
    mockRun({
      groundcoverEndpoint: "https://localhost",
      apiKey: "gc-secret",
      testResultsArtifactPrefix: "test-reports-",
    });
    collectTestCasesFromArtifacts.mockResolvedValue({
      10: [{ name: aTestName(), cases: [{ name: aTestName(), status: "passed" }] }],
    });

    await run();

    expect(createLoggerProvider).not.toHaveBeenCalled();
  });
});

describe("run context on the resource", () => {
  beforeEach(() => {
    core.getInput.mockReset();
    core.setFailed.mockReset();
    getWorkflowRun.mockReset();
    listJobsForWorkflowRun.mockReset();
    listJobsForWorkflowRun.mockResolvedValue([]);
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});
    getDefaultBranch.mockReset();
    createTracerProvider.mockClear();
    traceWorkflowRun.mockClear();
    github.context.payload = {};
  });

  const defaultBranch = "main";
  const otherBranch = `branch-${unique()}`;

  function mockInputs(inputs: Record<string, string> = {}): void {
    const all: Record<string, string> = { groundcoverEndpoint: "https://localhost", apiKey: "gc-secret", ...inputs };
    core.getInput.mockImplementation((name: string) => all[name] ?? "");
  }

  function resource(): Record<string, unknown> {
    const call = createTracerProvider.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    return call[2];
  }

  it("describes the repository and the run on the resource every span inherits", async () => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    const pr = aPullRequest();
    const workflowRun = aWorkflowRun({ event: "pull_request", pull_requests: [pr] });
    getWorkflowRun.mockResolvedValue(workflowRun);
    mockInputs({ attributeNames: "canonical" });

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(resource()).toMatchObject({
      "vcs.provider.name": "github",
      "vcs.owner.name": workflowRun.repository.owner.login,
      "vcs.repository.name": workflowRun.repository.name,
      "vcs.repository.url.full": workflowRun.repository.html_url,
      "cicd.system.name": "github_actions",
      "cicd.default_branch": defaultBranch,
      "cicd.pipeline.name": workflowRun.name,
      "cicd.pipeline.run.id": String(workflowRun.id),
      "cicd.pipeline.run.attempt": workflowRun.run_attempt,
      "cicd.pipeline.run.trigger": "pull_request",
      "cicd.pipeline.run.provider_event": "pull_request",
      "vcs.ref.head.name": workflowRun.head_branch,
      "vcs.ref.head.revision": workflowRun.head_sha,
      "vcs.change.id": String(pr.number),
    });
    expect(Object.keys(resource()).filter((key) => key.startsWith("github."))).toEqual([]);
  });

  it("keeps github.repository on the resource in both mode, the default", async () => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    const workflowRun = aWorkflowRun();
    getWorkflowRun.mockResolvedValue(workflowRun);
    mockInputs();

    await run();

    expect(resource()).toMatchObject({
      "github.repository": workflowRun.repository.full_name,
      "vcs.provider.name": "github",
    });
  });

  it.each([
    { event: "push", trigger: "push" },
    { event: "pull_request", trigger: "pull_request" },
    { event: "pull_request_target", trigger: "pull_request" },
    { event: "merge_group", trigger: "merge_queue" },
    { event: "schedule", trigger: "schedule" },
    { event: "workflow_dispatch", trigger: "manual" },
    { event: "workflow_run", trigger: "upstream" },
    { event: "repository_dispatch", trigger: "upstream" },
    { event: "release", trigger: "release" },
    { event: "issue_comment", trigger: "other" },
  ])("maps the $event event to the $trigger trigger and keeps the event beside it", async ({ event, trigger }) => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    getWorkflowRun.mockResolvedValue(aWorkflowRun({ event }));
    mockInputs({ attributeNames: "canonical" });

    await run();

    expect(resource()).toMatchObject({
      "cicd.pipeline.run.trigger": trigger,
      "cicd.pipeline.run.provider_event": event,
    });
  });

  it("takes a merge-queue run's change id from its queue branch", async () => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    const prNumber = aNumber();
    const workflowRun = aWorkflowRun({
      event: "merge_group",
      pull_requests: [],
      head_branch: `gh-readonly-queue/${defaultBranch}/pr-${prNumber}-${aSha()}`,
    });
    getWorkflowRun.mockResolvedValue(workflowRun);
    mockInputs();

    await run();

    expect(resource()["vcs.change.id"]).toBe(String(prNumber));
  });

  it.each([
    {
      target: "a push to the default branch",
      event: "push",
      headBranch: defaultBranch,
      pullRequests: [],
      expected: true,
    },
    { target: "a push to another branch", event: "push", headBranch: otherBranch, pullRequests: [], expected: false },
    {
      target: "a pull request into the default branch",
      event: "pull_request",
      headBranch: otherBranch,
      pullRequests: [aPullRequest({ baseRef: defaultBranch })],
      expected: true,
    },
    {
      target: "a pull request into another branch",
      event: "pull_request",
      headBranch: defaultBranch,
      pullRequests: [aPullRequest({ baseRef: otherBranch })],
      expected: false,
    },
    {
      target: "a merge queue onto the default branch",
      event: "merge_group",
      headBranch: `gh-readonly-queue/${defaultBranch}/pr-${aNumber()}-${aSha()}`,
      pullRequests: [],
      expected: true,
    },
    {
      target: "a merge queue onto another branch",
      event: "merge_group",
      headBranch: `gh-readonly-queue/${otherBranch}/pr-${aNumber()}-${aSha()}`,
      pullRequests: [],
      expected: false,
    },
  ])("marks whether $target runs on the default branch", async ({ event, headBranch, pullRequests, expected }) => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    getWorkflowRun.mockResolvedValue(aWorkflowRun({ event, head_branch: headBranch, pull_requests: pullRequests }));
    mockInputs({ attributeNames: "canonical" });

    await run();

    expect(resource()["cicd.pipeline.run.on_default_branch"]).toBe(expected);
  });

  it("can't tell whether a fork's pull request targets the default branch, so leaves it out", async () => {
    // GitHub lists no pull requests on a run from a fork, so its base branch is unknown.
    github.context.payload = { repository: { default_branch: defaultBranch } };
    getWorkflowRun.mockResolvedValue(
      aWorkflowRun({ event: "pull_request", head_branch: defaultBranch, pull_requests: [] }),
    );
    mockInputs({ attributeNames: "canonical" });

    await run();

    expect(resource()).not.toHaveProperty(["cicd.pipeline.run.on_default_branch"]);
  });

  it("looks up the default branch when the event payload doesn't carry it", async () => {
    const lookedUp = `default-${unique()}`;
    getDefaultBranch.mockResolvedValue(lookedUp);
    getWorkflowRun.mockResolvedValue(aWorkflowRun());
    mockInputs();

    await run();

    expect(resource()["cicd.default_branch"]).toBe(lookedUp);
  });

  it("exports without a default branch when the repository can't be read", async () => {
    getDefaultBranch.mockRejectedValue(
      new RequestError("Not Found", 404, {
        response: { headers: {}, status: 404, url: "", data: {} },
        request: { method: "GET", url: "/repos/o/r", headers: {} },
      }),
    );
    getWorkflowRun.mockResolvedValue(aWorkflowRun());
    mockInputs();

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(resource()).not.toHaveProperty(["cicd.default_branch"]);
    expect(resource()).not.toHaveProperty(["cicd.pipeline.run.on_default_branch"]);
  });

  it.each(["both", "canonical"])("traces the run with attributeNames %s", async (attributeNames) => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    getWorkflowRun.mockResolvedValue(aWorkflowRun());
    mockInputs({ attributeNames });

    await run();

    expect(traceWorkflowRun.mock.calls[0]).toEqual(expect.arrayContaining([attributeNames]));
  });

  it("traces the run with both name sets when attributeNames is not set", async () => {
    github.context.payload = { repository: { default_branch: defaultBranch } };
    getWorkflowRun.mockResolvedValue(aWorkflowRun());
    mockInputs();

    await run();

    expect(traceWorkflowRun.mock.calls[0]?.[8]).toBe("both");
  });

  it("fails the run on an unknown attributeNames value", async () => {
    getWorkflowRun.mockResolvedValue(aWorkflowRun());
    mockInputs({ attributeNames: "legacy" });

    await run();

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining("attributeNames"));
  });
});

describe("the attempt it exports", () => {
  beforeEach(() => {
    core.getInput.mockReset();
    core.setFailed.mockReset();
    getWorkflowRun.mockReset();
    listJobsForWorkflowRun.mockReset();
    getJobsAnnotations.mockResolvedValue({});
    getJobsLogs.mockResolvedValue({});
    getPRsLabels.mockResolvedValue({});
    traceWorkflowRun.mockClear();
    upsertPrTraceComment.mockClear();
    github.context.payload = {};
    github.context.runId = 123;
    github.context.runAttempt = 1;
  });

  /** A run GitHub has re-run: the API's run endpoint answers with its latest attempt unless asked for one. */
  function aRerunRun(attempts: number): { id: number; attempt: (n: number) => ReturnType<typeof aWorkflowRun> } {
    const first = aWorkflowRun({ run_attempt: 1 });
    const byAttempt = Array.from({ length: attempts }, (_, i) => ({ ...first, run_attempt: i + 1 }));
    const jobsByAttempt = byAttempt.map((run) => [aJobContext({ run_id: run.id, run_attempt: run.run_attempt })]);
    const pick = <T>(list: T[], attempt?: number): T => list[(attempt ?? attempts) - 1] as T;
    (getWorkflowRun as jest.Mock).mockImplementation((...args: unknown[]) =>
      Promise.resolve(pick(byAttempt, args[3] as number | undefined)),
    );
    (listJobsForWorkflowRun as jest.Mock).mockImplementation((...args: unknown[]) =>
      Promise.resolve(pick(jobsByAttempt, args[3] as number | undefined)),
    );
    return { id: first.id, attempt: (n) => pick(byAttempt, n) };
  }

  function mockInputs(inputs: Record<string, string> = {}): void {
    const all: Record<string, string> = { groundcoverEndpoint: "https://localhost", apiKey: "gc-secret", ...inputs };
    core.getInput.mockImplementation((name: string) => all[name] ?? "");
  }

  function traced(): { runAttempt: number | undefined; jobAttempts: (number | undefined)[] } {
    const [run, jobs] = traceWorkflowRun.mock.calls[0] as unknown as [
      { run_attempt?: number },
      { run_attempt?: number }[],
    ];
    return { runAttempt: run.run_attempt, jobAttempts: jobs.map((job) => job.run_attempt) };
  }

  it("exports the attempt whose completion triggered it, even after a later attempt started", async () => {
    const rerun = aRerunRun(2);
    github.context.payload = { workflow_run: { id: rerun.id, run_attempt: 1 } };
    mockInputs({ runId: String(rerun.id) });

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(traced()).toEqual({ runAttempt: 1, jobAttempts: [1] });
  });

  it("exports the current attempt of its own run", async () => {
    const rerun = aRerunRun(3);
    github.context.runId = rerun.id;
    github.context.runAttempt = 2;
    mockInputs();

    await run();

    expect(traced()).toEqual({ runAttempt: 2, jobAttempts: [2] });
  });

  it("exports the latest attempt of a run that did not trigger it", async () => {
    const rerun = aRerunRun(2);
    github.context.runId = rerun.id + 2;
    github.context.payload = { workflow_run: { id: rerun.id + 1, run_attempt: 1 } };
    mockInputs({ runId: String(rerun.id) });

    await run();

    expect(traced()).toEqual({ runAttempt: 2, jobAttempts: [2] });
  });

  it("leaves the PR comment to a newer attempt that started before this export", async () => {
    const rerun = aRerunRun(2);
    github.context.payload = { workflow_run: { id: rerun.id, run_attempt: 1 } };
    mockInputs({ runId: String(rerun.id), commentOnPr: "true" });

    await run();

    expect(traced().runAttempt).toBe(1);
    expect(upsertPrTraceComment).not.toHaveBeenCalled();
  });

  it("points the PR comment at the run's most recent attempt", async () => {
    const rerun = aRerunRun(2);
    github.context.payload = { workflow_run: { id: rerun.id, run_attempt: 2 } };
    mockInputs({ runId: String(rerun.id), commentOnPr: "true" });

    await run();

    expect(upsertPrTraceComment).toHaveBeenCalled();
  });

  it("still comments when it cannot tell whether a newer attempt exists", async () => {
    const rerun = aRerunRun(2);
    const fetchAttempt = getWorkflowRun.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    (getWorkflowRun as jest.Mock).mockImplementation((...args: unknown[]) =>
      args[3] === undefined ? Promise.reject(new Error("rate limited")) : fetchAttempt(...args),
    );
    github.context.payload = { workflow_run: { id: rerun.id, run_attempt: 1 } };
    mockInputs({ runId: String(rerun.id), commentOnPr: "true" });

    await run();

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(upsertPrTraceComment).toHaveBeenCalled();
  });

  it("leaves the final PR comment to a newer attempt that started during this export", async () => {
    const rerun = aRerunRun(1);
    const second = { ...rerun.attempt(1), run_attempt: 2 };
    let latestFetches = 0;
    const fetchAttempt = getWorkflowRun.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    (getWorkflowRun as jest.Mock).mockImplementation((...args: unknown[]) => {
      if (args[3] !== undefined) return fetchAttempt(...args);
      latestFetches += 1;
      return Promise.resolve(latestFetches === 1 ? rerun.attempt(1) : second);
    });
    github.context.payload = { workflow_run: { id: rerun.id, run_attempt: 1 } };
    mockInputs({ runId: String(rerun.id), commentOnPr: "true" });

    await run();

    const bodies = upsertPrTraceComment.mock.calls.map((args) => ((args as unknown[])[2] as { body: string }).body);
    expect(bodies.filter((body) => body.includes("Trace ID"))).toEqual([]);
  });
});
