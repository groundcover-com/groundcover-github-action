import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { type Attributes, type Context, context, logs, type LoggerProvider, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { aJobContext, aStep, type CompletedJob, unique } from "../__fixtures__/builders";

jest.unstable_mockModule("@actions/core", () => ({ info: jest.fn(), warning: jest.fn() }));

interface EmittedLog {
  timestamp: Date | [number, number];
  body: string;
  severityText: string;
  context: Context;
  attributes: Attributes;
}
const emit = jest.fn<(record: EmittedLog) => void>();
logs.disable();
logs.setGlobalLoggerProvider({ getLogger: () => ({ emit }) } as unknown as LoggerProvider);

const { traceJob } = await import("./job.js");

type Step = NonNullable<CompletedJob["steps"]>[number];

const RECORD_LIMIT = 4 * 1024;
const JOB_LIMIT = 2 * 1024 * 1024;
const LINE_BYTES = 100;

interface LogLine {
  time: Date;
  text: string;
}

/** A step that ran for a minute, and `count` lines it printed during it, a millisecond apart. */
function aStepThatPrinted(count: number, overrides: Partial<Step> = {}): { step: Step; lines: LogLine[] } {
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000 + (overrides.number ?? 1) * 3_600_000);
  const step = aStep({
    started_at: startedAt.toISOString(),
    completed_at: new Date(startedAt.getTime() + 60_000).toISOString(),
    ...overrides,
  });
  const lines = Array.from({ length: count }, (_, i) => ({
    time: new Date(startedAt.getTime() + i),
    text: `${unique()} `.padEnd(LINE_BYTES, "x"),
  }));
  return { step, lines };
}

/** The job log GitHub serves: one `<timestamp> <text>` line per printed line. */
function jobLogOf(...lines: LogLine[][]): string {
  return lines
    .flat()
    .map((l) => `${l.time.toISOString()} ${l.text}`)
    .join("\n");
}

const exporter = new InMemorySpanExporter();

function exportJob(job: CompletedJob, jobLog: string): EmittedLog[] {
  traceJob(job, undefined, jobLog);
  return emit.mock.calls.map(([record]) => record);
}

function recordsOf(records: EmittedLog[], step: Step): EmittedLog[] {
  return records.filter((r) => r.attributes["cicd.pipeline.task.step.number"] === step.number);
}

function sentLines(records: EmittedLog[]): string[] {
  return records.filter((r) => r.attributes["cicd.log.dropped_lines"] === undefined).flatMap((r) => r.body.split("\n"));
}

/** A record's time in nanoseconds since the epoch, whichever form it was emitted in. */
function nanosOf(timestamp: EmittedLog["timestamp"]): bigint {
  if (timestamp instanceof Date) return BigInt(timestamp.getTime()) * 1_000_000n;
  return BigInt(timestamp[0]) * 1_000_000_000n + BigInt(timestamp[1]);
}

function millisOf(timestamp: EmittedLog["timestamp"]): number {
  return Number(nanosOf(timestamp) / 1_000_000n);
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

describe("a job's log", () => {
  beforeAll(() => {
    const contextManager = new AsyncLocalStorageContextManager();
    contextManager.enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
  });

  afterEach(() => {
    exporter.reset();
    emit.mockClear();
  });

  afterAll(() => {
    trace.disable();
    context.disable();
  });

  it("sends a long step's whole log, in order, in records filled up to the last line that fits in 4 KiB, on the step's span", () => {
    const { step, lines } = aStepThatPrinted(500);

    const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(lines)), step);

    expect(records.length).toBeGreaterThan(1);
    for (const [i, record] of records.entries()) {
      expect(bytes(record.body)).toBeLessThanOrEqual(RECORD_LIMIT);
      const next = records[i + 1];
      if (next) {
        expect(bytes(`${record.body}\n${next.body.split("\n")[0] ?? ""}`)).toBeGreaterThan(RECORD_LIMIT);
      }
    }
    expect(sentLines(records)).toEqual(lines.map((l) => l.text));
    const stepSpan = exporter.getFinishedSpans().find((s) => s.name === step.name);
    for (const record of records) {
      expect(trace.getSpanContext(record.context)?.spanId).toBe(stepSpan?.spanContext().spanId);
    }
  });

  it("stamps each record with the time of its first line", () => {
    const { step, lines } = aStepThatPrinted(500);

    const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(lines)), step);

    const timeOf = new Map(lines.map((l) => [l.text, l.time.getTime()]));
    for (const record of records) {
      expect(millisOf(record.timestamp)).toBe(timeOf.get(record.body.split("\n")[0] ?? ""));
    }
  });

  it("gives a record the highest severity among its lines, keeping GitHub's ##[error] and ##[warning] markers", () => {
    const { step, lines: printed } = aStepThatPrinted(200);
    const lines = printed.map((l, i) => {
      if (i === 10) return { ...l, text: `##[warning]${l.text}` };
      if (i === 60) return { ...l, text: `##[warning]${l.text}` };
      if (i === 70) return { ...l, text: `##[error]${l.text}` };
      return l;
    });

    const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(lines)), step);

    expect(sentLines(records)).toEqual(lines.map((l) => l.text));
    const severityOf = (body: string): string =>
      body.includes("##[error]") ? "ERROR" : body.includes("##[warning]") ? "WARN" : "INFO";
    expect(records.map((r) => r.severityText)).toEqual(records.map((r) => severityOf(r.body)));
    expect(new Set(records.map((r) => r.severityText))).toEqual(new Set(["INFO", "WARN", "ERROR"]));
  });

  it("splits a line longer than 4 KiB, counted in UTF-8 bytes, without breaking a character", () => {
    const { step, lines } = aStepThatPrinted(1);
    const [only] = lines;
    if (!only) throw new Error("the test needs a line");
    const longLine = { ...only, text: "€".repeat(5_000) };

    const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf([longLine])), step);

    expect(records.length).toBeGreaterThan(1);
    for (const record of records) {
      expect(bytes(record.body)).toBeLessThanOrEqual(RECORD_LIMIT);
    }
    expect(records.map((r) => r.body).join("")).toBe(longLine.text);
  });

  it("keeps the pieces of a long line in order, nanoseconds apart within the line's millisecond", () => {
    const { step, lines } = aStepThatPrinted(1);
    const [only] = lines;
    if (!only) throw new Error("the test needs a line");

    const records = recordsOf(
      exportJob(aJobContext({ steps: [step] }), jobLogOf([{ ...only, text: "z".repeat(5 * RECORD_LIMIT) }])),
      step,
    );

    const times = records.map((r) => nanosOf(r.timestamp));
    expect(times.length).toBeGreaterThan(1);
    for (const [i, time] of times.entries()) {
      expect(Number((time - BigInt(only.time.getTime()) * 1_000_000n) / 1_000_000n)).toBe(0);
      const previous = times[i - 1];
      if (previous !== undefined) expect(time > previous).toBe(true);
    }
  });

  it("sends lines outside every step on the job in records of at most 4 KiB", () => {
    const { step } = aStepThatPrinted(0);
    const { lines: outside } = aStepThatPrinted(500, { number: step.number + 1 });
    const job = aJobContext({ steps: [step] });

    const records = exportJob(job, jobLogOf(outside)).filter(
      (r) =>
        r.attributes["cicd.pipeline.task.step.number"] === undefined && r.attributes["code.file.path"] === undefined,
    );

    expect(records.length).toBeGreaterThan(1);
    for (const record of records) {
      expect(bytes(record.body)).toBeLessThanOrEqual(RECORD_LIMIT);
      expect(record.attributes["cicd.pipeline.task.run.id"]).toBe(String(job.id));
    }
    expect(sentLines(records)).toEqual(outside.map((l) => l.text));
  });

  describe("over 2 MiB", () => {
    const linesIn = (mib: number): number => Math.ceil((mib * 1024 * 1024) / (LINE_BYTES + 1));

    it("keeps small steps whole and drops the middle of the largest ones, keeping more of their tail than of their head", () => {
      const small = aStepThatPrinted(100, { number: 1 });
      const huge = aStepThatPrinted(linesIn(3), { number: 2 });
      const large = aStepThatPrinted(linesIn(1.5), { number: 3 });

      const records = exportJob(
        aJobContext({ steps: [small.step, huge.step, large.step] }),
        jobLogOf(small.lines, huge.lines, large.lines),
      );

      expect(sentLines(recordsOf(records, small.step))).toEqual(small.lines.map((l) => l.text));
      for (const { step, lines } of [huge, large]) {
        const sent = sentLines(recordsOf(records, step));
        const texts = lines.map((l) => l.text);
        const headLength = texts.findIndex((text, i) => sent[i] !== text);
        const tailLength = sent.length - headLength;
        expect(headLength).toBeGreaterThan(0);
        expect(sent.slice(0, headLength)).toEqual(texts.slice(0, headLength));
        expect(sent.slice(headLength)).toEqual(texts.slice(-tailLength));
        expect(tailLength).toBeGreaterThan(headLength);
      }
      const sentBytes = records.reduce((sum, r) => sum + bytes(r.body), 0);
      expect(sentBytes).toBeLessThanOrEqual(JOB_LIMIT);
      expect(sentBytes).toBeGreaterThan(JOB_LIMIT * 0.95);
    });

    it("says where a step's lines were dropped, and how many", () => {
      const { step, lines } = aStepThatPrinted(linesIn(3));

      const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(lines)), step);

      const markers = records.filter((r) => r.attributes["cicd.log.dropped_lines"] !== undefined);
      expect(markers).toHaveLength(1);
      const [marker] = markers;
      if (!marker) return;
      const dropped = lines.length - sentLines(records).length;
      expect(marker.attributes["cicd.log.dropped_lines"]).toBe(dropped);
      expect(marker.body).toContain(dropped.toLocaleString("en-US"));
      const headLength = sentLines(records.slice(0, records.indexOf(marker))).length;
      expect(millisOf(marker.timestamp)).toBe(lines[headLength]?.time.getTime());
    });

    it("still sends a step's tail when its last line alone is larger than the step's share", () => {
      const { step, lines } = aStepThatPrinted(linesIn(1));
      const last = lines.at(-1);
      if (!last) throw new Error("the test needs a line");
      const huge = { ...last, text: `${"y".repeat(3 * 1024 * 1024 + 100)}end` };

      const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(lines.slice(0, -1), [huge])), step);

      expect(records.at(-1)?.body.endsWith(`yend`)).toBe(true);
      const sentBytes = records.reduce((sum, r) => sum + bytes(r.body), 0);
      expect(sentBytes).toBeLessThanOrEqual(JOB_LIMIT);
      expect(sentBytes).toBeGreaterThan(JOB_LIMIT * 0.95);
    });

    it("gives the dropped-lines record the highest severity among the lines it stands for", () => {
      const { step, lines } = aStepThatPrinted(linesIn(3));
      const middle = Math.floor(lines.length / 2);
      const failed = lines.map((l, i) => (i === middle ? { ...l, text: `##[error]${l.text}` } : l));

      const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf(failed)), step);

      const marker = records.find((r) => r.attributes["cicd.log.dropped_lines"] !== undefined);
      expect(sentLines(records)).not.toContain(failed[middle]?.text);
      expect(marker?.severityText).toBe("ERROR");
    });

    it("sends a job's only line whole when it fits in 2 MiB, however many records it takes", () => {
      const { step, lines } = aStepThatPrinted(1);
      const [only] = lines;
      if (!only) throw new Error("the test needs a line");
      const nearlyFull = { ...only, text: "w".repeat(JOB_LIMIT - 256) };

      const records = recordsOf(exportJob(aJobContext({ steps: [step] }), jobLogOf([nearlyFull])), step);

      expect(records.filter((r) => r.attributes["cicd.log.dropped_lines"] !== undefined)).toHaveLength(0);
      expect(records.map((r) => r.body).join("")).toBe(nearlyFull.text);
    });

    it("counts a line cut in the middle as one dropped line", () => {
      const { step, lines } = aStepThatPrinted(1);
      const [only] = lines;
      if (!only) throw new Error("the test needs a line");

      const records = recordsOf(
        exportJob(aJobContext({ steps: [step] }), jobLogOf([{ ...only, text: "y".repeat(3 * 1024 * 1024) }])),
        step,
      );

      const marker = records.find((r) => r.attributes["cicd.log.dropped_lines"] !== undefined);
      expect(marker?.attributes["cicd.log.dropped_lines"]).toBe(1);
      expect(marker?.body).toMatch(/^1 line dropped/);
    });
  });
});
