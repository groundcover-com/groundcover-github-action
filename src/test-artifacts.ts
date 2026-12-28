import * as core from "@actions/core";
import type { context } from "@actions/github";
import type { components } from "@octokit/openapi-types";
import { strFromU8, unzipSync } from "fflate";
import { downloadArtifactZip, listWorkflowRunArtifacts, type Octokit } from "./github";
import { parseJUnitTestCases, type TestCase } from "./test-results";
import { isCarriedOver } from "./trace/run-context";
import type { TestReport } from "./trace/test-trace";

type Context = typeof context;

interface NamedJob {
  name: string;
}

interface XmlFile {
  name: string;
  content: string;
}

/**
 * Mirror of the sanitization the uploading workflow applies to a job name:
 * every run of characters GitHub forbids in artifact names collapses to "-".
 */
function sanitizeArtifactNamePart(part: string): string {
  return part.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Reusable workflows prefix job display names ("test / router:test"); the tail is the job's own name. */
function jobNameTail(name: string): string {
  const segments = name.split(" / ");
  return segments[segments.length - 1] ?? name;
}

function matchArtifactToJob<T extends NamedJob>(artifactName: string, prefix: string, jobs: T[]): T | undefined {
  if (!artifactName.startsWith(prefix)) {
    return undefined;
  }

  const suffix = artifactName.slice(prefix.length);
  return jobs.find((job) => sanitizeArtifactNamePart(jobNameTail(job.name)) === suffix);
}

function extractXmlFilesFromZip(zip: Buffer): XmlFile[] {
  const entries = unzipSync(new Uint8Array(zip));
  const files: XmlFile[] = [];

  for (const [name, content] of Object.entries(entries)) {
    if (name.toLowerCase().endsWith(".xml")) {
      files.push({ name, content: strFromU8(content) });
    }
  }

  return files;
}

async function collectTestCasesFromArtifacts(
  context: Context,
  octokit: Octokit,
  runId: number,
  prefix: string,
  jobs: components["schemas"]["job"][],
  attempt: Attempt,
  maxMessageLength?: number,
  sendTraces = true,
): Promise<Record<number, TestReport[]>> {
  const artifacts = await listWorkflowRunArtifacts(context, octokit, runId);
  const testReportsByJobId: Record<number, TestReport[]> = {};
  // Jobs of different reusable workflows can share an artifact name, so a carried-over one mustn't take the match.
  const exportedJobs = sendTraces ? jobs : jobs.filter((job) => !isCarriedOver(job, attempt));

  for (const artifact of artifacts) {
    if (!artifact.name.startsWith(prefix) || artifact.expired) {
      continue;
    }

    const job = matchArtifactToJob(artifact.name, prefix, exportedJobs);
    if (!job) {
      const carriedOver = matchArtifactToJob(artifact.name, prefix, jobs);
      if (carriedOver) {
        core.info(
          `Test-report artifact "${artifact.name}" matches "${carriedOver.name}", which didn't run again; skipping it`,
        );
      } else {
        core.warning(`No job matches test-report artifact "${artifact.name}"; skipping it`);
      }
      continue;
    }
    if (!uploadedDuringAny(artifact, [attemptWindow(attempt), jobWindow(job)])) {
      core.info(`Test-report artifact "${artifact.name}" was uploaded outside this attempt; skipping it`);
      continue;
    }

    const zip = await downloadArtifactZip(context, octokit, artifact.id);
    for (const file of extractXmlFilesFromZip(zip)) {
      const cases = parseJUnitTestCases(file.content, { maxMessageLength });
      if (!cases) {
        core.warning(`No test cases found in ${artifact.name}/${file.name}; skipping it`);
        continue;
      }
      const report: TestReport = { name: reportName(cases, file.name), cases };
      testReportsByJobId[job.id] = [...(testReportsByJobId[job.id] ?? []), report];
    }
  }

  const reports = Object.values(testReportsByJobId).flat();
  const total = reports.reduce((sum, report) => sum + report.cases.length, 0);
  core.info(
    `Collected ${total} test case(s) in ${reports.length} report(s) from run artifacts for ` +
      `${Object.keys(testReportsByJobId).length} job(s)`,
  );
  return testReportsByJobId;
}

type Attempt = Pick<components["schemas"]["workflow-run"], "status" | "created_at" | "run_started_at" | "updated_at">;

/** Open-ended where GitHub has no end yet: a still-running attempt or job. */
interface Window {
  start: string | null | undefined;
  end: string | null | undefined;
}

function attemptWindow(attempt: Attempt): Window {
  return { start: attempt.run_started_at, end: attempt.status === "completed" ? attempt.updated_at : undefined };
}

function jobWindow(job: Pick<components["schemas"]["job"], "started_at" | "completed_at">): Window {
  return { start: job.started_at, end: job.completed_at };
}

/**
 * A run lists its artifacts across attempts, with no attempt on them, so a re-run's same-named report would land
 * on an earlier attempt's job. A job carried into a re-run keeps its original times, so its report fits its job.
 */
function uploadedDuringAny(
  artifact: Pick<components["schemas"]["artifact"], "created_at">,
  windows: Window[],
): boolean {
  const known = windows.filter((window): window is Window & { start: string } => Boolean(window.start));
  if (!artifact.created_at || known.length === 0) {
    return true;
  }
  const createdAt = Date.parse(artifact.created_at);
  return known.some(
    (window) =>
      Date.parse(window.start) - CLOCK_SKEW_MS <= createdAt &&
      (!window.end || createdAt <= Date.parse(window.end) + CLOCK_SKEW_MS),
  );
}

/** Artifact and run times come from different GitHub services; a re-run can't upload this soon after the end. */
const CLOCK_SKEW_MS = 30_000;

/** The suite name when a file reports just one, else the file name — so sibling reports stay distinguishable. */
function reportName(cases: TestCase[], fileName: string): string {
  const suites = new Set(cases.map((testCase) => testCase.suite).filter(Boolean));
  const onlySuite = suites.size === 1 ? [...suites][0] : undefined;
  return onlySuite ?? fileName.replace(/^.*\//, "").replace(/\.xml$/i, "");
}

export {
  collectTestCasesFromArtifacts,
  extractXmlFilesFromZip,
  matchArtifactToJob,
  reportName,
  sanitizeArtifactNamePart,
};
