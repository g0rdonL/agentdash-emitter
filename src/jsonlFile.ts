import { closeSync, fstatSync, openSync, readSync } from "fs";

/** Parsed JSON objects from the first `maxBytes` of a JSONL file. */
export function readHeadJsonl(filePath: string, maxBytes = 128 * 1024): any[] {
  return parseLines(readSlice(filePath, maxBytes, "head"), "head");
}

/** Parsed JSON objects from the last `maxBytes` of a JSONL file, in order. */
export function readTailJsonl(filePath: string, maxBytes = 256 * 1024): any[] {
  return parseLines(readSlice(filePath, maxBytes, "tail"), "tail");
}

function readSlice(filePath: string, maxBytes: number, end: "head" | "tail"): string {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return "";
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    const pos = end === "head" ? 0 : size - len;
    const n = readSync(fd, buf, 0, len, pos);
    return buf.toString("utf-8", 0, n);
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function parseLines(text: string, end: "head" | "tail"): any[] {
  const lines = text.split("\n");
  // A slice boundary can cut a line in half: drop that fragment.
  if (end === "tail" && lines.length > 1) lines.shift();
  const out: any[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partial or malformed line */
    }
  }
  return out;
}

const LABEL_MAX = 40;

/** Whitespace-flattened, trimmed to a widget row. Null for empty / tag-like text. */
export function toLabel(raw: unknown): string | null {
  const flat = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!flat || flat.startsWith("<")) return null;
  return flat.length > LABEL_MAX ? flat.slice(0, LABEL_MAX - 1) + "…" : flat;
}
