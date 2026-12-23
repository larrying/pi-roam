// Configuration-mode tests for roam.task. Assumes the container is started with the matching env scenario.
// Usage: RUN_ID=... node scripts/test/config-test.mjs single
//        (single mode): PI_ROAM_TASK_KEY / WORKSPACE / NAME / CALLBACK_URL, STRUCTURED=off, MAX_ACTIVE=0
import crypto from "node:crypto";
import http from "node:http";

const RUN = process.env.RUN_ID || Date.now().toString(36);
const BASE_PORT = Number(process.env.BASE_PORT ?? 18799);
const CB_PORT = Number(process.env.CB_PORT ?? 19090);
const SINGLE_KEY = process.env.KEY_SINGLE || "single-secret-123";
let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail = "") {
	if (cond) {
		pass++;
		console.log(`PASS ${name}`);
	} else {
		fail++;
		failures.push(`${name} :: ${detail}`);
		console.log(`FAIL ${name} :: ${detail}`);
	}
}
function rawReq(port, method, path, { headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const p = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
		const h = { ...headers };
		if (port === BASE_PORT) h.Host = "tasks.internal";
		if (p !== undefined) {
			h["Content-Type"] = h["Content-Type"] ?? "application/json";
			h["Content-Length"] = Buffer.byteLength(p);
		}
		const r = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (res) => {
			const cs = [];
			res.on("data", (c) => cs.push(c));
			res.on("end", () => {
				const text = Buffer.concat(cs).toString("utf8");
				let json;
				try {
					json = JSON.parse(text);
				} catch {
					json = null;
				}
				resolve({ status: res.statusCode, headers: res.headers, text, json });
			});
		});
		r.on("error", reject);
		if (p !== undefined) r.write(p);
		r.end();
	});
}
const api = (method, path, key, body) =>
	rawReq(BASE_PORT, method, `/x/roam.task/v1${path}`, {
		headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}) },
		body,
	});
const cb = (method, path, body) => rawReq(CB_PORT, method, path, { body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000) {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) return undefined;
		await sleep(200);
	}
}
async function waitTask(key, id, pred, timeout = 20000) {
	let last;
	return (
		(await waitFor(async () => {
			const r = await api("GET", `/tasks/${id}`, key);
			last = r;
			return pred(r) ? r : undefined;
		}, timeout)) ?? last
	);
}

async function singleMode() {
	const SINGLE = SINGLE_KEY;
	await cb("POST", "/_reset", {});
	let r = await api("GET", "/health");
	check("single: health no auth", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
	r = await api("GET", "/tasks", SINGLE);
	check("single: key auth works", r.status === 200, `${r.status}`);
	r = await api("GET", "/tasks", "crm-secret-123");
	check("single: old multi key rejected 401", r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks");
	check("single: no auth 401", r.status === 401, `${r.status}`);
	const src = "single-drop-" + RUN;
	r = await api("POST", "/tasks", SINGLE, { prompt: "single task [PLAIN]", requestId: "single-" + RUN, source: src });
	check(
		"single: create submitted (defaults source? explicit source used)",
		r.status === 202 && r.json?.status === "submitted",
		`${r.status} ${r.text.slice(0, 200)}`,
	);
	check("single: callback from env", r.json?.callbackUrl === "http://callback:19090/hook/single", String(r.json?.callbackUrl));
	const id = r.json?.id;
	const done = await waitTask(SINGLE, id, (x) => ["done", "failed"].includes(x.json?.status), 20000);
	check("single: task done", done.json?.status === "done" && done.json?.answer?.includes("Plain answer"), JSON.stringify(done.json).slice(0, 250));
	const cbEv = await waitFor(async () => ((await cb("GET", "/_events")).json?.events ?? []).find((e) => e.json?.id === id && e.url === "/hook/single"), 6000);
	check("single: callback delivered to env URL", !!cbEv, "");
	if (cbEv) {
		const sig = "sha256=" + crypto.createHmac("sha256", SINGLE).update(cbEv.rawBody).digest("hex");
		check("single: callback signature", cbEv.headers["x-roam-task-signature"] === sig, "bad signature");
	}
	const llm = (await cb("GET", "/_llm")).json?.llmRequests ?? [];
	check(
		"structured=off: no delivery instructions",
		llm.length > 0 && !llm.some((x) => JSON.stringify(x.body?.messages ?? []).includes("Delivery instructions")),
		"instruction still present",
	);
	// default source when omitted = key name "single"
	r = await api("POST", "/tasks", SINGLE, { prompt: "single default source [PLAIN]", requestId: "single-src-" + RUN });
	check("single: default source is PI_ROAM_TASK_NAME", r.status === 202 && r.json?.source === "single", `${r.status} ${r.text.slice(0, 120)}`);
	if (r.json?.id) await waitTask(SINGLE, r.json.id, (x) => ["done", "failed"].includes(x.json?.status), 20000);

	// MAX_ACTIVE=0: both submitted concurrently
	const s = "unlimited-" + RUN;
	const u1 = await api("POST", "/tasks", SINGLE, { prompt: "unlimited one [SLOW]", source: s, requestId: "u1-" + RUN });
	const id1 = u1.json?.id;
	check("unlimited: first submitted", u1.status === 202 && u1.json?.status === "submitted", `${u1.status} ${u1.text.slice(0, 150)}`);
	const u2 = await api("POST", "/tasks", SINGLE, { prompt: "unlimited two [SLOW]", source: s, requestId: "u2-" + RUN });
	const id2 = u2.json?.id;
	check("unlimited: second submitted not queued", u2.status === 202 && u2.json?.status === "submitted", `${u2.status} ${u2.text.slice(0, 200)}`);
	for (const x of [id1, id2]) if (x) await api("POST", `/tasks/${x}/cancel`, SINGLE);
	await sleep(300);
}

const mode = process.argv[2] ?? "single";
if (mode === "single") await singleMode();
else {
	console.error(`unknown mode ${mode}`);
	process.exit(2);
}
console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail > 0) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
