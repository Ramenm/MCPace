import { spawn } from "node:child_process";
import fs from "node:fs";
import process from "node:process";

const [pidFile] = process.argv.slice(2);
if (!pidFile) throw new Error("pid file is required");

function writePidState(state) {
	const temporary = `${pidFile}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(state)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
	fs.renameSync(temporary, pidFile);
}

writePidState({ targetPid: process.pid });
let handled = false;
process.on("SIGTERM", () => {
	if (handled) return;
	handled = true;
	const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
		detached: true,
		stdio: "ignore",
		env: process.env,
		windowsHide: true,
	});
	descendant.unref();
	writePidState({ targetPid: process.pid, descendantPid: descendant.pid });
	setImmediate(() => process.exit(0));
});
setInterval(() => {}, 1000);
