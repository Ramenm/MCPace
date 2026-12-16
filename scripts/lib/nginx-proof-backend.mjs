import fs from "node:fs";
import http from "node:http";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function jsonResponse(response, status, value) {
	const body = Buffer.from(`${JSON.stringify(value)}\n`);
	response.writeHead(status, {
		"content-type": "application/json",
		"content-length": String(body.length),
		"cache-control": "no-store",
	});
	response.end(body);
}

export async function startNginxProofBackend({ port, socketPath } = {}) {
	if ((port === undefined) === (socketPath === undefined)) {
		throw new Error("proof backend requires exactly one of port or socketPath");
	}
	if (socketPath) fs.rmSync(socketPath, { force: true });
	const requests = [];
	const closedResponses = [];
	const sockets = new Set();
	const server = http.createServer((request, response) => {
		const chunks = [];
		let bodyBytes = 0;
		request.on("data", (chunk) => {
			bodyBytes += chunk.length;
			if (bodyBytes > MAX_BODY_BYTES) {
				request.destroy(new Error("proof request body exceeded limit"));
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			const record = {
				method: request.method,
				url: request.url,
				headers: { ...request.headers },
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(record);
			if (request.url === "/healthz") {
				jsonResponse(response, 200, { ok: true, authorization: request.headers.authorization ?? null });
				return;
			}
			if (request.url !== "/mcp") {
				jsonResponse(response, 404, { error: "not-found" });
				return;
			}
			if (request.headers.authorization !== "Bearer proof-secret") {
				jsonResponse(response, 401, { error: "invalid-token" });
				return;
			}
			if (request.headers["x-proof-mode"] === "close") {
				request.socket.destroy();
				return;
			}
			if (request.headers["x-proof-mode"] === "hold") {
				response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
				response.flushHeaders();
				response.on("close", () => {
					closedResponses.push({ method: request.method, url: request.url, closed: true });
				});
				return;
			}
			if (request.headers["x-proof-mode"] === "stream") {
				response.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-store",
					"x-accel-buffering": "no",
				});
				response.flushHeaders();
				response.write("event: progress\ndata: first\n\n");
				setTimeout(() => response.end("event: result\ndata: final\n\n"), 200).unref?.();
				return;
			}
			jsonResponse(response, 200, {
				ok: true,
				method: request.method,
				url: request.url,
				headers: request.headers,
				body: record.body,
			});
		});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		if (socketPath) server.listen(socketPath, resolve);
		else server.listen(port, "127.0.0.1", resolve);
	});
	return Object.freeze({
		server,
		requests,
		closedResponses,
		address: socketPath ? { kind: "unix", socketPath } : { kind: "tcp", port },
		async close() {
			for (const socket of sockets) socket.destroy();
			server.closeAllConnections?.();
			await new Promise((resolve) => server.close(() => resolve()));
			if (socketPath) fs.rmSync(socketPath, { force: true });
		},
	});
}
