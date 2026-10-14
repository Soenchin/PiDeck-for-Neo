// Replay the production runtime-state boundary without Electron, Pi, tools or model calls.
import { spawn } from "node:child_process";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadTsCommonJs } from "../tests/helpers/loadTsCommonJs.mjs";
const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const sessionPath = option("--session");
if (!sessionPath) throw new Error("Usage: node scripts/benchmark-session-state.mjs --session <jsonl> [--concurrency 3]");
const concurrency = Number(option("--concurrency", "3"));
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("concurrency must be 1..8");
if (!args.includes("--child")) {
  // Heap cap and hard deadline contain a failing replay; native buffers are not covered by the V8 cap.
  const child = spawn(process.execPath, ["--max-old-space-size=512", fileURLToPath(import.meta.url), ...args, "--child"], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout = (stdout + data).slice(-32768); });
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-8192); });
  const timer = setTimeout(() => child.kill(), 90000);
  child.on("error", error => { clearTimeout(timer); console.error(error.message); process.exitCode = 1; });
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    console.log(JSON.stringify({ heapCapMiB: 512, timeoutMs: 90000, exitCode: code, signal, stdout: stdout.trim(), stderr: stderr.trim() }, null, 2));
    process.exitCode = code === 0 ? 0 : 1;
  });
} else {
  const { AgentManager } = loadTsCommonJs("src/main/pi/AgentManager.ts");
  const cwd = process.cwd();
  const manager = new AgentManager(() => ({ id: "p", name: "Replay", path: cwd }), () => null, { get: () => ({}) }, {});
  manager.agents.set("a", { tab: { id: "a", projectId: "p", cwd, title: "Replay", status: "idle", sessionPath, sessionEnvironment: "native", createdAt: 1 }, process: { client: { request: async command => ({ success: true, command: command.type, data: {} }) } } });
  const file = await stat(sessionPath);
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const results = [];
  try {
    for (const label of ["cold-state", "hot-state"]) {
      const start = performance.now();
      const states = await Promise.all(Array.from({ length: concurrency }, () => manager.getRuntimeState("a")));
      results.push({ label, elapsedMs: Math.round(performance.now() - start), sampleCount: states[0].cacheHitSampleCount, average: states[0].cacheHitAveragePercent, latest: states[0].cacheHitPercent, contextMessageTokens: states[0].contextMessageTokens });
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    console.log(JSON.stringify({ fileBytes: file.size, concurrency, maxRssBytes: process.resourceUsage().maxRSS * 1024, memory: process.memoryUsage(), eventLoopDelayMaxMs: Math.round(delay.max / 1e6), index: manager.sessionHistoryReader.getDiagnostics(), results }));
  } finally {
    delay.disable();
    manager.sessionHistoryReader.dispose();
  }
}
