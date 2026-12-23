// End-to-end HTTP API review suite for roam.task. Runs on the host against the published container port
// (BASE_PORT, default 18799) and the mock services port (CB_PORT, default 19090).
// Requires the mock LLM / callback service (scripts/test/mock-services.mjs) and two Project workspaces created by
// scripts/test/setup-helper (PROJECT_A / PROJECT_B env or /tmp/review-projects.json).
import crypto from "node:crypto";
import http from "node:http";
import { readFileSync } from "node:fs";

const RUN = process.env.RUN_ID || Date.now().toString(36);
const BASE_PORT = Number(process.env.BASE_PORT ?? 18799);
const CB_PORT = Number(process.env.CB_PORT ?? 19090);
const projectsFile = process.env.PROJECTS_FILE || "/tmp/review-projects.json";
const projects = JSON.parse(readFileSync(projectsFile, "utf8"));
const KEYS = {
	crm: process.env.KEY_CRM || "crm-secret-123",
	ops: process.env.KEY_OPS || "ops-secret-123",
	bad: process.env.KEY_BAD || "bad-secret-123",
	dead: process.env.KEY_DEAD || "dead-secret-123",
	limited: process.env.KEY_LIMITED || "limited-secret-123",
};

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
	if (cond) {
		pass++;
		console.log(`PASS ${name}`);
	} else {
		fail++;
		failures.push({ name, detail });
		console.log(`FAIL ${name} :: ${detail}`);
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rawReq(port, method, path, { headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
		const h = { ...headers };
		if (port === BASE_PORT) h.Host = "tasks.internal";
		if (payload !== undefined) {
			h["Content-Type"] = h["Content-Type"] ?? "application/json";
			h["Content-Length"] = Buffer.byteLength(payload);
		}
		const req = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let json;
				try {
					json = JSON.parse(text);
				} catch {
					json = null;
				}
				resolve({ status: res.statusCode, headers: res.headers, text, json });
			});
		});
		req.on("error", reject);
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}
function api(method, path, { key, body, headers = {} } = {}) {
	const h = { ...headers };
	if (key) h.Authorization = `Bearer ${key}`;
	return rawReq(BASE_PORT, method, `/x/roam.task/v1${path}`, { headers: h, body });
}
function cb(method, path, body) {
	return rawReq(CB_PORT, method, path, { body });
}
async function waitFor(fn, timeoutMs = 20000, interval = 200) {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeoutMs) return undefined;
		await sleep(interval);
	}
}
async function waitTask(key, id, pred, timeoutMs = 20000) {
	let last;
	const got = await waitFor(async () => {
		const r = await api("GET", `/tasks/${id}`, { key });
		last = r;
		return pred(r) ? r : undefined;
	}, timeoutMs);
	return got ?? last;
}
const unique = (label) => `${label}-${RUN}-${Math.random().toString(36).slice(2, 8)}`;

async function testAuthValidationAndEdges() {
	let r = await api("GET", "/health");
	check("health no auth 200", r.status === 200 && r.json?.ok === true && r.json?.plugin === "roam.task" && typeof r.json?.version === "string", JSON.stringify(r.json));
	r = await api("GET", "/tasks");
	check("list no auth 401", r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks", { key: "wrong-key" });
	check("list wrong bearer 401", r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", { headers: { "X-API-Key": KEYS.crm } });
	check("list X-API-Key 200", r.status === 200, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", { headers: { Authorization: `bearer ${KEYS.crm}` } });
	check("list lowercase bearer 200", r.status === 200, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", { headers: { Authorization: "Basic abc", "X-API-Key": KEYS.crm } });
	check("list non-bearer auth falls back X-API-Key", r.status === 200, `${r.status}`);

	for (const [label, body] of [
		["array", [1, 2]],
		["null", null],
		["string", "x"],
		["number", 5],
		["empty object", {}],
	]) {
		r = await api("POST", "/tasks", { key: KEYS.crm, body });
		check(`POST ${label} body 400`, r.status === 400, `${r.status} ${r.text.slice(0, 120)}`);
	}
	r = await api("POST", "/tasks", { key: KEYS.crm, body: "{" });
	check("POST malformed json 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "   " } });
	check("POST blank prompt 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "x".repeat(20001) } });
	check("POST prompt >20000 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", title: 123 } });
	check("POST title number 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", source: 123 } });
	check("POST source number 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", requestId: 123 } });
	check("POST requestId number 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", source: "s".repeat(201) } });
	check("POST source >200 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", requestId: "r".repeat(201) } });
	check("POST requestId >200 400", r.status === 400, `${r.status}`);

	// title boundaries & defaults
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", title: "t".repeat(120), source: unique("title120") } });
	check("title 120 accepted", r.status === 202, `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.crm });
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", title: "t".repeat(121) } });
	check("title 121 rejected 400", r.status === 400, `${r.status}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "ok", source: "" } });
	check("empty source defaults to key name", r.status === 202 && r.json?.source === "crm", `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.crm });
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "first line\nsecond line", title: "" } });
	check("empty title defaults from prompt first line", r.status === 202 && r.json?.title === "first line", `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.crm });
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "first line\nsecond line", title: "   " } });
	check("whitespace title defaults from prompt first line", r.status === 202 && r.json?.title === "first line", `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.crm });
	r = await api("POST", "/tasks", { key: KEYS.ops, body: { prompt: "x".repeat(20000), source: unique("p20k") } });
	check("prompt exactly 20000 accepted", r.status === 202 || r.status === 500, `${r.status}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.ops });
	r = await api("POST", "/tasks", { key: KEYS.ops, body: { prompt: "标题测试", title: "任务 ✅", source: "来源-中文" } });
	check("unicode title/source accepted", r.status === 202 && r.json?.title === "任务 ✅" && r.json?.source === "来源-中文", `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await api("POST", `/tasks/${r.json.id}/cancel`, { key: KEYS.ops });

	// list / events query parameter edges
	for (const [q, want] of [
		["limit=0", 400],
		["limit=101", 400],
		["limit=abc", 400],
		["limit=-1", 400],
		["limit=1.5", 400],
		["limit=100", 200],
		["limit=1", 200],
		["notify=failed&limit=5", 200],
		["source=nonexistent-xyz&limit=5", 200],
	]) {
		r = await api("GET", `/tasks?${q}`, { key: KEYS.crm });
		check(`list ${q} -> ${want}`, r.status === want, `${r.status}`);
	}
	r = await api("GET", "/tasks?source=nonexistent-xyz&limit=5", { key: KEYS.crm });
	check("list unknown source empty result", r.status === 200 && r.json?.count === 0 && Array.isArray(r.json?.tasks), JSON.stringify(r.json));

	// unknown / malformed / overlong task ids must not be 500 (404/400)
	for (const path of ["/tasks/does-not-exist", "/tasks/does-not-exist/events"]) {
		r = await api("GET", path, { key: KEYS.crm });
		check(`GET ${path} unknown 404`, r.status === 404, `${r.status}`);
	}
	for (const path of ["/tasks/does-not-exist/cancel", "/tasks/does-not-exist/redeliver"]) {
		r = await api("POST", path, { key: KEYS.crm });
		check(`POST ${path} unknown 404`, r.status === 404, `${r.status}`);
	}
	r = await api("GET", `/tasks/${"x".repeat(101)}`, { key: KEYS.crm });
	check("GET overlong id not 500", [400, 404].includes(r.status), `${r.status} ${r.text.slice(0, 120)}`);
	r = await api("GET", `/tasks/${"x".repeat(5000)}/events`, { key: KEYS.crm });
	check("events overlong id not 500", [400, 404].includes(r.status), `${r.status} ${r.text.slice(0, 120)}`);
	r = await api("POST", `/tasks/${"x".repeat(5000)}/cancel`, { key: KEYS.crm });
	check("cancel overlong id not 500", [400, 404].includes(r.status), `${r.status} ${r.text.slice(0, 120)}`);
	r = await api("GET", "/tasks/does-not-exist/events?limit=0", { key: KEYS.crm });
	check("events unknown with invalid limit either 400/404", [400, 404].includes(r.status), `${r.status}`);
	for (const q of ["limit=0", "limit=201", "limit=abc"]) {
		const er = await api("GET", `/tasks/does-not-exist/events?${q}`, { key: KEYS.crm });
		check(`events invalid ${q} 400/404`, [400, 404].includes(er.status), `${er.status}`);
	}
}

async function createAndWait(key, body, expected = "done", timeout = 25000) {
	const r = await api("POST", "/tasks", { key, body });
	const id = r.json?.id;
	if (!id) return { create: r, task: undefined };
	const task = await waitTask(key, id, (x) => ["done", "failed", "cancelled"].includes(x.json?.status), timeout);
	return { create: r, task };
}

async function testHappyPathAndStructured() {
	await cb("POST", "/_reset", {});
	const src = unique("crm");
	const rid = unique("rid");
	let r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "Please do the thing", requestId: rid, source: src, title: "Happy Task" } });
	check("create valid 202 submitted", r.status === 202 && r.json?.status === "submitted" && !!r.json?.session, `${r.status} ${r.text.slice(0, 220)}`);
	const id = r.json?.id;
	check("create view fields", r.json?.source === src && r.json?.title === "Happy Task" && r.json?.callbackUrl === "http://callback:19090/hook/crm" && r.json?.notify === "pending", JSON.stringify(r.json).slice(0, 320));
	check("create view excludes prompt/password fields", !("prompt" in (r.json ?? {})) && !("key" in (r.json ?? {})) && !("requestId" in (r.json ?? {})), JSON.stringify(Object.keys(r.json ?? {})));
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "Please do the thing", requestId: rid, source: src } });
	check("duplicate 200 duplicate true", r.status === 200 && r.json?.duplicate === true && r.json?.id === id, `${r.status} ${r.text.slice(0, 200)}`);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "different prompt same id", requestId: rid, source: src } });
	check("duplicate ignores different prompt", r.status === 200 && r.json?.id === id && r.json?.duplicate === true);
	r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "Plain", requestId: rid, source: src + "-2" } });
	check("same requestId other source new task", r.status === 202 && r.json?.id !== id, `${r.status} ${r.text.slice(0, 150)}`);
	if (r.json?.id) await waitTask(KEYS.crm, r.json.id, (x) => x.json?.status === "done" || x.json?.status === "failed", 25000);

	const done = await waitTask(KEYS.crm, id, (x) => x.json?.status === "done" || x.json?.status === "failed");
	check("happy task done", done.json?.status === "done", JSON.stringify(done.json).slice(0, 400));
	check("happy answer present", typeof done.json?.answer === "string" && done.json.answer.includes("Done."), String(done.json?.answer).slice(0, 120));
	check("happy result parsed", done.json?.result?.branch === "roam/test-branch" && done.json?.result?.commit === "aaa111" && done.json?.result?.summary === "completed mock task", JSON.stringify(done.json?.result));
	check("happy state terminal null", done.json?.state === null || done.json?.state === undefined, `state=${done.json?.state}`);

	r = await api("GET", `/tasks/${id}/events`, { key: KEYS.crm });
	check("events 200", r.status === 200 && Array.isArray(r.json?.events), `${r.status}`);
	const evNames = (r.json?.events ?? []).map((e) => e.event).reverse();
	for (const want of ["task.created", "task.dispatched", "task.done"]) check(`event ${want}`, evNames.includes(want), evNames.join(","));
	check("events include callback.delivered", evNames.includes("callback.delivered"), evNames.join(","));
	const ats = (r.json?.events ?? []).map((e) => e.at);
	check("events newest first", ats.every((v, i) => i === 0 || ats[i - 1] >= v), JSON.stringify(ats));

	const allLlm = (await cb("GET", "/_llm")).json?.llmRequests ?? [];
	const injected = allLlm.some((x) => JSON.stringify(x.body?.messages ?? []).includes("Delivery instructions (not part of the user's request)"));
	check("structured instruction injected into model prompt", injected, "no Delivery instructions in llmRequests");
	check("saved task view has no prompt field", !("prompt" in (done.json ?? {})), "prompt leaked");

	// structured result variants
	for (const [label, promptText, expectResult, checkFn] of [
		["plain", "plain [PLAIN]", null, (res) => res === null],
		["two blocks uses last", "two [TWO]", "roam/second", (res) => res?.branch === "roam/second" && res?.changedFiles?.length === 2 && res?.mrUrl === "https://example.invalid/mr/2"],
		["bad json null", "bad [BADJSON]", null, (res) => res === null],
		["huge result keeps valid json", "huge [HUGE]", "roam/huge", (res) => res?.branch === "roam/huge" && Array.isArray(res?.changedFiles) && res.changedFiles.length > 0 && res.summary?.length === 2000],
	]) {
		const { task } = await createAndWait(KEYS.crm, { prompt: promptText, source: src });
		check(`${label} done`, task?.json?.status === "done", JSON.stringify(task?.json).slice(0, 300));
		check(`${label} result`, checkFn(task?.json?.result ?? null) && (expectResult === null || task?.json?.result?.branch === expectResult), JSON.stringify(task?.json?.result).slice(0, 200));
	}

	// callbackUrl override attempt in body is ignored
	const srcCb = unique("cboverride");
	const cbTask = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "cb override [PLAIN]", source: srcCb, callbackUrl: "http://evil.invalid/hook" } });
	check("callbackUrl body ignored in view", cbTask.status === 202 && cbTask.json?.callbackUrl === "http://callback:19090/hook/crm", `${cbTask.status} ${cbTask.text.slice(0, 180)}`);
	if (cbTask.json?.id) {
		const w = await waitTask(KEYS.crm, cbTask.json.id, (x) => ["done", "failed"].includes(x.json?.status));
		check("callbackUrl body ignored task done", w.json?.status === "done", JSON.stringify(w.json).slice(0, 200));
		const wSent = await waitTask(KEYS.crm, cbTask.json.id, (x) => x.json?.notify === "sent", 8000);
		check("callbackUrl body ignored callback sent", wSent.json?.notify === "sent", JSON.stringify(wSent.json).slice(0, 200));
		const wrong = (await cb("GET", "/_events")).json.events.find((e) => e.json?.id === cbTask.json.id && e.url !== "/hook/crm");
		check("callbackUrl body ignored actual callback", !wrong, JSON.stringify(wrong?.url));
	}

	// filters / list / isolation
	r = await api("GET", `/tasks?source=${encodeURIComponent(src)}&status=done&limit=100`, { key: KEYS.crm });
	check("list source+status done", r.status === 200 && r.json?.tasks?.length >= 4 && r.json.tasks.every((t) => t.source === src && t.status === "done"), `${r.status} count=${r.json?.count}`);
	r = await api("GET", `/tasks?source=${encodeURIComponent(srcCb)}&notify=sent&status=done&limit=5`, { key: KEYS.crm });
	check("list combined filters", r.status === 200 && r.json?.tasks?.length === 1 && r.json.tasks[0].source === srcCb && r.json.tasks[0].notify === "sent", `${r.status} ${r.text.slice(0, 180)}`);
	r = await api("GET", `/tasks/${id}`, { key: KEYS.ops });
	check("cross-workspace get 404", r.status === 404, `${r.status}`);
	r = await api("POST", `/tasks/${id}/cancel`, { key: KEYS.ops });
	check("cross-workspace cancel 404", r.status === 404, `${r.status}`);
	r = await api("GET", `/tasks/${id}/events`, { key: KEYS.ops });
	check("cross-workspace events 404", r.status === 404, `${r.status}`);
	r = await api("GET", "/tasks?limit=100", { key: KEYS.ops });
	check("ops list excludes crm tasks", r.status === 200 && !(r.json?.tasks ?? []).some((t) => t.id === id), `count=${r.json?.count}`);

	// cross-workspace idempotency must not leak
	const srcShared = unique("shared");
	const ridShared = unique("rid-shared");
	const a = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "crm shared", source: srcShared, requestId: ridShared } });
	check("cross-ws idem: crm created", a.status === 202, `${a.status} ${a.text.slice(0, 150)}`);
	const b = await api("POST", "/tasks", { key: KEYS.ops, body: { prompt: "ops shared", source: srcShared, requestId: ridShared } });
	check("cross-ws idem: ops creates its own task", b.status === 202 && b.json?.id !== a.json?.id && b.json?.duplicate !== true, `status=${b.status} dup=${b.json?.duplicate} id=${b.json?.id}`);
	if (b.json?.id) {
		const opsGet = await api("GET", `/tasks/${b.json.id}`, { key: KEYS.ops });
		check("cross-ws idem: ops task visible to ops", opsGet.status === 200 && opsGet.json?.source === srcShared, `${opsGet.status}`);
		const opsGetA = await api("GET", `/tasks/${a.json?.id}`, { key: KEYS.ops });
		check("cross-ws idem: crm task hidden from ops", opsGetA.status === 404, `${opsGetA.status}`);
	}
	if (a.json?.id) await waitTask(KEYS.crm, a.json.id, (x) => ["done", "failed"].includes(x.json?.status));
	if (b.json?.id) await waitTask(KEYS.ops, b.json.id, (x) => ["done", "failed"].includes(x.json?.status));
}

async function testConcurrencyIdempotencyAndDispatchState() {
	// concurrent duplicate create: exactly one 202, rest 200 duplicate, one row
	const src = unique("race");
	const rid = unique("raceid");
	const rs = await Promise.all(
		Array.from({ length: 10 }, () => api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "race prompt [PLAIN]", source: src, requestId: rid } })),
	);
	const ids = new Set(rs.map((r) => r.json?.id).filter(Boolean));
	const created = rs.filter((r) => r.status === 202).length;
	const dups = rs.filter((r) => r.status === 200 && r.json?.duplicate === true).length;
	check("concurrent duplicate: one 202 rest 200", created === 1 && dups === 9 && ids.size === 1, `statuses=${rs.map((r) => r.status).join(",")} ids=${[...ids].join(",")}`);
	const list = await api("GET", `/tasks?source=${encodeURIComponent(src)}&limit=100`, { key: KEYS.crm });
	check("concurrent duplicate: one row", list.json?.tasks?.length === 1, `count=${list.json?.tasks?.length}`);
	const createdId = [...ids][0];
	if (createdId) await waitTask(KEYS.crm, createdId, (x) => ["done", "failed"].includes(x.json?.status), 25000);

	// During dispatch a queued task must not expose a session (docs: queued => no session yet).
	let partialSeen = 0;
	for (let trial = 0; trial < 8; trial++) {
		const s = unique("dispatchstate");
		const p = api("POST", "/tasks", { key: KEYS.ops, body: { prompt: "dispatch state [PLAIN]", source: s } });
		for (let i = 0; i < 200; i++) {
			const l = await api("GET", `/tasks?source=${encodeURIComponent(s)}&limit=5`, { key: KEYS.ops });
			const t = l.json?.tasks?.[0];
			if (t) {
				if (t.status === "queued" && t.session !== null) partialSeen++;
				if (t.status !== "queued") break;
			}
			await sleep(2);
		}
		const r = await p;
		if (r.json?.id) await waitTask(KEYS.ops, r.json.id, (x) => ["done", "failed", "cancelled"].includes(x.json?.status), 15000);
		await sleep(30);
	}
	check("queued task never exposes session during dispatch", partialSeen === 0, `saw ${partialSeen} partial queued+session rows`);
}

async function testQueueAndLimits() {
	const src = unique("queue");
	const a = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "queue slow [SLOW]", source: src, requestId: unique("a") } });
	check("queue: first submitted", a.status === 202 && a.json?.status === "submitted" && !!a.json?.session, `${a.status} ${a.text.slice(0, 200)}`);
	const b = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "queue b", source: src, requestId: unique("b") } });
	check("queue: second queued", b.status === 202 && b.json?.status === "queued" && b.json?.session === null, `${b.status} ${b.text.slice(0, 200)}`);
	const c = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "queue c", source: src, requestId: unique("c") } });
	check("queue: third queued", c.status === 202 && c.json?.status === "queued", `${c.status} ${c.text.slice(0, 200)}`);
	const d = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "queue d", source: src, requestId: unique("d") } });
	check("maxPending: fourth returns 429", d.status === 429 && d.json?.error === "too many pending tasks" && d.json?.limit === 3, `${d.status} ${d.text}`);
	let getB = await api("GET", `/tasks/${b.json?.id}`, { key: KEYS.crm });
	check("queued GET state null", getB.json?.status === "queued" && getB.json?.state === null, JSON.stringify(getB.json).slice(0, 200));
	const cancelB = await api("POST", `/tasks/${b.json?.id}/cancel`, { key: KEYS.crm });
	check("cancel queued: cancelled stopped false", cancelB.status === 200 && cancelB.json?.status === "cancelled" && cancelB.json?.stopped === false, `${cancelB.status} ${cancelB.text}`);
	const evB = await api("GET", `/tasks/${b.json?.id}/events`, { key: KEYS.crm });
	const bEvs = (evB.json?.events ?? []).map((e) => e.event);
	check("cancel queued events include task.queued and task.cancelled", bEvs.includes("task.queued") && bEvs.includes("task.cancelled"), bEvs.join(","));
	const e = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "queue e", source: src, requestId: unique("e") } });
	check("after cancel queued slot freed: new queued", e.status === 202 && e.json?.status === "queued", `${e.status} ${e.text.slice(0, 150)}`);
	const doneA = await waitTask(KEYS.crm, a.json?.id, (x) => ["done", "failed", "cancelled"].includes(x.json?.status), 25000);
	check("queue: slow A done", doneA.json?.status === "done", JSON.stringify(doneA.json).slice(0, 250));
	const doneC = await waitTask(KEYS.crm, c.json?.id, (x) => ["done", "failed"].includes(x.json?.status), 25000);
	const doneE = await waitTask(KEYS.crm, e.json?.id, (x) => ["done", "failed"].includes(x.json?.status), 25000);
	check("queue: C and E done", doneC.json?.status === "done" && doneE.json?.status === "done", `${doneC.json?.status}/${doneE.json?.status}`);
	const evC = await api("GET", `/tasks/${c.json?.id}/events`, { key: KEYS.crm });
	const evE = await api("GET", `/tasks/${e.json?.id}/events`, { key: KEYS.crm });
	const dispC = (evC.json?.events ?? []).find((x) => x.event === "task.dispatched")?.at ?? 0;
	const dispE = (evE.json?.events ?? []).find((x) => x.event === "task.dispatched")?.at ?? 0;
	check("queue FIFO: C dispatched before E", dispC > 0 && dispE > 0 && dispC <= dispE, `${dispC} vs ${dispE}`);
	const cbB = await waitFor(async () => ((await cb("GET", "/_events")).json?.events ?? []).find((x) => x.json?.id === b.json?.id), 5000);
	check("queued cancel callback task.cancelled", !!cbB && cbB.json?.event === "task.cancelled" && cbB.json?.status === "cancelled", JSON.stringify(cbB?.json ?? null).slice(0, 200));
	const cancelDone = await api("POST", `/tasks/${c.json?.id}/cancel`, { key: KEYS.crm });
	check("cancel done task leaves done", cancelDone.status === 200 && cancelDone.json?.status === "done" && cancelDone.json?.stopped === false, JSON.stringify(cancelDone.json));

	// duplicate while at maxPending bypasses cap
	const gRid = unique("g");
	const f = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "cap slow [SLOW]", source: src, requestId: unique("f") } });
	const g = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "cap g", source: src, requestId: gRid } });
	const h = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "cap h", source: src, requestId: unique("h") } });
	check("cap filled", f.json?.status === "submitted" && g.json?.status === "queued" && h.json?.status === "queued", `${f.status}/${g.status}/${h.status}`);
	const dupCap = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "whatever", source: src, requestId: gRid } });
	check("at maxPending duplicate still 200", dupCap.status === 200 && dupCap.json?.duplicate === true && dupCap.json?.id === g.json?.id, `${dupCap.status} ${dupCap.text.slice(0, 200)}`);
	for (const x of [f, g, h]) if (x.json?.id) await api("POST", `/tasks/${x.json?.id}/cancel`, { key: KEYS.crm });
	await sleep(400);
}

async function testRateLimit() {
	const key = KEYS.limited;
	const statuses = [];
	for (let i = 0; i < 4; i++) {
		const r = await api("POST", "/tasks", { key, body: { prompt: "" } });
		statuses.push({ status: r.status, retryAfter: r.headers["retry-after"], body: r.json });
	}
	check("rate limit: first 3 pass validation", statuses.slice(0, 3).every((s) => s.status === 400), JSON.stringify(statuses.map((s) => s.status)));
	const last = statuses[3];
	check("rate limit: 4th 429 with headers", last.status === 429 && last.body?.error === "rate limit exceeded" && typeof last.body?.retryAfterSeconds === "number" && !!last.retryAfter, JSON.stringify(last));
	const list = await api("GET", "/tasks?limit=1", { key });
	check("rate limit: GET not limited", list.status === 200, `${list.status}`);
	const other = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "" } });
	check("rate limit: other key unaffected", other.status === 400, `${other.status}`);
}

async function testLlmFailureAndSlot() {
	const src = unique("llmfail");
	const r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "please fail [FAIL]", source: src, requestId: unique("fail") } });
	check("llm fail create 202", r.status === 202, `${r.status} ${r.text.slice(0, 150)}`);
	const id = r.json?.id;
	const after = await waitTask(KEYS.crm, id, (x) => ["done", "failed", "cancelled"].includes(x.json?.status), 15000);
	check("llm fail task becomes terminal failed", after.json?.status === "failed" && typeof after.json?.error === "string" && after.json.error.includes("without a final answer"), `status=${after.json?.status} state=${after.json?.state} error=${after.json?.error}`);
	const src2 = unique("afterfail");
	const normal = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "normal after fail", source: src2, requestId: unique("n") } });
	check("after fail: new task submitted", normal.status === 202 && normal.json?.status === "submitted", `${normal.status} ${normal.text.slice(0, 200)}`);
	if (normal.json?.id) {
		const done = await waitTask(KEYS.crm, normal.json.id, (x) => ["done", "failed"].includes(x.json?.status), 20000);
		check("after fail: next task completes", done.json?.status === "done", `status=${done.json?.status} state=${done.json?.state} err=${done.json?.error}`);
	}
	check("llm failure events include task.failed", ((await api("GET", `/tasks/${id}/events`, { key: KEYS.crm })).json?.events ?? []).some((e) => e.event === "task.failed"), "");
}

async function testDeadLetterAndRedeliver() {
	await cb("POST", "/_reset", {});
	await cb("POST", "/_mode", { status: 500, delayMs: 0 });
	const src = unique("dead");
	const r = await api("POST", "/tasks", { key: KEYS.dead, body: { prompt: "dead callback", source: src, requestId: unique("dead") } });
	check("dead key create 500 failed", r.status === 500 && r.json?.status === "failed", `${r.status} ${r.text.slice(0, 200)}`);
	const id = r.json?.id;
	const deadTask = await waitTask(KEYS.dead, id, (x) => x.json?.notify === "failed", 18000);
	check("dead letter notify failed", deadTask.json?.notify === "failed" && deadTask.json?.notifyAttempts === 5, JSON.stringify(deadTask.json).slice(0, 300));
	check("dead letter notifyError HTTP 500", deadTask.json?.notifyError === "HTTP 500", String(deadTask.json?.notifyError));
	check("dead letter nextNotifyAt null", deadTask.json?.nextNotifyAt === null, String(deadTask.json?.nextNotifyAt));
	const events = (await cb("GET", "/_events")).json?.events ?? [];
	const mine = events.filter((e) => e.json?.id === id);
	check("dead letter 5 callback attempts", mine.length === 5, `attempts=${mine.length}`);
	check("callback attempts header 1..5", JSON.stringify(mine.map((e) => e.headers["x-roam-task-attempt"])) === JSON.stringify(["1", "2", "3", "4", "5"]), JSON.stringify(mine.map((e) => e.headers["x-roam-task-attempt"])));
	const ev = await api("GET", `/tasks/${id}/events`, { key: KEYS.dead });
	const evNames = (ev.json?.events ?? []).map((e) => e.event);
	check("dead audit has callback.failed x4 and callback.dead", evNames.filter((x) => x === "callback.failed").length === 4 && evNames.includes("callback.dead"), evNames.slice(0, 12).join(","));
	const deadList = await api("GET", "/tasks?notify=failed&limit=100", { key: KEYS.dead });
	check("list notify=failed includes task", deadList.status === 200 && (deadList.json?.tasks ?? []).some((t) => t.id === id), `count=${deadList.json?.count}`);

	await cb("POST", "/_mode", { status: 200, delayMs: 0 });
	const before = (await cb("GET", "/_events")).json.events.length;
	const red = await api("POST", `/tasks/${id}/redeliver`, { key: KEYS.dead });
	check("redeliver returns pending", red.status === 200 && red.json?.notify === "pending", `${red.status} ${red.text}`);
	const sent = await waitTask(KEYS.dead, id, (x) => x.json?.notify === "sent", 8000);
	check("redeliver delivers and resets attempts", sent.json?.notify === "sent" && sent.json?.notifyAttempts === 1 && sent.json?.notifyError === null, JSON.stringify(sent.json).slice(0, 300));
	const ev2 = await api("GET", `/tasks/${id}/events`, { key: KEYS.dead });
	const ev2Names = (ev2.json?.events ?? []).map((e) => e.event);
	check("redeliver audit callback.retry and delivered", ev2Names.includes("callback.retry") && ev2Names.includes("callback.delivered"), ev2Names.slice(0, 8).join(","));
	const afterEvents = (await cb("GET", "/_events")).json.events;
	check("redeliver one extra callback", afterEvents.length === before + 1, `${before} -> ${afterEvents.length}`);
	const delivered = afterEvents.find((e) => e.json?.id === id);
	if (delivered) {
		const expected = "sha256=" + crypto.createHmac("sha256", KEYS.dead).update(delivered.rawBody).digest("hex");
		check("callback signature valid", delivered.headers["x-roam-task-signature"] === expected, `${delivered.headers["x-roam-task-signature"]} vs ${expected}`);
		check("callback headers/content-type", delivered.headers["x-roam-task-id"] === id && delivered.headers["x-roam-task-event"] === "task.failed" && delivered.headers["user-agent"] === "pi-roam/0.4.0" && String(delivered.headers["content-type"]).includes("application/json"), JSON.stringify(delivered.headers));
		const j = delivered.json ?? {};
		check("callback payload fields", j.id === id && j.event === "task.failed" && j.source === src && j.status === "failed" && "updatedAt" in j && "error" in j && "result" in j, JSON.stringify(j).slice(0, 300));
	}

	const slow = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "redeliver slow [SLOW]", source: unique("crm") } });
	const redSlow = await api("POST", `/tasks/${slow.json?.id}/redeliver`, { key: KEYS.crm });
	check("redeliver non-terminal 409", redSlow.status === 409, `${redSlow.status} ${redSlow.text}`);
	if (slow.json?.id) await api("POST", `/tasks/${slow.json?.id}/cancel`, { key: KEYS.crm });
	const opsTask = await createAndWait(KEYS.ops, { prompt: "ops task [PLAIN]", source: unique("ops") });
	check("ops task done", opsTask.task?.json?.status === "done", JSON.stringify(opsTask.task?.json).slice(0, 200));
	const redNoCb = await api("POST", `/tasks/${opsTask.task?.json?.id}/redeliver`, { key: KEYS.ops });
	check("redeliver no callback 400", redNoCb.status === 400, `${redNoCb.status} ${redNoCb.text}`);
}

async function testCallbackTimeout() {
	await cb("POST", "/_reset", {});
	await cb("POST", "/_mode", { status: 200, delayMs: 6000 });
	const src = unique("timeout");
	const created = await api("POST", "/tasks", { key: KEYS.dead, body: { prompt: "timeout callback", source: src, requestId: unique("t") } });
	check("timeout task failed dispatch", created.status === 500 && created.json?.status === "failed", `${created.status}`);
	const id = created.json?.id;
	const gotAttempt = await waitFor(async () => ((await cb("GET", "/_events")).json?.events ?? []).find((e) => e.json?.id === id), 5000);
	check("timeout callback attempt arrived", !!gotAttempt, "no callback request seen");
	const failedAttempt = await waitTask(KEYS.dead, id, (x) => x.json?.notifyAttempts >= 1 || x.json?.notify === "failed", 14000);
	check("timeout attempt counted and pending", failedAttempt.json?.notify === "pending" && failedAttempt.json?.notifyAttempts === 1 && !!failedAttempt.json?.notifyError, JSON.stringify(failedAttempt.json).slice(0, 300));
	check("timeout error names timeout/abort", /timeout|abort|fetch failed/i.test(failedAttempt.json?.notifyError ?? ""), String(failedAttempt.json?.notifyError));
	check("timeout sets nextNotifyAt", typeof failedAttempt.json?.nextNotifyAt === "number", String(failedAttempt.json?.nextNotifyAt));
	await cb("POST", "/_mode", { status: 200, delayMs: 0 });
	const delivered = await waitTask(KEYS.dead, id, (x) => x.json?.notify === "sent", 10000);
	check("timeout retry delivered as attempt 2", delivered.json?.notify === "sent" && delivered.json?.notifyAttempts === 2 && delivered.json?.notifyError === null, JSON.stringify(delivered.json).slice(0, 300));
	const attempts = ((await cb("GET", "/_events")).json?.events ?? []).filter((e) => e.json?.id === id).map((e) => e.headers["x-roam-task-attempt"]);
	check("timeout callback attempts headers", JSON.stringify(attempts) === JSON.stringify(["1", "2"]), JSON.stringify(attempts));
}

async function testCancelAndRaces() {
	const src = unique("crm");
	let r = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "slow cancel [SLOW]", source: src } });
	check("slow create 202", r.status === 202, `${r.status} ${r.text.slice(0, 150)}`);
	const slowId = r.json?.id;
	await sleep(600);
	r = await api("GET", `/tasks/${slowId}`, { key: KEYS.crm });
	check("slow reaches running/submitted", ["running", "submitted"].includes(r.json?.status), `status=${r.json?.status} state=${r.json?.state}`);
	r = await api("POST", `/tasks/${slowId}/cancel`, { key: KEYS.crm });
	check("cancel active 200 cancelled stopped", r.status === 200 && r.json?.status === "cancelled" && r.json?.stopped === true, JSON.stringify(r.json));
	r = await api("POST", `/tasks/${slowId}/cancel`, { key: KEYS.crm });
	check("cancel terminal idempotent", r.status === 200 && r.json?.status === "cancelled" && r.json?.stopped === false, JSON.stringify(r.json));
	r = await api("GET", `/tasks/${slowId}`, { key: KEYS.crm });
	check("cancelled task stays cancelled", r.json?.status === "cancelled", JSON.stringify(r.json).slice(0, 200));
	const cbEv = await waitFor(async () => ((await cb("GET", "/_events")).json?.events ?? []).find((x) => x.json?.id === slowId), 5000);
	check("cancelled callback delivered", !!cbEv && cbEv.json?.event === "task.cancelled" && cbEv.json?.status === "cancelled", JSON.stringify(cbEv?.json ?? null).slice(0, 200));

	// immediate cancel after 202 (submitted before worker transitions)
	for (let i = 0; i < 3; i++) {
		const c = await api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "immediate cancel [SLOW]", source: unique("imm") } });
		const id = c.json?.id;
		const cancel = await api("POST", `/tasks/${id}/cancel`, { key: KEYS.crm });
		await sleep(800);
		const f = await api("GET", `/tasks/${id}`, { key: KEYS.crm });
		check(`immediate cancel trial ${i} stays cancelled`, cancel.status === 200 && cancel.json?.status === "cancelled" && f.json?.status === "cancelled", `cancel=${cancel.status}/${cancel.json?.status} final=${f.json?.status}`);
	}

	// cancel during dispatch race (discover id via list before dispatch completes)
	let raceBugs = 0;
	const raceTrials = 6;
	for (let t = 0; t < raceTrials; t++) {
		const rs = unique("racecancel");
		const createP = api("POST", "/tasks", { key: KEYS.crm, body: { prompt: "race cancel [SLOW]", source: rs, requestId: unique("rc") } });
		let id;
		for (let i = 0; i < 400 && !id; i++) {
			await sleep(3);
			const l = await api("GET", `/tasks?source=${encodeURIComponent(rs)}&limit=5`, { key: KEYS.crm });
			if (l.status === 200 && l.json?.tasks?.[0]?.id) id = l.json.tasks[0].id;
		}
		const cancelRes = id ? await api("POST", `/tasks/${id}/cancel`, { key: KEYS.crm }) : undefined;
		const created = await createP;
		await sleep(1200);
		const final = id ? await api("GET", `/tasks/${id}`, { key: KEYS.crm }) : undefined;
		if (cancelRes?.status === 200 && cancelRes.json?.status === "cancelled") {
			if (final?.json?.status !== "cancelled") {
				raceBugs++;
				console.log(`race trial ${t}: cancel ok but final=${final?.json?.status} create=${created.status}/${created.json?.status}`);
			}
		} else if (id) {
			console.log(`race trial ${t}: cancel=${cancelRes?.status}/${cancelRes?.text?.slice(0, 100)} create=${created.status}/${created.json?.status} final=${final?.json?.status}`);
			if (final?.json?.status && !["cancelled", "done", "failed"].includes(final.json.status)) await api("POST", `/tasks/${id}/cancel`, { key: KEYS.crm });
		}
		await sleep(100);
	}
	check("cancel during dispatch never resurrects cancelled task", raceBugs === 0, `${raceBugs}/${raceTrials} resurrected`);
}

async function main() {
	console.log(`RUN ${RUN} (base=${BASE_PORT} cb=${CB_PORT})`);
	await cb("POST", "/_reset", {});
	const groups = [
		testAuthValidationAndEdges,
		testHappyPathAndStructured,
		testConcurrencyIdempotencyAndDispatchState,
		testQueueAndLimits,
		testRateLimit,
		testLlmFailureAndSlot,
		testDeadLetterAndRedeliver,
		testCallbackTimeout,
		testCancelAndRaces,
	];
	for (const g of groups) {
		console.log(`--- ${g.name}`);
		try {
			await g();
		} catch (e) {
			fail++;
			failures.push({ name: g.name, detail: String(e?.stack || e) });
			console.log(`FAIL group ${g.name} threw: ${e?.stack || e}`);
		}
	}
	console.log(`SUMMARY pass=${pass} fail=${fail}`);
	if (failures.length) {
		console.log("FAILURES:");
		for (const f of failures) console.log("-", f.name, "::", f.detail);
		process.exitCode = 1;
	}
}
main();
