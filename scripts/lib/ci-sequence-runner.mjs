function stepFailed(result) {
	return (
		result.status !== 0 ||
		result.signal !== null ||
		result.error !== null ||
		result.timedOut === true
	);
}

export async function runCiSequence(steps, { runStep, onStepStart = null } = {}) {
	if (!Array.isArray(steps)) throw new TypeError("CI steps must be an array");
	if (typeof runStep !== "function") throw new TypeError("runStep must be a function");
	if (onStepStart !== null && typeof onStepStart !== "function") {
		throw new TypeError("onStepStart must be a function");
	}
	const results = [];
	for (const step of steps) {
		if (onStepStart) await onStepStart(step);
		const result = await runStep(step);
		results.push(result);
		if (stepFailed(result)) {
			return Object.freeze({
				status: "fail",
				failedStep: step.label,
				exitCode:
					Number.isInteger(result.status) && result.status !== 0
						? result.status
						: 1,
				results: Object.freeze([...results]),
			});
		}
	}
	return Object.freeze({
		status: "pass",
		failedStep: null,
		exitCode: 0,
		results: Object.freeze([...results]),
	});
}
