import { type Attributes, context, logs, type SeverityNumber } from "@opentelemetry/api";

interface ParsedLogLine {
  timestamp: number;
  body: string;
  severityNumber: SeverityNumber;
  severityText: string;
}

/**
 * groundcover cuts a log record's body at 15 KiB (`maxLogContentSize`); records well under it also keep
 * each record's timestamp close to the lines it holds.
 */
const RECORD_LIMIT_BYTES = 4 * 1024;

/** The most of a job's log the action sends; a full CI run's logs are tens of MB. */
const JOB_LIMIT_BYTES = 2 * 1024 * 1024;

/** A failure lands at the end of its step, so a cut step keeps more of its tail. */
const HEAD_SHARE = 0.25;

/** Room left in a cut step's allowance for the record that says lines were dropped. */
const DROPPED_RECORD_BYTES = 128;

const DROPPED_LINES_ATTRIBUTE = "cicd.log.dropped_lines";

type LogPart =
  | { lines: ParsedLogLine[] }
  | { dropped: number; timestamp: number; severityNumber: SeverityNumber; severityText: string };

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** A log's size once its lines are joined into records, one newline between each. */
function sizeOf(lines: ParsedLogLine[]): number {
  return lines.reduce((size, line) => size + byteLength(line.body) + 1, 0);
}

/**
 * Keeps a job's logs within JOB_LIMIT_BYTES: the smaller logs whole, and the head and tail of each
 * log larger than the share they leave for the rest, all of which get that same share.
 */
function capJobLogs<K>(logsByKey: Map<K, ParsedLogLine[]>): Map<K, LogPart[]> {
  // Split first, so no single line outgrows a step's share and empties its head or tail.
  const logs = [...logsByKey].map(([key, lines]) => {
    const split: ParsedLogLine[] = [];
    const lineOf: number[] = [];
    for (const [index, line] of lines.entries()) {
      for (const piece of splitLongLine(line)) {
        split.push(piece);
        lineOf.push(index);
      }
    }
    return { key, lines: split, lineOf, size: sizeOf(split) };
  });
  const allowance = shareOfLargest(
    logs.map((log) => log.size),
    JOB_LIMIT_BYTES,
  );
  return new Map(
    logs.map(({ key, lines, lineOf, size }) => [
      key,
      size > allowance ? dropMiddle(lines, lineOf, allowance) : [{ lines }],
    ]),
  );
}

function shareOfLargest(sizes: number[], budget: number): number {
  const ascending = [...sizes].sort((a, b) => a - b);
  let remaining = budget;
  for (const [i, size] of ascending.entries()) {
    const share = remaining / (ascending.length - i);
    if (size > share) return share;
    remaining -= size;
  }
  return Number.POSITIVE_INFINITY;
}

/** `lineOf[i]` is the index of the log line piece `i` was cut from. */
function dropMiddle(lines: ParsedLogLine[], lineOf: number[], allowance: number): LogPart[] {
  const budget = allowance - DROPPED_RECORD_BYTES;
  const head = linesThatFit(lines, budget * HEAD_SHARE);
  const tail = linesThatFit([...lines].reverse(), budget - sizeOf(head)).reverse();
  const firstDropped = lines[head.length];
  const first = lineOf[head.length];
  const last = lineOf[lines.length - tail.length - 1];
  if (!firstDropped || first === undefined || last === undefined) return [{ lines }];
  // Filtering by severity still finds a step whose error lines were dropped.
  let highest = firstDropped;
  for (let i = head.length; i < lines.length - tail.length; i++) {
    const piece = lines[i];
    if (piece && piece.severityNumber > highest.severityNumber) highest = piece;
  }
  return [
    { lines: head },
    {
      // A line cut in the middle counts once.
      dropped: last - first + 1,
      timestamp: firstDropped.timestamp,
      severityNumber: highest.severityNumber,
      severityText: highest.severityText,
    },
    { lines: tail },
  ];
}

function linesThatFit(lines: ParsedLogLine[], budget: number): ParsedLogLine[] {
  let size = 0;
  let count = 0;
  for (const line of lines) {
    size += byteLength(line.body) + 1;
    if (size > budget) break;
    count += 1;
  }
  return lines.slice(0, count);
}

/** Lines joined into records of at most RECORD_LIMIT_BYTES, each at its first line's time and its highest severity. */
function toRecords(lines: ParsedLogLine[]): ParsedLogLine[] {
  const records: ParsedLogLine[] = [];
  let bodies: string[] = [];
  let size = 0;
  let current: ParsedLogLine | undefined;

  const close = (): void => {
    if (current) records.push({ ...current, body: bodies.join("\n") });
  };

  for (const line of lines.flatMap(splitLongLine)) {
    const lineSize = byteLength(line.body);
    if (current && size + 1 + lineSize <= RECORD_LIMIT_BYTES) {
      bodies.push(line.body);
      size += 1 + lineSize;
      if (line.severityNumber > current.severityNumber) {
        current = { ...current, severityNumber: line.severityNumber, severityText: line.severityText };
      }
    } else {
      close();
      current = line;
      bodies = [line.body];
      size = lineSize;
    }
  }
  close();
  return records;
}

/** Cuts on UTF-8 character boundaries, so no piece ends inside a multi-byte character. */
function splitLongLine(line: ParsedLogLine): ParsedLogLine[] {
  if (byteLength(line.body) <= RECORD_LIMIT_BYTES) return [line];
  const utf8 = Buffer.from(line.body, "utf8");
  const pieces: ParsedLogLine[] = [];
  let start = 0;
  while (start < utf8.length) {
    let end = Math.min(start + RECORD_LIMIT_BYTES, utf8.length);
    // A continuation byte (10xxxxxx) can't start a character; back off to one that can.
    while (end < utf8.length && ((utf8[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    pieces.push({ ...line, body: utf8.toString("utf8", start, end) });
    start = end;
  }
  return pieces;
}

/** Emits a log as records in the active span's context, with a record wherever lines were dropped. */
function emitLog(parts: LogPart[], attributes: Attributes): void {
  const logger = logs.getLogger("otel-cicd-export-action");
  const activeContext = context.active();

  for (const part of parts) {
    if ("dropped" in part) {
      logger.emit({
        timestamp: new Date(part.timestamp),
        body: `${part.dropped.toLocaleString("en-US")} ${part.dropped === 1 ? "line" : "lines"} dropped here: the action sends at most ${JOB_LIMIT_BYTES / 1024 / 1024} MiB of a job's log.`,
        severityNumber: part.severityNumber,
        severityText: part.severityText,
        context: activeContext,
        attributes: { ...attributes, [DROPPED_LINES_ATTRIBUTE]: part.dropped },
      });
      continue;
    }
    for (const record of toRecords(part.lines)) {
      logger.emit({
        timestamp: new Date(record.timestamp),
        body: record.body,
        severityNumber: record.severityNumber,
        severityText: record.severityText,
        context: activeContext,
        attributes,
      });
    }
  }
}

export { capJobLogs, emitLog, type LogPart, type ParsedLogLine };
