// Race / error-recovery tests against a running pi-review container.
// Requires the container to be reachable on port 18799 with the standard review keys and volume/plugin mounts.
import { execFileSync } from "node:child_process";
import http from "node:http";

const PORT = Number(process.env.BASE_PORT ?? 18799);
const KEYS = { crm: "crm-secret-123", ops: "ops-secret-123" };
const CONTAINER = process.env.PI_CONTAINER || "pi-review";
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(method, path, key, body) {
	return new Promise((resolve, reject) => {
		const h = { Host: "tasks.internal" };
		if (key) h.Authorization = `Bearer ${key}`;
		let p;
		if (body !== undefined) {
			p = JSON.stringify(body);
			h["Content-Type"] = "application/json";
			h["Content-Length"] = Buffer.byteLength(p);
		}
		const r = http.request({ host: "127.0.0.1", port: PORT, method, path: `/x/roam.task/v1${path}`, headers: h }, (x) => {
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
				resolve({ status: x.statusCode, text, json });
			});
		});
		r.on("error", reject);
		if (p !== undefined) r.write(p);
		r.end();
	});
}
async function waitFor(fn, timeout = 20000, interval = 200) {
	const start = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - start > timeout) return undefined;
		await sleep(interval);
	}
}
async function waitTask(key, id, pred, timeout = 30000) {
	let last;
	return (
		(await waitFor(async () => {
			const r = await req("GET", `/tasks/${id}`, key);
			last = r;
			return pred(r) ? r : undefined;
		}, timeout)) ?? last
	);
}
const unique = (s) => `${s}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function concurrentGetAndCancel() {
	let bad = 0;
	for (let trial = 0; trial < 6; trial++) {
		const src = unique("getcancel");
		const created = await req("POST", "/tasks", KEYS.ops, { prompt: "race slow [SLOW]", source: src, requestId: unique("id") });
		const id = created.json?.id;
		if (!id) {
			bad++;
			console.log("trial", trial, "create failed", created.text.slice(0, 150));
			continue;
		}
		// wait until submitted/running
		await waitFor(async () => {
			const t = await req("GET", `/tasks/${id}`, KEYS.ops);
			return ["submitted", "running"].includes(t.json?.status);
		}, 8000, 50);
		const gets = Array.from({ length: 12 }, () => req("GET", `/tasks/${id}`, KEYS.ops));
		const cancels = [req("POST", `/tasks/${id}/cancel`, KEYS.ops), req("POST", `/tasks/${id}/cancel`, KEYS.ops)];
		const [getRes, cancelRes] = await Promise.all([Promise.all(gets), Promise.all(cancels)]);
		const failedGet = getRes.filter((r) => r.status !== 200);
		const failedCancel = cancelRes.filter((r) => r.status !== 200);
		await sleep(800);
		const final = await req("GET", `/tasks/${id}`, KEYS.ops);
		const events = (await req("GET", `/tasks/${id}/events`, KEYS.ops)).json?.events ?? [];
		const names = events.map((e) => e.event);
		const cancelledAudit = names.filter((n) => n === "task.cancelled").length;
		const ok =
			failedGet.length === 0 &&
			failedCancel.length === 0 &&
			final.json?.status === "cancelled" &&
			!names.includes("task.done") &&
			cancelledAudit <= 1;
		if (!ok) {
			bad++;
			console.log(
				`trial ${trial} bad: getFail=${failedGet.length} cancelFail=${failedCancel.length} final=${final.json?.status} events=${names.join(",")}`,
			);
		}
	}
	check("concurrent GET + cancel keeps cancelled state and single audit", bad === 0, `${bad}/6 trials bad`);
}

async function workerKillRecovery() {
	// Start a slow task, kill its session worker once, then verify the server stays healthy and the task becomes
	// terminal (done via worker respawn, or failed via the worker-unavailable timeout) and frees the slot.
	const created = await req("POST", "/tasks", KEYS.crm, { prompt: "worker kill recovery [SLOW]", source: unique("wkill") });
	const id = created.json?.id;
	check("worker kill: task created", created.status === 202 && !!id, `${created.status} ${created.text.slice(0, 150)}`);
	if (!id) return;
	await waitFor(async () => {
		const t = await req("GET", `/tasks/${id}`, KEYS.crm);
		return t.json?.session !== null;
	}, 8000, 100);
	// Find a worker process (worker.ts) in the container and SIGKILL it.
	let killed = false;
	try {
		const out = execFileSync(
			"docker",
			[
				"exec",
				CONTAINER,
				"sh",
				"-c",
				'for d in /proc/[0-9]*; do c=$(tr "\\0" " " < $d/cmdline 2>/dev/null); case "$c" in "/usr/local/bin/node "*worker.ts*) echo "${d#/proc/}"; kill -9 "${d#/proc/}" 2>/dev/null && echo killed;; esac; done',
			],
			{ encoding: "utf8" },
		);
		killed = out.includes("killed");
	} catch {}
	check("worker kill: worker process killed", killed, "no worker pid found");
	if (!killed) return;
	const health = await req("GET", "/health");
	check("worker kill: health still 200", health.status === 200, `${health.status}`);
	const terminal = await waitTask(KEYS.crm, id, (x) => ["done", "failed", "cancelled"].includes(x.json?.status), 40000);
	check(
		"worker kill: task terminal after recovery",
		["done", "failed"].includes(terminal.json?.status),
		`status=${terminal.json?.status} state=${terminal.json?.state} error=${terminal.json?.error}`,
	);
	// New task still runs (slot released / server functional)
	const next = await req("POST", "/tasks", KEYS.crm, { prompt: "after worker kill [PLAIN]", source: unique("afterwkill") });
	const nextDone = next.json?.id
		? await waitTask(KEYS.crm, next.json.id, (x) => ["done", "failed"].includes(x.json?.status), 25000)
		: undefined;
	check("worker kill: subsequent task completes", nextDone?.json?.status === "done", JSON.stringify(nextDone?.json).slice(0, 200));
}

async function hostAdmission() {
	const hostStatus = (host) =>
		new Promise((resolve, reject) => {
			const r = http.request(
				{ host: "127.0.0.1", port: PORT, method: "GET", path: "/x/roam.task/v1/health", headers: { Host: host } },
				(x) => {
					x.resume();
					x.on("end", () => resolve(x.statusCode));
				},
			);
			r.on("error", reject);
			r.end();
		});
	const allowed = await hostStatus("tasks.internal");
	const loopback = await hostStatus(`127.0.0.1:${PORT}`);
	const evil = await hostStatus("evil.example");
	check("Host admission: allowed host 200", allowed === 200, String(allowed));
	check("Host admission: loopback Host from bridge refused 403", loopback === 403, String(loopback));
	check("Host admission: unknown Host refused 403", evil === 403, String(evil));
}

await hostAdmission();
await concurrentGetAndCancel();
await workerKillRecovery();
console.log(`SUMMARY pass=${pass} fail=${fail}`);
if (fail) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
