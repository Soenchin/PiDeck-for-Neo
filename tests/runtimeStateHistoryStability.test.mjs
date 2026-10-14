import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadTsCommonJs } from "./helpers/loadTsCommonJs.mjs";

const row = (id, parentId, role, text, usage) => JSON.stringify({ id, parentId, type: "message", message: { role, content: [{ type: "text", text }], ...(usage ? { usage } : {}) } });
const usage = { input: 100, cacheRead: 50, cacheWrite: 50 };
async function fixture(t, content) {
  const directory = await fs.mkdtemp(join(tmpdir(), "pideck-state-history-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const path = join(directory, "session.jsonl");
  await fs.writeFile(path, content);
  return path;
}
function harness(path, promises = fs) {
  const { AgentManager } = loadTsCommonJs("src/main/pi/AgentManager.ts", { stubs: { "node:fs/promises": promises } });
  const manager = new AgentManager(() => ({ id: "p", name: "Project", path: "C:/project" }), () => null, { get: () => ({}) }, {});
  manager.agents.set("a", { tab: { id: "a", projectId: "p", cwd: "C:/project", title: "Session", status: "idle", sessionPath: path, sessionEnvironment: "native", createdAt: 1 }, process: { client: { request: async command => ({ success: true, command: command.type, data: {} }) } } });
  manager.messages.set("a", []);
  return manager;
}

test("concurrent runtime-state refreshes share display history without whole-file reads", async t => {
  let content = JSON.stringify({ id: "image", type: "message", message: { role: "toolResult", content: [{ type: "image", data: "A".repeat(6 * 1024 * 1024) }] } }) + "\n";
  for (let i = 0; i < 16; i++) content += row(`u${i}`, i ? `u${i - 1}` : "image", "user", "hi") + "\n";
  content += row("a", "u15", "assistant", "ok", usage) + "\n";
  const path = await fixture(t, content);
  let wholeReads = 0;
  const manager = harness(path, { ...fs, readFile: async (file, ...args) => {
    if (file === path) { wholeReads++; throw new Error("whole-file session reads exceed the test IO budget"); }
    return fs.readFile(file, ...args);
  } });
  t.after(() => manager.sessionHistoryReader.dispose());
  const [states] = await Promise.all([
    Promise.all(Array.from({ length: 3 }, () => manager.getRuntimeState("a"))),
    manager.loadMessages("a", true),
  ]);
  assert.equal(states[0].cacheHitSampleCount, 1);
  assert.equal(states[0].cacheHitAveragePercent, 25);
  assert.equal(wholeReads, 0, "state refresh cannot allocate the full session text");
  assert.equal(manager.sessionHistoryReader.getDiagnostics().scans, 1);
  assert.equal((await manager.getRuntimeState("a")).cacheHitSampleCount, 1);
  assert.equal(manager.sessionHistoryReader.getDiagnostics().scans, 1);
});

test("runtime-state statistics refresh after tool append and same-length history rewrite", async t => {
  const first = row("a1", null, "assistant", "ok", usage) + "\n";
  const path = await fixture(t, first);
  const manager = harness(path);
  t.after(() => manager.sessionHistoryReader.dispose());
  assert.equal((await manager.getRuntimeState("a")).cacheHitAveragePercent, 25);
  const next = row("a2", "a1", "assistant", "ok", { input: 100, cacheRead: 100, cacheWrite: 0 }) + "\n";
  await fs.appendFile(path, next);
  const states = await Promise.all([manager.getRuntimeState("a"), manager.getRuntimeState("a")]);
  assert.equal(states[0].cacheHitSampleCount, 2);
  assert.equal(states[0].cacheHitAveragePercent, 37.5);
  const meta = await fs.stat(path);
  // Use a valid equal-length JSON rewrite and restore mtime: ctime must still invalidate it.
  await new Promise(resolve => setTimeout(resolve, 20));
  await fs.writeFile(path, (first + next).replace('"cacheRead":50', '"cacheRead":10'));
  await fs.utimes(path, meta.atime, meta.mtime);
  const refreshed = await manager.getRuntimeState("a");
  assert.equal(refreshed.cacheHitSampleCount, 2);
  assert.equal(refreshed.cacheHitAveragePercent, (6.25 + 50) / 2);
});

test("two tool operations publish fresh statistics without overlapping whole-file reads", async t => {
  const path = await fixture(t, row("a1", null, "assistant", "ok", usage) + "\n");
  let wholeReads = 0;
  const manager = harness(path, { ...fs, readFile: async (file, ...args) => {
    if (file === path) { wholeReads++; throw new Error("whole-file read forbidden"); }
    return fs.readFile(file, ...args);
  } });
  t.after(() => manager.sessionHistoryReader.dispose());
  await manager.getRuntimeState("a");
  await fs.appendFile(path, row("a2", "a1", "assistant", "new tool turn", usage) + "\n");
  const { ipcChannels } = loadTsCommonJs("src/shared/ipc.ts");
  const states = [];
  let resolveStates;
  const completed = new Promise(resolve => { resolveStates = resolve; });
  const listener = (channel, event) => {
    if (channel !== ipcChannels.agentsRuntimeState || event.state.cacheHitSampleCount === undefined) return; // Ignore immediate tool-edge patches.
    states.push(event.state);
    if (states.length === 4) resolveStates();
  };
  t.after(manager.onOutput(listener));
  for (const toolCallId of ["tool1", "tool2"]) {
    manager.handlePiEvent("a", { type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "mock-only" } });
    manager.handlePiEvent("a", { type: "tool_execution_end", toolCallId, toolName: "bash", result: { content: [{ type: "text", text: "2 files" }] }, isError: false });
  }
  let timeout;
  try {
    await Promise.race([completed, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("runtime-state pushes timed out")), 3000); })]);
  } finally { clearTimeout(timeout); }
  assert.equal(wholeReads, 0);
  assert.equal(manager.sessionHistoryReader.getDiagnostics().scans, 2, "one original scan and one coalesced append scan");
  for (const state of states) {
    assert.equal(state.cacheHitSampleCount, 2);
    assert.equal(state.cacheHitAveragePercent, 25);
    assert.equal(state.isExecutingTool, false);
  }
});

test("runtime-state unavailable statistics do not prevent querying a healthy runtime", async () => {
  const manager = harness(join(tmpdir(), "missing-pideck-state.jsonl"));
  try {
    const state = await manager.getRuntimeState("a");
    assert.equal(state.cacheHitSampleCount, 0);
    assert.equal(state.cacheHitAveragePercent, undefined);
  } finally { manager.sessionHistoryReader.dispose(); }
});
