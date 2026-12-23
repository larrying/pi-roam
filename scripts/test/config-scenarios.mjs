// Invalid / edge configuration scenarios. Each scenario expects the container to be started with the env described
// in scripts/test/run-review.sh for that scenario name.
import crypto from "node:crypto";
import http from "node:http";

const BASE_PORT = Number(process.env.BASE_PORT ?? 18799);
const CB_PORT = Number(process.env.CB_PORT ?? 19090);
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
function raw(port, method, path, { headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const p = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
		const h = { ...headers };
		if (port === BASE_PORT) h.Host = "tasks.internal";
		if (p !== undefined) {
			h["Content-Type"] = "application/json";
			h["Content-Length"] = Buffer.byteLength(p);
		}
		const r = http.request({ host: "127.0.0.1", port, method, path, headers: h }, (x) => {
			const cs = [];
			x.on("data", (c) => cs.push(c));
			x.on("end", () => {
				const text = Buffer.concat(cs).toString("utf8");
				let json;
				try {
					json = JSON.parse(text);
				} catch {
					json = null;
				}
				resolve({ status: x.statusCode, headers: x.headers, text, json });
			});
		});
		r.on("error", reject);
		if (p !== undefined) r.write(p);
		r.end();
	});
}
const api = (m, p, key, body) => raw(BASE_PORT, m, `/x/roam.task/v1${p}`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, body });
const cb = (m, p, body) => raw(CB_PORT, m, p, { body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 20000, interval = 200) {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) return undefined;
		await sleep(interval);
	}
}
async function waitTask(key, id, pred, timeout = 25000) {
	let last;
	return (
		(await waitFor(async () => {
			const r = await api("GET", `/tasks/${id}`, key);
			last = r;
			return pred(r) ? r : undefined;
		}, timeout)) ?? last
	);
}

async function dup() {
	let r = await api("GET", "/tasks?limit=1", "dup-secret-222");
	check("duplicate name: second secret rejected 401", r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", "dup-secret-111");
	check("duplicate name: first secret works", r.status === 200, `${r.status}`);
	await cb("POST", "/_reset", {});
	const c = await api("POST", "/tasks", "dup-secret-111", { prompt: "dup callback [PLAIN]", source: "dupfix-" + Date.now() });
	check("duplicate name: first creates task", c.status === 202, `${c.status} ${c.text.slice(0, 150)}`);
	const done = await waitTask("dup-secret-111", c.json?.id, (x) => x.json?.notify === "sent", 15000);
	check("duplicate name: callback sent", done.json?.notify === "sent", JSON.stringify(done.json).slice(0, 200));
	const events = (await cb("GET", "/_events")).json?.events ?? [];
	const ev = events.find((e) => e.json?.id === c.json?.id);
	check("duplicate name: callback went to first hook", ev?.url === "/hook/first", String(ev?.url));
	if (ev) {
		const sig = "sha256=" + crypto.createHmac("sha256", "dup-secret-111").update(ev.rawBody).digest("hex");
		check("duplicate name: signature uses first secret", ev.headers["x-roam-task-signature"] === sig, "sig mismatch");
	}
}
async function maxactive() {
	const src = "mafix-" + Date.now();
	const ids = [];
	const st = [];
	for (let i = 0; i < 5; i++) {
		const r = await api("POST", "/tasks", "ops-secret-123", { prompt: "ma slow [SLOWLONG]", source: src, requestId: "ma" + i });
		st.push(r.json?.status);
		if (r.json?.id) ids.push(r.json.id);
	}
	check(
		"whitespace MAX_ACTIVE defaults to 4 (4 submitted, 1 queued)",
		JSON.stringify(st) === JSON.stringify(["submitted", "submitted", "submitted", "submitted", "queued"]),
		JSON.stringify(st),
	);
	for (const id of ids) await api("POST", `/tasks/${id}/cancel`, "ops-secret-123");
	await sleep(300);
}
async function badmodel() {
	let r = await api("GET", "/tasks?limit=1", "badm-secret-123");
	check("invalid thinking key skipped 401", r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", "good-secret-123");
	check("valid sibling key works", r.status === 200, `${r.status}`);
	r = await api("POST", "/tasks", "badm-secret-123", { prompt: "x", source: "x" });
	check("invalid thinking key cannot create", r.status === 401, `${r.status}`);
}
async function unchangedRejected(scenario) {
	let r = await api("POST", "/tasks", "single-secret-123", { prompt: "x", source: "x" });
	check(`${scenario}: invalid single config rejected 401`, r.status === 401, `${r.status} ${r.text.slice(0, 120)}`);
	r = await api("GET", "/health");
	check(`${scenario}: health still 200`, r.status === 200, `${r.status}`);
}
async function shortOrWskey(scenario, key) {
	let r = await api("POST", "/tasks", key, { prompt: "x", source: "x" });
	check(`${scenario}: rejected 401`, r.status === 401, `${r.status}`);
	r = await api("GET", "/tasks?limit=1", key);
	check(`${scenario}: authenticated GET rejected 401`, r.status === 401, `${r.status}`);
	r = await api("GET", "/health");
	check(`${scenario}: health still 200`, r.status === 200, `${r.status}`);
}
async function idlefailws() {
	const r = await api("POST", "/tasks", "crm-secret-123", { prompt: "idle ws default fail [FAIL]", source: "idlews-" + Date.now(), requestId: "idlews-" + Date.now() });
	check("idlefail whitespace: task created", r.status === 202, `${r.status} ${r.text.slice(0, 150)}`);
	const t = await waitTask("crm-secret-123", r.json?.id, (x) => ["done", "failed"].includes(x.json?.status), 18000);
	check(
		"idlefail whitespace defaults to 10000ms and fails idle task",
		t?.json?.status === "failed" && String(t?.json?.error).includes("without a final answer"),
		`status=${t?.json?.status} error=${t?.json?.error}`,
	);
}
async function idlefail0() {
	await cb("POST", "/_reset", {});
	const r = await api("POST", "/tasks", "crm-secret-123", { prompt: "idle disabled [FAIL]", source: "idle0-" + Date.now(), requestId: "idle0-" + Date.now() });
	check("idlefail 0: task created", r.status === 202, `${r.status} ${r.text.slice(0, 150)}`);
	const id = r.json?.id;
	await sleep(5000);
	const t = await api("GET", `/tasks/${id}`, "crm-secret-123");
	check("idlefail 0: task not failed while watchdog disabled", ["submitted", "running"].includes(t.json?.status), `${t.json?.status} state=${t.json?.state} error=${t.json?.error}`);
	const c = await api("POST", `/tasks/${id}/cancel`, "crm-secret-123");
	check("idlefail 0: cleanup cancel succeeds", c.status === 200 && c.json?.status === "cancelled", `${c.status} ${c.text.slice(0, 120)}`);
}

const scenario = process.argv[2];
const A = process.env.CONTEXT_WORKSPACE || "";
switch (scenario) {
	case "dup":
		await dup();
		break;
	case "maxactive":
		await maxactive();
		break;
	case "badmodel":
		await badmodel();
		break;
	case "short":
		await shortOrWskey("short", "short");
		break;
	case "wskey":
		await shortOrWskey("wskey", "        ");
		break;
	case "singlebadcb":
	case "singlebadmodel":
		await unchangedRejected(scenario);
		break;
	case "idlefailws":
		await idlefailws();
		break;
	case "idlefail0":
		await idlefail0();
		break;
	default:
		console.error(`unknown scenario ${scenario} ${A}`);
		process.exit(2);
}
console.log(`SUMMARY ${scenario} pass=${pass} fail=${fail}`);
if (fail) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
