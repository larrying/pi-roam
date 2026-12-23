// Persistence / restart test: starts a slow task plus a queued task, restarts the Pi container with the same data
// volume, then verifies rows/idempotency/queued dispatch/audit/callback survive. Uses `docker restart $PI_CONTAINER`.
import { execFileSync } from "node:child_process";
import http from "node:http";

const PORT = Number(process.env.BASE_PORT ?? 18799);
const CB_PORT = Number(process.env.CB_PORT ?? 19090);
const CONTAINER = process.env.PI_CONTAINER || "pi-review";
const KEY = process.env.KEY_CRM || "crm-secret-123";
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
		if (port === PORT) h.Host = "tasks.internal";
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
const api = (m, p, key, body) => raw(PORT, m, `/x/roam.task/v1${p}`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, body });
const cb = (m, p, body) => raw(CB_PORT, m, p, { body });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 30000, interval = 250) {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) return undefined;
		await sleep(interval);
	}
}

await cb("POST", "/_reset", {});
const run = Date.now();
const src = "persistq-" + run;
const ridA = "pa-" + run;
const ridB = "pb-" + run;
const a = await api("POST", "/tasks", KEY, { prompt: "persist slow [SLOWLONG]", source: src, requestId: ridA });
const b = await api("POST", "/tasks", KEY, { prompt: "persist queued [PLAIN]", source: src, requestId: ridB });
check("persist: A submitted", a.status === 202 && a.json?.status === "submitted", `${a.status}/${a.json?.status}`);
check("persist: B queued", b.status === 202 && b.json?.status === "queued", `${b.status}/${b.json?.status}`);
const idA = a.json?.id;
const idB = b.json?.id;
console.log(`restarting container ${CONTAINER}...`);
execFileSync("docker", ["restart", CONTAINER], { stdio: "ignore" });
for (let i = 0; i < 80; i++) {
	try {
		const h = await api("GET", "/health");
		if (h.status === 200) break;
	} catch {
		// Expected while the container restarts (connection reset/refused).
	}
	await sleep(250);
}
const a2 = await api("GET", `/tasks/${idA}`, KEY);
check("persist: A row survives restart", a2.status === 200 && a2.json?.id === idA, `${a2.status}`);
const dup = await api("POST", "/tasks", KEY, { prompt: "different", source: src, requestId: ridA });
check("persist: idempotency survives restart", dup.status === 200 && dup.json?.duplicate === true && dup.json?.id === idA, `${dup.status} dup=${dup.json?.duplicate} id=${dup.json?.id}`);
const doneA = await waitFor(async () => {
	const t = await api("GET", `/tasks/${idA}`, KEY);
	return ["done", "failed", "cancelled"].includes(t.json?.status) ? t : undefined;
}, 35000);
check("persist: A terminal after restart", ["done", "failed"].includes(doneA?.json?.status), `${doneA?.json?.status} ${doneA?.json?.error}`);
const doneB = await waitFor(async () => {
	const t = await api("GET", `/tasks/${idB}`, KEY);
	return ["done", "failed"].includes(t.json?.status) ? t : undefined;
}, 35000);
check("persist: queued B dispatched and done after restart", doneB?.json?.status === "done", `${doneB?.json?.status} ${doneB?.json?.error}`);
const evB = await api("GET", `/tasks/${idB}/events`, KEY);
const evNames = (evB.json?.events ?? []).map((e) => e.event);
check(
	"persist: B audit persists (created/dispatched/done)",
	evNames.includes("task.created") && evNames.includes("task.dispatched") && evNames.includes("task.done"),
	evNames.join(","),
);
await sleep(600);
const ev = await cb("GET", "/_events");
const forB = (ev.json?.events ?? []).filter((e) => e.json?.id === idB);
check("persist: B callback delivered once", forB.length === 1, `callbacks=${forB.length}`);

console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
