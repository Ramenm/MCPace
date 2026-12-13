import { spawn } from "node:child_process";
import process from "node:process";

import { PROCESS_OWNER_ENV_KEY, readProcessIdentity } from "../../../scripts/lib/process-tree.mjs";
import {
	guardianFinalMessage,
	guardianSpawnedMessage,
	parseGuardianRequest,
} from "../../../scripts/lib/test-process-guardian-protocol.mjs";

function emptyCleanup() {
	return {
		status: "not-needed",
		observedPids: [],
		remainingPids: [],
		unreapedPids: [],
		signalAttempts: [],
		durationMs: 0,
	};
}

process.once("message", (raw) => {
	const request = parseGuardianRequest(raw);
	const target = spawn(request.command, request.args, {
		cwd: request.cwd,
		env: { ...request.env, [PROCESS_OWNER_ENV_KEY]: request.ownershipMarker },
		stdio: "ignore",
		detached: process.platform !== "win32",
		shell: request.shell,
		windowsHide: request.windowsHide,
	});
	target.once("spawn", () => {
		const identity = readProcessIdentity(target.pid);
		process.send(guardianSpawnedMessage(request.requestId, identity), () => {
			process.send(guardianFinalMessage({
				requestId: request.requestId,
				reason: "exit",
				exitCode: 0,
				signal: null,
				targetIdentity: identity,
				cleanup: emptyCleanup(),
				error: null,
			}), () => process.exit(0));
		});
	});
});
