import { describe, expect, it, jest } from "@jest/globals";
import { strToU8, zipSync } from "fflate";
import { aJobName, aNumber, aPackageName, aTestName, unique } from "./__fixtures__/builders";

const info = jest.fn<(message: string | number) => void>();
const warning = jest.fn<(message: string | Error) => void>();
jest.unstable_mockModule("@actions/core", () => ({ info, warning }));

const { collectTestCasesFromArtifacts, extractXmlFilesFromZip, matchArtifactToJob, sanitizeArtifactNamePart } =
  await import("./test-artifacts.js");

const PREFIX = "test-reports-";

interface NamedJob {
  id: number;
  name: string;
}

function aJob(overrides: Partial<NamedJob> = {}): NamedJob {
  return { id: aNumber(), name: aJobName(), ...overrides };
}

function artifactNameFor(job: NamedJob): string {
  return `${PREFIX}${sanitizeArtifactNamePart(job.name.split(" / ").pop() ?? job.name)}`;
}

describe("sanitizeArtifactNamePart", () => {
  it("replaces characters GitHub forbids in artifact names with dashes", () => {
    expect(sanitizeArtifactNamePart("unit:tests")).toBe("unit-tests");
    expect(sanitizeArtifactNamePart("E2E Tests (Shard 1/9)")).toBe("E2E-Tests-Shard-1-9");
  });

  it("keeps already-safe names intact", () => {
    expect(sanitizeArtifactNamePart("unit_tests-fast.suite")).toBe("unit_tests-fast.suite");
  });
});

describe("matchArtifactToJob", () => {
  it("matches an artifact to the job whose display-name tail sanitizes to the artifact suffix", () => {
    const reusableWorkflowJob = aJob({ name: `parent / ${aJobName()}:suite` });
    const jobs = [reusableWorkflowJob, aJob()];

    expect(matchArtifactToJob(artifactNameFor(reusableWorkflowJob), PREFIX, jobs)).toBe(reusableWorkflowJob);
  });

  it("matches jobs without a reusable-workflow prefix", () => {
    const plainJob = aJob();
    const jobs = [aJob({ name: `parent / ${aJobName()}` }), plainJob];

    expect(matchArtifactToJob(artifactNameFor(plainJob), PREFIX, jobs)).toBe(plainJob);
  });

  it("returns undefined when no job matches", () => {
    expect(matchArtifactToJob(`${PREFIX}${aJobName()}`, PREFIX, [aJob()])).toBeUndefined();
  });

  it("returns undefined for artifacts that do not carry the prefix", () => {
    const job = aJob();

    expect(matchArtifactToJob(`coverage-${unique()}`, PREFIX, [job])).toBeUndefined();
  });
});

describe("extractXmlFilesFromZip", () => {
  it("returns the contents of xml files, including nested ones, and skips other files", () => {
    const suiteName = aPackageName();
    const zip = zipSync({
      "a-junit.xml": strToU8(`<testsuite name='${suiteName}'/>`),
      "nested/b-junit.xml": strToU8(`<testsuite name='${aPackageName()}'/>`),
      "notes.txt": strToU8("not xml"),
    });

    const files = extractXmlFilesFromZip(Buffer.from(zip));

    expect(files).toHaveLength(2);
    expect(files.map((file) => file.name).sort()).toEqual(["a-junit.xml", "nested/b-junit.xml"]);
    expect(files[0]?.content).toContain(suiteName);
  });

  it("returns an empty list for a zip without xml files", () => {
    const zip = zipSync({ "notes.txt": strToU8("not xml") });

    expect(extractXmlFilesFromZip(Buffer.from(zip))).toHaveLength(0);
  });
});

describe("collectTestCasesFromArtifacts", () => {
  const context = { repo: { owner: "acme", repo: "repo" } };

  interface StubOctokit {
    paginate: jest.Mock;
    rest: { actions: { listWorkflowRunArtifacts: jest.Mock; downloadArtifact: jest.Mock } };
  }

  /** GitHub gave no times, so no artifact can be placed in another attempt. */
  const anAttemptWithoutTimes = {} as never;

  function stubOctokit(artifacts: object[], zipsById: Record<number, Uint8Array>): StubOctokit {
    return {
      paginate: jest.fn(() => Promise.resolve(artifacts)),
      rest: {
        actions: {
          listWorkflowRunArtifacts: jest.fn(),
          downloadArtifact: jest.fn((params: unknown) => {
            const { artifact_id } = params as { artifact_id: number };
            const zip = zipsById[artifact_id];
            if (!zip) return Promise.reject(new Error(`no zip for artifact ${artifact_id}`));
            return Promise.resolve({ data: zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) });
          }),
        },
      },
    };
  }

  it("downloads matching artifacts and returns parsed cases keyed by job id", async () => {
    const job = aJob();
    const otherJob = aJob();
    const orphanArtifactName = `${PREFIX}${aJobName()}`;
    const passingTest = aTestName();
    const failingTest = aTestName();
    const failureMessage = `assertion mismatch ${unique()}`;
    const junit = `<testsuite name="${aPackageName()}" tests="2" failures="1" time="4.0">
      <testcase classname="${aPackageName()}" name="${passingTest}" time="1.0"/>
      <testcase classname="${aPackageName()}" name="${failingTest}" time="3.0"><failure message="${failureMessage}"/></testcase>
    </testsuite>`;
    const artifacts = [
      { id: 1, name: artifactNameFor(job), expired: false },
      { id: 2, name: `coverage-${unique()}`, expired: false },
      { id: 3, name: orphanArtifactName, expired: false },
      { id: 4, name: artifactNameFor(otherJob), expired: true },
    ];
    const octokit = stubOctokit(artifacts, {
      1: zipSync({ "reports-junit.xml": strToU8(junit), "notes.txt": strToU8("skip") }),
    });

    const byJobId = await collectTestCasesFromArtifacts(
      context as never,
      octokit as never,
      aNumber(),
      PREFIX,
      [job, otherJob] as never,
      anAttemptWithoutTimes,
    );

    expect(Object.keys(byJobId)).toEqual([String(job.id)]);
    expect(byJobId[job.id]).toHaveLength(1);
    const cases = byJobId[job.id]?.[0]?.cases;
    expect(cases?.map((testCase) => testCase.name)).toEqual([passingTest, failingTest]);
    expect(cases?.[1]).toMatchObject({ status: "failed", message: failureMessage });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(orphanArtifactName));
    expect(octokit.rest.actions.downloadArtifact).toHaveBeenCalledTimes(1);
  });

  describe("on a re-run run, whose artifacts span every attempt", () => {
    const startedAt = new Date();
    const at = (minutes: number): string => new Date(startedAt.getTime() + minutes * 60_000).toISOString();
    const junitWith = (test: string): Uint8Array =>
      zipSync({
        "junit.xml": strToU8(`<testsuite><testcase classname="${aPackageName()}" name="${test}"/></testsuite>`),
      });

    async function reportedTests(
      jobs: object[],
      attempt: object,
      artifacts: { name: string; createdAt: string; test: string }[],
    ): Promise<Record<number, string[]>> {
      const octokit = stubOctokit(
        artifacts.map((artifact, i) => ({
          id: i + 1,
          name: artifact.name,
          expired: false,
          created_at: artifact.createdAt,
        })),
        Object.fromEntries(artifacts.map((artifact, i) => [i + 1, junitWith(artifact.test)])),
      );
      const byJobId = await collectTestCasesFromArtifacts(
        context as never,
        octokit as never,
        aNumber(),
        PREFIX,
        jobs as never,
        attempt as never,
      );
      return Object.fromEntries(
        Object.entries(byJobId).map(([id, reports]) => [id, reports.flatMap((r) => r.cases.map((c) => c.name))]),
      );
    }

    it("takes the exported attempt's report and skips the one a later attempt uploaded under the same name", async () => {
      const job = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const attempt = { status: "completed", run_started_at: at(0), updated_at: at(11) };
      const [ownTest, laterTest] = [aTestName(), aTestName()];

      const reported = await reportedTests([job], attempt, [
        { name: artifactNameFor(job), createdAt: at(9), test: ownTest },
        { name: artifactNameFor(job), createdAt: at(45), test: laterTest },
      ]);

      expect(reported).toEqual({ [job.id]: [ownTest] });
    });

    it("takes a report whose upload time trails its job's and attempt's end by a few seconds of clock skew", async () => {
      const job = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const attempt = { status: "completed", run_started_at: at(0), updated_at: at(10) };
      const test = aTestName();
      const fewSecondsAfterTheEnd = new Date(Date.parse(at(10)) + 5_000).toISOString();

      const reported = await reportedTests([job], attempt, [
        { name: artifactNameFor(job), createdAt: fewSecondsAfterTheEnd, test },
      ]);

      expect(reported).toEqual({ [job.id]: [test] });
    });

    it("takes a report another job of the attempt uploaded for it", async () => {
      const job = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const attempt = { status: "completed", run_started_at: at(0), updated_at: at(20) };
      const test = aTestName();

      const reported = await reportedTests([job], attempt, [{ name: artifactNameFor(job), createdAt: at(15), test }]);

      expect(reported).toEqual({ [job.id]: [test] });
    });

    it("takes the report of a job carried into this attempt from an earlier one", async () => {
      const carried = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const attempt = { status: "completed", run_started_at: at(40), updated_at: at(50) };
      const test = aTestName();

      const reported = await reportedTests([carried], attempt, [
        { name: artifactNameFor(carried), createdAt: at(9), test },
      ]);

      expect(reported).toEqual({ [carried.id]: [test] });
    });

    it("doesn't download a carried-over job's report when the webhook sends the run's spans", async () => {
      const carriedOver = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const ranAgain = { ...aJob(), started_at: at(31), completed_at: at(40) };
      const attempt = { status: "completed", run_started_at: at(30), updated_at: at(41) };
      const test = aTestName();
      // Only the second report can be downloaded: asking for the first one's zip fails.
      const octokit = stubOctokit(
        [
          { id: 1, name: artifactNameFor(carriedOver), expired: false, created_at: at(9) },
          { id: 2, name: artifactNameFor(ranAgain), expired: false, created_at: at(39) },
        ],
        { 2: junitWith(test) },
      );
      warning.mockClear();

      const byJobId = await collectTestCasesFromArtifacts(
        context as never,
        octokit as never,
        aNumber(),
        PREFIX,
        [carriedOver, ranAgain] as never,
        attempt as never,
        undefined,
        false,
      );

      expect(Object.keys(byJobId)).toEqual([String(ranAgain.id)]);
      expect(byJobId[ranAgain.id]?.[0]?.cases.map((c) => c.name)).toEqual([test]);
      expect(warning).not.toHaveBeenCalled();
    });

    it.each(["first", "last"])(
      "gives a re-run job its report when a carried-over job of the same name is listed %s",
      async (carriedOverIs) => {
        const name = aJobName();
        const carriedOver = { ...aJob(), name: `linux / ${name}`, started_at: at(0), completed_at: at(10) };
        const ranAgain = { ...aJob(), name: `mac / ${name}`, started_at: at(31), completed_at: at(40) };
        const attempt = { status: "completed", run_started_at: at(30), updated_at: at(41) };
        const test = aTestName();
        // Only the re-run's report can be downloaded: asking for the earlier attempt's zip fails.
        const octokit = stubOctokit(
          [
            { id: 1, name: artifactNameFor(carriedOver), expired: false, created_at: at(9) },
            { id: 2, name: artifactNameFor(ranAgain), expired: false, created_at: at(39) },
          ],
          { 2: junitWith(test) },
        );

        const byJobId = await collectTestCasesFromArtifacts(
          context as never,
          octokit as never,
          aNumber(),
          PREFIX,
          (carriedOverIs === "first" ? [carriedOver, ranAgain] : [ranAgain, carriedOver]) as never,
          attempt as never,
          undefined,
          false,
        );

        expect(Object.keys(byJobId)).toEqual([String(ranAgain.id)]);
        expect(byJobId[ranAgain.id]?.[0]?.cases.map((c) => c.name)).toEqual([test]);
      },
    );

    it("still places reports by their job's times when GitHub gives the attempt no start", async () => {
      const job = { ...aJob(), started_at: at(0), completed_at: at(10) };
      const attempt = { status: "completed", updated_at: at(11) };
      const [ownTest, laterTest] = [aTestName(), aTestName()];

      const reported = await reportedTests([job], attempt, [
        { name: artifactNameFor(job), createdAt: at(9), test: ownTest },
        { name: artifactNameFor(job), createdAt: at(45), test: laterTest },
      ]);

      expect(reported).toEqual({ [job.id]: [ownTest] });
    });

    it("skips an earlier attempt's report while exporting an attempt still running", async () => {
      const job = { ...aJob(), started_at: at(40), completed_at: null };
      const attempt = { status: "in_progress", run_started_at: at(40), updated_at: at(41) };
      const [earlierTest, ownTest] = [aTestName(), aTestName()];

      const reported = await reportedTests([job], attempt, [
        { name: artifactNameFor(job), createdAt: at(9), test: earlierTest },
        { name: artifactNameFor(job), createdAt: at(50), test: ownTest },
      ]);

      expect(reported).toEqual({ [job.id]: [ownTest] });
    });
  });

  it("warns and skips xml files without test cases", async () => {
    const job = aJob();
    const artifacts = [{ id: 1, name: artifactNameFor(job), expired: false }];
    const octokit = stubOctokit(artifacts, { 1: zipSync({ "empty.xml": strToU8("<root/>") }) });

    const byJobId = await collectTestCasesFromArtifacts(
      context as never,
      octokit as never,
      aNumber(),
      PREFIX,
      [job] as never,
      anAttemptWithoutTimes,
    );

    expect(byJobId).toEqual({});
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("empty.xml"));
  });
});
