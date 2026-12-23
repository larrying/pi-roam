// Deterministic mock services for local API review:
//   - webhook receiver (all paths except /v1/chat/completions and /_*), recording events
//   - OpenAI-compatible chat completions endpoint for pi-ai (`openai-completions`), SSE by default
// Control endpoints: GET /_events, GET /_llm, POST /_reset, POST /_mode {status, delayMs}.
import http from "node:http";

const PORT = Number(process.env.PORT ?? 19090);
let events = [];
let llmRequests = [];
let mode = { status: 200, delayMs: 0 };

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

function replyText(prompt) {
	if (prompt.includes("[PLAIN]")) return "Plain answer without a structured block.";
	if (prompt.includes("[BADJSON]")) return "Bad block:\n```json\n{not json}\n```";
	if (prompt.includes("[TWO]")) {
		return 'First:\n```json\n{"branch":"first","summary":"one"}\n```\nSecond:\n```json\n{"branch":"roam/second","commit":"bbb222","summary":"two","changedFiles":["a.ts","b.ts"],"mrUrl":"https://example.invalid/mr/2"}\n```';
	}
	if (prompt.includes("[HUGE]")) {
		const changedFiles = Array.from({ length: 100 }, (_, i) => `${String(i).padStart(3, "0")}-${"a".repeat(495)}`.slice(0, 500));
		const payload = JSON.stringify({
			branch: "roam/huge",
			commit: "c0ffee",
			summary: "s".repeat(2000),
			changedFiles,
			mrUrl: "https://example.invalid/mr/huge",
		});
		return `Huge result.\n\`\`\`json\n${payload}\n\`\`\``;
	}
	return 'Done.\n```json\n{"branch":"roam/test-branch","commit":"aaa111","summary":"completed mock task","changedFiles":["README.md"],"mrUrl":""}\n```';
}

async function handleLlm(req, res, body) {
	let payload = null;
	try {
		payload = JSON.parse(body || "{}");
	} catch {}
	llmRequests.push({ at: Date.now(), url: req.url, headers: req.headers, body: payload });
	const messages = payload?.messages ?? [];
	const prompt = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
	const all = JSON.stringify(messages);
	if (all.includes("[FAIL]")) {
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: "mock failure" } }));
		return;
	}
	if (all.includes("[SLOWLONG]")) await new Promise((r) => setTimeout(r, 12000));
	else if (all.includes("[SLOW]")) await new Promise((r) => setTimeout(r, 4000));
	const content = replyText(prompt);
	const model = payload?.model || "mock-model";
	const id = `chatcmpl-mock-${Date.now()}`;
	if (payload?.stream === false) {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				id,
				object: "chat.completion",
				created: Math.floor(Date.now() / 1000),
				model,
				choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
			}),
		);
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	const mid = Math.max(1, Math.floor(content.length / 2));
	const parts = [content.slice(0, mid), content.slice(mid)];
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) continue;
		res.write(
			sse({
				id,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model,
				choices: [
					{
						index: 0,
						delta: { ...(i === 0 ? { role: "assistant" } : {}), content: parts[i] },
						finish_reason: null,
					},
				],
			}),
		);
	}
	res.write(
		sse({
			id,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
		}),
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

const server = http.createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	if (req.url === "/_events") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				events,
				mode,
				llmRequests: llmRequests.map((r) => ({ at: r.at, url: r.url, model: r.body?.model })),
			}),
		);
		return;
	}
	if (req.url === "/_llm") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ llmRequests }));
		return;
	}
	if (req.url === "/_reset") {
		events = [];
		llmRequests = [];
		mode = { status: 200, delayMs: 0 };
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
		return;
	}
	if (req.url === "/_mode" && req.method === "POST") {
		mode = JSON.parse(body || "{}");
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true, mode }));
		return;
	}
	if (req.url && (req.url.startsWith("/v1/chat/completions") || req.url.includes("/chat/completions"))) {
		await handleLlm(req, res, body);
		return;
	}
	const entry = {
		at: Date.now(),
		method: req.method,
		url: req.url,
		headers: req.headers,
		rawBody: body,
		json: (() => {
			try {
				return JSON.parse(body);
			} catch {
				return null;
			}
		})(),
	};
	events.push(entry);
	if (mode.delayMs > 0) await new Promise((r) => setTimeout(r, mode.delayMs));
	res.writeHead(mode.status || 200, { "content-type": "application/json" });
	res.end(JSON.stringify({ ok: (mode.status || 200) < 300 }));
});

server.listen(PORT, "0.0.0.0", () => console.log(`mock services listening ${PORT}`));
