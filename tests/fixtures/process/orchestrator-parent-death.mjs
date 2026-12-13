import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { runTestProcess } from "../../../scripts/lib/test-process-runner.mjs";

const [pidFile, guardianFile] = process.argv.slice(2);
if (!pidFile) throw new Error("pid file is required");
if (!guardianFile) throw new Error("guardian file is required");

function writeGuardianState(state) {
	const temporary = `${guardianFile}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	fs.renameSync(temporary, guardianFile);
}

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(fixtureDir, "parent-death-target.mjs");

await runTestProcess(process.execPath, [target, pidFile], {
	cwd: process.cwd(),
	env: process.env,
	timeoutMs: 60_000,
	maxOutputBytes: 1024 * 1024,
	cleanupGraceMs: 250,
	cleanupVerifyMs: 2_000,
	pollIntervalMs: 10,
}, {
	onTargetSpawned({ guardianPid, targetIdentity }) {
		writeGuardianState({ guardianPid, targetPid: targetIdentity.pid });
	},
});
