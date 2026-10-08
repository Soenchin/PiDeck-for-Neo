import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

// Exercise the public startup scan with a bounded IO budget, without allocating GBs in CI.
async function fixture(t) {
  const home = await fsp.mkdtemp(join(tmpdir(), "pideck-scan-memory-"));
  const root = join(home, ".pi", "agent", "sessions");
  await fsp.mkdir(root, { recursive: true });
  let active = 0;
  const forbidden = [];
  function guard(path) {
    if (String(path).endsWith(".jsonl")) {
      forbidden.push(path);
      throw new Error("Whole-session reads exceed startup IO budget");
    }
  }
  const { SessionScanner } = loadTsCommonJs("src/main/sessions/SessionScanner.ts", {
    stubs: {
      electron: { app: { getPath: name => name === "home" ? home : join(home, "user-data") }, shell: {} },
      "node:fs": { ...fs, readFileSync: (...args) => { guard(args[0]); return fs.readFileSync(...args); } },
      "node:fs/promises": {
        ...fsp,
        readFile: async (...args) => { guard(args[0]); return fsp.readFile(...args); },
        open: async (...args) => {
          const handle = await fsp.open(...args);
          active++;
          if (active > 1) {
            active--;
            await handle.close();
            throw new Error("Concurrent session streams exceed startup IO budget");
          }
          return {
            read: (...readArgs) => handle.read(...readArgs),
            stat: () => handle.stat(),
            close: async () => { active--; await handle.close(); },
          };
        },
      },
    },
  });
  const scanner = new SessionScanner();
  t.after(async () => {
    await scanner.flushSummaryCache();
    assert.equal(active, 0, "all session handles must close");
    await fsp.rm(home, { recursive: true, force: true });
  });
  return { home, root, scanner, forbidden };
}

test("startup scans concurrent projects and image histories within one stream budget", async t => {
  const { root, scanner, forbidden } = await fixture(t);
  for (let index = 0; index < 4; index++) {
    const entries = [
      { type: "session", cwd: "/workspace", id: `s${index}` },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "你好 scan" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "image", data: "x".repeat(2 * 1024 * 1024) }] } },
      { type: "message", message: { role: "assistant", provider: "test", model: "latest", content: "done" } },
      { type: "session_info", name: `Latest ${index}` },
    ];
    await fsp.writeFile(join(root, `${index}.jsonl`), entries.map(entry => JSON.stringify(entry)).join("\r\n"));
  }
  const results = await Promise.all([scanner.list(), scanner.list("/workspace")]);
  for (const summaries of results) {
    assert.equal(summaries.length, 4);
    for (const summary of summaries) {
      assert.match(summary.name, /^Latest /);
      assert.equal(summary.preview, "你好 scan");
      assert.equal(summary.messageCount, 3);
      assert.equal(summary.model.modelId, "latest");
    }
  }
  assert.deepEqual(forbidden, []);
});

test("parent-project matching streams history instead of rereading the complete file", async t => {
  const { root, scanner, forbidden } = await fixture(t);
  await fsp.writeFile(join(root, "parent.jsonl"), [
    { type: "session", cwd: "/workspace" },
    { type: "message", message: { role: "user", content: "x".repeat(300000) + " /workspace/child" } },
  ].map(entry => JSON.stringify(entry)).join("\n"));
  const summaries = await scanner.list("/workspace/child");
  assert.equal(summaries.length, 1);
  assert.deepEqual(forbidden, []);
});

test("import metadata lookup stops at the Codex header without loading its history", async t => {
  const { root, home, scanner, forbidden } = await fixture(t);
  const codexRoot = join(home, ".codex", "sessions");
  await fsp.mkdir(codexRoot, { recursive: true });
  const sourcePath = join(codexRoot, "source.jsonl");
  await fsp.writeFile(sourcePath, JSON.stringify({ type: "session_meta", payload: { thread_source: "subagent", parent_thread_id: "parent" } }) + "\n" + "not needed".repeat(100000));
  await fsp.writeFile(join(root, "import.jsonl"), JSON.stringify({ type: "codex_import", sourcePath }));
  const summaries = await scanner.list();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].codexParentThreadId, "parent");
  assert.deepEqual(forbidden, []);
});

test("a malformed history closes its stream and does not block later scans or repairs", async t => {
  const { root, scanner } = await fixture(t);
  const path = join(root, "broken.jsonl");
  await fsp.writeFile(path, "{broken\n");
  assert.equal((await scanner.list()).length, 0);
  await fsp.writeFile(path, JSON.stringify({ type: "session_info", name: "Repaired" }));
  const summaries = await scanner.list();
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].name, "Repaired");
});

test("bounded title text preserves the first Untitled message fallback", async t => {
  const { root, scanner } = await fixture(t);
  await fsp.writeFile(join(root, "title.jsonl"), [
    { type: "message", message: { role: "user", content: "Untitled" } },
    { type: "message", message: { role: "user", content: "Later user message must not become the title" } },
    { type: "message", message: { role: "assistant", content: "First assistant title" } },
  ].map(entry => JSON.stringify(entry)).join("\n"));
  const [summary] = await scanner.list();
  assert.equal(summary.name, "First assistant title");
});
