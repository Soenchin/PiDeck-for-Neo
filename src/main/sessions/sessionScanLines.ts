import { open } from "node:fs/promises";
import { scanJsonl } from "../pi/JsonlScanner";

/** Copy short display text so V8 sliced strings cannot retain a multi-megabyte source row. */
export function copyScanTextPrefix(text: string, length: number): string {
  return text.slice(0, length).split("").join("");
}

/** Startup metadata scans retain one bounded JSONL row, never the entire image history. */
export async function* readSessionScanLines(filePath: string): AsyncGenerator<string> {
  const handle = await open(filePath, "r");
  try {
    // A fixed end prevents an actively growing session from keeping startup busy forever.
    const { size } = await handle.stat();
    for await (const row of scanJsonl(handle, 0, size)) {
      if (row.text.trim()) yield row.text;
    }
  } finally {
    // Includes early return from header/project lookups and malformed/oversized rows.
    await handle.close();
  }
}
