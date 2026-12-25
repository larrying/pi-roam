// Container checks: named-volume ownership/writability for /home/pi/.config/pi, plugin overwrite on restart,
// and live v1.11.0 startup checks (used by run-review.sh).
import { execFileSync } from "node:child_process";
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const IMAGE = process.env.IMAGE || "pi-roam-review:latest";
const CONTAINER = process.env.PI_CONTAINER || "pi-review";
const PORT = Number(process.env.BASE_PORT ?? 18799);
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
function sh(cmd, args, opts = {}) {
	return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}
function health() {
	return new Promise((resolve) => {
		const r = http.request(
			{ host: "127.0.0.1", port: PORT, method: "GET", path: "/x/roam.task/v1/health", headers: { Host: "tasks.internal" } },
			(x) => {
				x.resume();
				x.on("end", () => resolve(x.statusCode === 200));
			},
		);
		r.on("error", () => resolve(false));
		r.end();
	});
}

// 1. `/home/pi/.config/pi` exists in the image owned by pi and is writable as user pi.
{
	const owner = sh("docker", ["run", "--rm", "--network", "none", "--entrypoint", "stat", IMAGE, "-c", "%u:%g %a", "/home/pi/.config/pi"]).trim();
	check("image /home/pi/.config/pi owned by pi (10001:10001)", owner.startsWith("10001:10001 "), owner);
	const vol = "pi-review-home-check";
	try {
		execFileSync("docker", ["volume", "rm", vol], { stdio: "ignore" });
	} catch {}
	sh("docker", ["volume", "create", vol]);
	let out = "";
	let ok = false;
	try {
		out = sh("docker", [
			"run", "--rm", "--network", "none", "--entrypoint", "sh",
			"-v", `${vol}:/home/pi/.config/pi`, IMAGE,
			"-c", 'stat -c "%u:%g %a" /home/pi/.config/pi; touch /home/pi/.config/pi/write-test && stat -c "%u:%g" /home/pi/.config/pi/write-test && echo VOLUME_WRITABLE',
		]);
		ok = out.includes("VOLUME_WRITABLE") && out.includes("10001:10001");
	} catch (e) {
		out = `${e.status} ${e.stderr?.toString()} ${e.stdout?.toString()}`;
	}
	check("named volume /home/pi/.config/pi is writable by user pi", ok && out.includes("10001:10001"), out.slice(0, 300));
	try {
		execFileSync("docker", ["volume", "rm", "-f", vol], { stdio: "ignore" });
	} catch {}
}

// 2. Plugin overwrite on restart: stale marker is removed and server.ts is replaced by the mounted plugin source.
{
	const marker = "/data/pi/plugins/roam-task/STALE_MARKER";
	sh("docker", ["exec", CONTAINER, "sh", "-c", `echo stale > ${marker}`]);
	// ensure marker exists
	const markerBefore = sh("docker", ["exec", CONTAINER, "sh", "-c", `test -e ${marker} && echo yes`]).trim();
	check("plugin overwrite: stale marker placed", markerBefore === "yes", markerBefore);
	sh("docker", ["restart", CONTAINER]);
	let ready = false;
	for (let i = 0; i < 80; i++) {
		if (await health()) {
			ready = true;
			break;
		}
		await sleep(250);
	}
	check("plugin overwrite: container ready after restart", ready, "health not 200");
	const markerAfter = sh("docker", ["exec", CONTAINER, "sh", "-c", `test -e ${marker} && echo yes || echo no`]).trim();
	check("plugin overwrite: stale marker removed", markerAfter === "no", markerAfter);
	const installed = sh("docker", ["exec", CONTAINER, "cat", "/data/pi/plugins/roam-task/server.ts"], { maxBuffer: 4_000_000 });
	const host = readFileSync(join(ROOT, "plugins/roam-task/server.ts"), "utf8");
	const hash = (s) => createHash("sha256").update(s).digest("hex");
	check("plugin overwrite: installed server.ts matches mounted source", hash(installed) === hash(host), `${hash(installed)} vs ${hash(host)}`);
	let logs = "";
	try {
		logs = execFileSync("docker", ["logs", CONTAINER], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4_000_000 });
	} catch (e) {
		logs = `${e.stdout ?? ""}${e.stderr ?? ""}`;
	}
	// `docker logs` writes the container's stderr to our stderr; capture stdout+stderr explicitly.
	try {
		const out = execFileSync("sh", ["-c", `docker logs ${CONTAINER} 2>&1`], { encoding: "utf8", maxBuffer: 4_000_000 });
		logs += out;
	} catch {}
	check("plugin overwrite: entrypoint logged install", logs.includes("installed plugin into /data/pi/plugins/roam-task"), "missing log");
}

console.log(`SUMMARY container-checks pass=${pass} fail=${fail}`);
if (fail) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
