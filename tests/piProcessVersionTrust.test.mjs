import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

const require = createRequire(import.meta.url);

function transpile(filePath) {
	return ts.transpileModule(readFileSync(filePath, "utf8"), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
}

function createChildProcess() {
	const child = new EventEmitter();
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.kill = () => true;
	return child;
}

function loadPiProcess(spawnImpl, getVersionStdout = () => "1.5.2\n") {
	const loadSandboxed = (filePath, name) => {
		const sandbox = { exports: {}, require };
		vm.runInNewContext(transpile(filePath), sandbox, { filename: name });
		return sandbox.exports;
	};
	const paths = loadSandboxed("src/main/wsl/WslPaths.ts", "WslPaths.ts");
	const extensionFilter = loadSandboxed("src/main/pi/piExtensionFilter.ts", "piExtensionFilter.ts");

	class FakeRpcClient extends EventEmitter {
		close() {}
	}
	class FakePiLocator {}

	const sandbox = {
		Buffer,
		console: { log() {}, warn() {}, error() {} },
		exports: {},
		process,
		require: (id) => {
			if (id === "node:child_process") {
				return {
					execFile: (_command, _args, _options, callback) => {
						const out = typeof getVersionStdout === "function" ? getVersionStdout() : getVersionStdout;
						process.nextTick(() => callback(null, out, ""));
						return new EventEmitter();
					},
					spawn: spawnImpl,
				};
			}
			if (id === "./PiRpcClient") return { PiRpcClient: FakeRpcClient };
			if (id === "./PiLocator") return { PiLocator: FakePiLocator };
			if (id === "../wsl/WslPaths") return paths;
			if (id === "./piExtensionFilter") return extensionFilter;
			if (id === "../extensions/builtInExtensions") {
				return { appendBuiltInExtensionArgs: (args) => [...args] };
			}
			if (id === "../logging/sharedLogger") {
				return { getAppLogger: () => null };
			}
			return require(id);
		},
	};
	vm.runInNewContext(transpile("src/main/pi/PiProcess.ts"), sandbox, {
		filename: "PiProcess.ts",
	});
	return sandbox.exports;
}

function createLocator(command = "C:\\test\\pi.cmd") {
	return {
		resolveCommand: () => command,
		createInvocation: (_command, args) => ({
			command,
			args: [...args],
			shell: false,
		}),
		createProcessEnv: () => ({}),
	};
}

test("PiProcess.versionSupportsTrustFlags correctly identifies semver >= 0.79.0", () => {
	const { PiProcess } = loadPiProcess(() => createChildProcess());

	assert.equal(PiProcess.versionSupportsTrustFlags("0.78.9"), false);
	assert.equal(PiProcess.versionSupportsTrustFlags("0.79.0"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags("0.79.4"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags("0.85.1"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags("1.0.0"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags("1.5.2"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags("2.0.0"), true);
	assert.equal(PiProcess.versionSupportsTrustFlags(null), false);
	assert.equal(PiProcess.versionSupportsTrustFlags(undefined), false);
	assert.equal(PiProcess.versionSupportsTrustFlags(""), false);
	assert.equal(PiProcess.versionSupportsTrustFlags("invalid"), false);
});

test("Pi 1.5.2 passes --approve and --no-approve trust flags on start", async () => {
	let capturedArgs = [];
	const child = createChildProcess();
	const { PiProcess } = loadPiProcess(
		(_cmd, args) => {
			capturedArgs = args;
			return child;
		},
		() => "1.5.2\n",
	);

	// Test approve flag with Pi 1.5.2
	const piApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-1.5.2.cmd"));
	await piApprove.start(undefined, "approve");
	assert.ok(capturedArgs.includes("--approve"), `Expected --approve in args for Pi 1.5.2, got: ${capturedArgs.join(" ")}`);

	// Test no-approve flag with Pi 1.5.2
	const piNoApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-1.5.2-b.cmd"));
	await piNoApprove.start(undefined, "no-approve");
	assert.ok(capturedArgs.includes("--no-approve"), `Expected --no-approve in args for Pi 1.5.2, got: ${capturedArgs.join(" ")}`);
});

test("Pi 0.85.1 passes --approve and --no-approve trust flags on start", async () => {
	let capturedArgs = [];
	const child = createChildProcess();
	const { PiProcess } = loadPiProcess(
		(_cmd, args) => {
			capturedArgs = args;
			return child;
		},
		() => "0.85.1\n",
	);

	const piApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-0.85.1.cmd"));
	await piApprove.start(undefined, "approve");
	assert.ok(capturedArgs.includes("--approve"), `Expected --approve in args for Pi 0.85.1, got: ${capturedArgs.join(" ")}`);

	const piNoApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-0.85.1-b.cmd"));
	await piNoApprove.start(undefined, "no-approve");
	assert.ok(capturedArgs.includes("--no-approve"), `Expected --no-approve in args for Pi 0.85.1, got: ${capturedArgs.join(" ")}`);
});

test("Legacy Pi 0.78.0 silently skips --approve and --no-approve trust flags", async () => {
	let capturedArgs = [];
	const child = createChildProcess();
	const { PiProcess } = loadPiProcess(
		(_cmd, args) => {
			capturedArgs = args;
			return child;
		},
		() => "0.78.0\n",
	);

	const piApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-0.78.0.cmd"));
	await piApprove.start(undefined, "approve");
	assert.ok(!capturedArgs.includes("--approve"), `Did not expect --approve in args for Pi 0.78.0, got: ${capturedArgs.join(" ")}`);

	const piNoApprove = new PiProcess("/tmp/project", {}, createLocator("C:\\test\\pi-0.78.0-b.cmd"));
	await piNoApprove.start(undefined, "no-approve");
	assert.ok(!capturedArgs.includes("--no-approve"), `Did not expect --no-approve in args for Pi 0.78.0, got: ${capturedArgs.join(" ")}`);
});
