import https from "node:https";
import tls from "node:tls";
import { performance } from "node:perf_hooks";

export function nginxProofRequest({
	port,
	method = "GET",
	path = "/mcp",
	headers = {},
	body = null,
	ca,
	cert,
	key,
	servername = "localhost",
	timeoutMs = 5_000,
	abortAfterMs = null,
}) {
	return new Promise((resolve) => {
		const startedAt = performance.now();
		const chunks = [];
		const chunkTimesMs = [];
		let settled = false;
		let abortTimer = null;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (abortTimer) clearTimeout(abortTimer);
			resolve(Object.freeze({
				...value,
				firstChunkMs: chunkTimesMs[0] ?? null,
				chunkTimesMs: Object.freeze([...chunkTimesMs]),
				durationMs: performance.now() - startedAt,
			}));
		};
		const request = https.request({
			host: "127.0.0.1",
			port,
			servername,
			method,
			path,
			headers,
			ca,
			cert,
			key,
			rejectUnauthorized: true,
			agent: false,
		}, (response) => {
			response.on("data", (chunk) => {
				chunkTimesMs.push(performance.now() - startedAt);
				chunks.push(chunk);
			});
			response.on("end", () => finish({
				status: response.statusCode ?? null,
				headers: response.headers,
				body: Buffer.concat(chunks).toString("utf8"),
				error: null,
			}));
			response.on("error", (error) => finish({ status: null, headers: {}, body: "", error: error.message }));
		});
		request.setTimeout(timeoutMs, () => request.destroy(new Error("request timed out")));
		request.on("error", (error) => finish({ status: null, headers: {}, body: "", error: error.message }));
		if (abortAfterMs !== null) {
			abortTimer = setTimeout(() => request.destroy(new Error("client aborted proof request")), abortAfterMs);
			abortTimer.unref?.();
		}
		if (body !== null) request.write(body);
		request.end();
	});
}

export function nginxRawTlsRequest({
	port,
	requestBytes,
	ca,
	cert,
	key,
	servername = "localhost",
	timeoutMs = 5_000,
}) {
	return new Promise((resolve) => {
		const chunks = [];
		let settled = false;
		const startedAt = performance.now();
		const finish = (error = null) => {
			if (settled) return;
			settled = true;
			const bytes = Buffer.concat(chunks);
			const text = bytes.toString("latin1");
			const match = /^HTTP\/1\.[01] ([0-9]{3})/u.exec(text);
			resolve(Object.freeze({
				status: match ? Number.parseInt(match[1], 10) : null,
				response: text,
				error: error?.message ?? null,
				durationMs: performance.now() - startedAt,
			}));
		};
		const socket = tls.connect({
			host: "127.0.0.1",
			port,
			servername,
			ca,
			cert,
			key,
			rejectUnauthorized: true,
		}, () => socket.end(requestBytes));
		socket.setTimeout(timeoutMs, () => socket.destroy(new Error("raw TLS request timed out")));
		socket.on("data", (chunk) => chunks.push(chunk));
		socket.on("end", () => finish());
		socket.on("close", () => finish());
		socket.on("error", (error) => finish(error));
	});
}
