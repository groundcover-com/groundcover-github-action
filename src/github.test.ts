import { jest, describe, it, expect, afterEach } from "@jest/globals";
import type { context as ghContext } from "@actions/github";
import { RequestError } from "@octokit/request-error";
import type { JobSummary, Octokit } from "./github.js";

const coreMock = {
  info: jest.fn<(message: string) => void>(),
  warning: jest.fn<(message: string) => void>(),
};

jest.unstable_mockModule("@actions/core", () => coreMock);

const { getWorkflowRun, listJobsForWorkflowRun, getJobsAnnotations, getPRsLabels, getJobsLogs, upsertPrTraceComment } =
  await import("./github.js");

type Context = typeof ghContext;

const aStep = { name: "Run tests", status: "completed", conclusion: "success", number: 1 } as const;

const ranJob = (id: number): JobSummary => ({
  id,
  conclusion: "success",
  runner_id: 7,
  runner_name: "runner-7",
  steps: [aStep],
});

/** What GitHub returns for a job no runner picked up: both runner forms occur. */
const runnerlessJob = (
  id: number,
  conclusion: JobSummary["conclusion"],
  form: "null" | "zero" = "null",
): JobSummary => ({
  id,
  conclusion,
  runner_id: form === "null" ? null : 0,
  runner_name: form === "null" ? null : "",
  steps: [],
});

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createMocks() {
  const getWorkflowRunFn = jest.fn<() => Promise<unknown>>();
  const getWorkflowRunAttemptFn = jest.fn<() => Promise<unknown>>();
  const listJobsForWorkflowRunAttemptFn = jest.fn<() => Promise<unknown>>();
  const listJobsForWorkflowRunFn = jest.fn<() => Promise<unknown>>();
  const downloadJobLogsForWorkflowRunFn = jest.fn<() => Promise<unknown>>();
  const listAnnotationsFn = jest.fn<() => Promise<unknown>>();
  const listLabelsOnIssueFn = jest.fn<() => Promise<unknown>>();
  const listCommentsFn = jest.fn<() => Promise<unknown>>();
  const createCommentFn = jest.fn<() => Promise<unknown>>();
  const updateCommentFn = jest.fn<() => Promise<unknown>>();
  const paginate = jest.fn<() => Promise<unknown>>();

  const mockContext = {
    repo: { owner: "test-owner", repo: "test-repo" },
  } as unknown as Context;

  const mockOctokit = {
    rest: {
      actions: {
        getWorkflowRun: getWorkflowRunFn,
        getWorkflowRunAttempt: getWorkflowRunAttemptFn,
        listJobsForWorkflowRun: listJobsForWorkflowRunFn,
        listJobsForWorkflowRunAttempt: listJobsForWorkflowRunAttemptFn,
        downloadJobLogsForWorkflowRun: downloadJobLogsForWorkflowRunFn,
      },
      checks: {
        listAnnotations: listAnnotationsFn,
      },
      issues: {
        listLabelsOnIssue: listLabelsOnIssueFn,
        listComments: listCommentsFn,
        createComment: createCommentFn,
        updateComment: updateCommentFn,
      },
    },
    paginate,
  } as unknown as Octokit;

  return {
    mockContext,
    mockOctokit,
    getWorkflowRunFn,
    getWorkflowRunAttemptFn,
    listJobsForWorkflowRunAttemptFn,
    paginate,
    listJobsForWorkflowRunFn,
    downloadJobLogsForWorkflowRunFn,
    listAnnotationsFn,
    listLabelsOnIssueFn,
    listCommentsFn,
    createCommentFn,
    updateCommentFn,
  };
}

describe("github", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    coreMock.warning.mockClear();
    coreMock.info.mockClear();
  });

  describe("getJobsLogs", () => {
    it("downloads plain text logs for each job", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      downloadJobLogsForWorkflowRunFn
        .mockResolvedValueOnce({ data: "job-1 logs" })
        .mockResolvedValueOnce({ data: "job-2 logs" });

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100), ranJob(200)]);

      expect(result).toEqual({ 100: "job-1 logs", 200: "job-2 logs" });
      expect(downloadJobLogsForWorkflowRunFn).toHaveBeenCalledWith({
        owner: "test-owner",
        repo: "test-repo",
        job_id: 100,
      });
      expect(downloadJobLogsForWorkflowRunFn).toHaveBeenCalledWith({
        owner: "test-owner",
        repo: "test-repo",
        job_id: 200,
      });
    });

    it("warns and skips when response data is empty", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      downloadJobLogsForWorkflowRunFn.mockResolvedValue({ data: "" });

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100)]);

      expect(result).toEqual({});
      expect(coreMock.warning).toHaveBeenCalledWith("Skipping logs for job 100: Empty log content for job 100");
    });

    it("warns and skips when response data is undefined", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      downloadJobLogsForWorkflowRunFn.mockResolvedValue({ data: undefined });

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100)]);

      expect(result).toEqual({});
      expect(coreMock.warning).toHaveBeenCalledWith("Skipping logs for job 100: Empty log content for job 100");
    });

    it("handles non-Error throw values gracefully", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      downloadJobLogsForWorkflowRunFn.mockRejectedValue("string error");

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100)]);

      expect(result).toEqual({});
      expect(coreMock.warning).toHaveBeenCalledWith("Skipping logs for job 100: string error");
    });

    it("returns partial results when some jobs fail", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      downloadJobLogsForWorkflowRunFn.mockResolvedValueOnce({ data: "job-1 logs" }).mockResolvedValueOnce({
        data: "",
      });

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100), ranJob(200)]);

      expect(result).toEqual({ 100: "job-1 logs" });
      expect(coreMock.warning).toHaveBeenCalledWith("Skipping logs for job 200: Empty log content for job 200");
    });

    it("does not ask for the logs of a job skipped by its if:", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();
      downloadJobLogsForWorkflowRunFn.mockResolvedValue({ data: "job-1 logs" });

      const result = await getJobsLogs(mockContext, mockOctokit, [ranJob(100), runnerlessJob(200, "skipped")]);

      expect(result).toEqual({ 100: "job-1 logs" });
      expect(downloadJobLogsForWorkflowRunFn).toHaveBeenCalledTimes(1);
      expect(downloadJobLogsForWorkflowRunFn).toHaveBeenCalledWith(expect.objectContaining({ job_id: 100 }));
      expect(coreMock.warning).not.toHaveBeenCalled();
    });

    it("does not ask for the logs of a job cancelled before a runner picked it up", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      const result = await getJobsLogs(mockContext, mockOctokit, [
        runnerlessJob(100, "cancelled", "null"),
        runnerlessJob(200, "cancelled", "zero"),
      ]);

      expect(result).toEqual({});
      expect(downloadJobLogsForWorkflowRunFn).not.toHaveBeenCalled();
      expect(coreMock.warning).not.toHaveBeenCalled();
    });

    it("does not ask for the logs of a job still waiting for a runner", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();

      const result = await getJobsLogs(mockContext, mockOctokit, [runnerlessJob(100, null)]);

      expect(result).toEqual({});
      expect(downloadJobLogsForWorkflowRunFn).not.toHaveBeenCalled();
      expect(coreMock.warning).not.toHaveBeenCalled();
    });

    it("says which jobs' logs it did not ask for", async () => {
      const { mockContext, mockOctokit } = createMocks();

      await getJobsLogs(mockContext, mockOctokit, [runnerlessJob(100, "skipped"), runnerlessJob(200, "cancelled")]);

      expect(coreMock.info).toHaveBeenCalledWith("Not fetching logs for jobs that never ran: 100, 200");
    });

    it("asks for the logs of a job that has only its runner's id, only its name, or only steps", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();
      downloadJobLogsForWorkflowRunFn.mockResolvedValue({ data: "logs" });

      const result = await getJobsLogs(mockContext, mockOctokit, [
        { ...runnerlessJob(100, "success"), runner_id: 7 },
        { ...runnerlessJob(200, "success"), runner_name: "runner-7" },
        { ...runnerlessJob(300, "failure"), steps: [aStep] },
      ]);

      expect(result).toEqual({ 100: "logs", 200: "logs", 300: "logs" });
      expect(coreMock.info).not.toHaveBeenCalled();
    });

    it("still asks for the logs of a job cancelled after it started", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();
      downloadJobLogsForWorkflowRunFn.mockResolvedValue({ data: "partial logs" });

      const result = await getJobsLogs(mockContext, mockOctokit, [{ ...ranJob(100), conclusion: "cancelled" }]);

      expect(result).toEqual({ 100: "partial logs" });
    });

    it("still warns when the log of a job that ran cannot be downloaded", async () => {
      const { mockContext, mockOctokit, downloadJobLogsForWorkflowRunFn } = createMocks();
      downloadJobLogsForWorkflowRunFn.mockRejectedValue(new Error("Not Found"));

      await getJobsLogs(mockContext, mockOctokit, [ranJob(100)]);

      expect(coreMock.warning).toHaveBeenCalledWith("Skipping logs for job 100: Not Found");
    });
  });

  describe("getWorkflowRun", () => {
    it("calls the correct API endpoint and returns data", async () => {
      const { mockContext, mockOctokit, getWorkflowRunFn } = createMocks();
      const workflowData = { id: 123, name: "CI" };
      getWorkflowRunFn.mockResolvedValue({ data: workflowData });

      const result = await getWorkflowRun(mockContext, mockOctokit, 123);

      expect(result).toEqual(workflowData);
      expect(getWorkflowRunFn).toHaveBeenCalledWith({
        owner: "test-owner",
        repo: "test-repo",
        run_id: 123,
      });
    });
  });

  describe("a given attempt", () => {
    const attempts = [
      { id: 123, run_attempt: 1 },
      { id: 123, run_attempt: 2 },
    ];
    const jobsOf = (attempt: number): { id: number; run_attempt: number }[] => [{ id: attempt, run_attempt: attempt }];

    it("fetches that attempt of the run, not its latest", async () => {
      const { mockContext, mockOctokit, getWorkflowRunFn, getWorkflowRunAttemptFn } = createMocks();
      getWorkflowRunFn.mockResolvedValue({ data: attempts[1] });
      getWorkflowRunAttemptFn.mockImplementation(((params: { attempt_number: number }) =>
        Promise.resolve({ data: attempts[params.attempt_number - 1] })) as never);

      expect(await getWorkflowRun(mockContext, mockOctokit, 123, 1)).toEqual(attempts[0]);
    });

    it("lists that attempt's jobs, not the latest attempt's", async () => {
      const { mockContext, mockOctokit, paginate, listJobsForWorkflowRunAttemptFn } = createMocks();
      paginate.mockImplementation(((endpoint: unknown, params: { attempt_number?: number }) =>
        Promise.resolve(
          endpoint === listJobsForWorkflowRunAttemptFn && params.attempt_number
            ? jobsOf(params.attempt_number)
            : jobsOf(2),
        )) as never);

      expect(await listJobsForWorkflowRun(mockContext, mockOctokit, 123, 1)).toEqual(jobsOf(1));
    });
  });

  describe("listJobsForWorkflowRun", () => {
    it("paginates jobs with correct parameters", async () => {
      const { mockContext, mockOctokit, paginate, listJobsForWorkflowRunFn } = createMocks();
      const jobs = [
        { id: 1, name: "build" },
        { id: 2, name: "test" },
      ];
      paginate.mockResolvedValue(jobs);

      const result = await listJobsForWorkflowRun(mockContext, mockOctokit, 456);

      expect(result).toEqual(jobs);
      expect(paginate).toHaveBeenCalledWith(listJobsForWorkflowRunFn, {
        owner: "test-owner",
        repo: "test-repo",
        run_id: 456,
        filter: "latest",
        per_page: 100,
      });
    });
  });

  describe("getJobsAnnotations", () => {
    it("fetches annotations for each job ID", async () => {
      const { mockContext, mockOctokit, paginate, listAnnotationsFn } = createMocks();
      const annotations1 = [{ annotation_level: "warning", message: "warn1" }];
      const annotations2 = [{ annotation_level: "failure", message: "err1" }];
      paginate.mockResolvedValueOnce(annotations1).mockResolvedValueOnce(annotations2);

      const result = await getJobsAnnotations(mockContext, mockOctokit, [ranJob(100), ranJob(200)]);

      expect(result).toEqual({
        100: annotations1,
        200: annotations2,
      });
      expect(paginate).toHaveBeenCalledTimes(2);
      expect(paginate).toHaveBeenCalledWith(listAnnotationsFn, {
        owner: "test-owner",
        repo: "test-repo",
        check_run_id: 100,
      });
      expect(paginate).toHaveBeenCalledWith(listAnnotationsFn, {
        owner: "test-owner",
        repo: "test-repo",
        check_run_id: 200,
      });
    });

    it("returns empty record for empty job IDs", async () => {
      const { mockContext, mockOctokit } = createMocks();

      const result = await getJobsAnnotations(mockContext, mockOctokit, []);

      expect(result).toEqual({});
    });

    it("does not ask for the annotations of a job skipped by its if:", async () => {
      const { mockContext, mockOctokit, paginate } = createMocks();
      paginate.mockResolvedValue([]);

      const result = await getJobsAnnotations(mockContext, mockOctokit, [ranJob(100), runnerlessJob(200, "skipped")]);

      expect(result).toEqual({ 100: [] });
      expect(paginate).toHaveBeenCalledTimes(1);
    });

    it("still asks for the annotations of a job cancelled before a runner picked it up", async () => {
      const { mockContext, mockOctokit, paginate } = createMocks();
      const why = [
        { annotation_level: "failure", message: "Canceling since a higher priority waiting request exists" },
      ];
      paginate.mockResolvedValue(why);

      const result = await getJobsAnnotations(mockContext, mockOctokit, [runnerlessJob(100, "cancelled", "zero")]);

      expect(result).toEqual({ 100: why });
    });

    it("keeps the other jobs' annotations when GitHub refuses one job's", async () => {
      const { mockContext, mockOctokit, paginate } = createMocks();
      const annotations = [{ annotation_level: "warning", message: "warn" }];
      paginate
        .mockResolvedValueOnce(annotations)
        .mockRejectedValueOnce(
          new RequestError("Server Error", 502, {
            response: { headers: {}, status: 502, url: "", data: {} },
            request: { method: "GET", url: "/test", headers: {} },
          }),
        )
        .mockResolvedValueOnce(annotations);

      const result = await getJobsAnnotations(mockContext, mockOctokit, [ranJob(100), ranJob(200), ranJob(300)]);

      expect(result).toEqual({ 100: annotations, 300: annotations });
      expect(coreMock.info).toHaveBeenCalledWith("Skipping annotations for job 200: Server Error");
    });

    it("still fails on an error that is not GitHub's answer", async () => {
      const { mockContext, mockOctokit, paginate } = createMocks();
      paginate.mockRejectedValue(new TypeError("bug"));

      await expect(getJobsAnnotations(mockContext, mockOctokit, [ranJob(100)])).rejects.toThrow("bug");
    });
  });

  describe("getPRsLabels", () => {
    it("fetches labels for each PR number", async () => {
      const { mockContext, mockOctokit, paginate, listLabelsOnIssueFn } = createMocks();
      paginate.mockResolvedValueOnce(["bug", "enhancement"]).mockResolvedValueOnce(["docs"]);

      const result = await getPRsLabels(mockContext, mockOctokit, [10, 20]);

      expect(result).toEqual({
        10: ["bug", "enhancement"],
        20: ["docs"],
      });
      expect(paginate).toHaveBeenCalledTimes(2);
      expect(paginate).toHaveBeenCalledWith(
        listLabelsOnIssueFn,
        { owner: "test-owner", repo: "test-repo", issue_number: 10 },
        expect.any(Function),
      );
    });

    it("returns empty record for empty PR numbers", async () => {
      const { mockContext, mockOctokit } = createMocks();

      const result = await getPRsLabels(mockContext, mockOctokit, []);

      expect(result).toEqual({});
    });
  });

  describe("upsertPrTraceComment", () => {
    it("creates a new comment when marker comment does not exist", async () => {
      const { mockContext, mockOctokit, paginate, listCommentsFn, createCommentFn, updateCommentFn } = createMocks();
      paginate.mockResolvedValue([{ id: 10, body: "unrelated" }]);

      await upsertPrTraceComment(mockContext, mockOctokit, { prNumber: 5, body: "Trace content" });

      expect(paginate).toHaveBeenCalledWith(listCommentsFn, {
        owner: "test-owner",
        repo: "test-repo",
        issue_number: 5,
        per_page: 100,
      });
      expect(createCommentFn).toHaveBeenCalledWith({
        owner: "test-owner",
        repo: "test-repo",
        issue_number: 5,
        body: "<!-- groundcover-trace-comment -->\nTrace content",
      });
      expect(updateCommentFn).not.toHaveBeenCalled();
    });

    it("updates existing marker comment when body changed", async () => {
      const { mockContext, mockOctokit, paginate, updateCommentFn, createCommentFn } = createMocks();
      paginate.mockResolvedValue([{ id: 12, body: "<!-- groundcover-trace-comment -->\nOld" }]);

      await upsertPrTraceComment(mockContext, mockOctokit, { prNumber: 7, body: "New" });

      expect(updateCommentFn).toHaveBeenCalledWith({
        owner: "test-owner",
        repo: "test-repo",
        comment_id: 12,
        body: "<!-- groundcover-trace-comment -->\nNew",
      });
      expect(createCommentFn).not.toHaveBeenCalled();
    });

    it("does not update marker comment when body is unchanged", async () => {
      const { mockContext, mockOctokit, paginate, updateCommentFn, createCommentFn } = createMocks();
      paginate.mockResolvedValue([{ id: 15, body: "<!-- groundcover-trace-comment -->\nSame" }]);

      await upsertPrTraceComment(mockContext, mockOctokit, { prNumber: 9, body: "Same" });

      expect(updateCommentFn).not.toHaveBeenCalled();
      expect(createCommentFn).not.toHaveBeenCalled();
    });
  });
});
