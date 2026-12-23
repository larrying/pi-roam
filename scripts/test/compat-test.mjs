// v1.11.0 compatibility checks:
//  - local fixture: main-like bin.ts => compat script no-op; v1.11.0-like source => listen patch applied
//  - optional live container (`PI_CONTAINER`): patched source present, bin lacks --public-host, owner link is logged
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts/compat-v1.11.0.mjs");
const container = process.env.PI_CONTAINER || "";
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
const listenLine = 'const listen = { host: "127.0.0.1", port: options.port };';
const patchedLine = 'const listen = { host: (process.env.PI_HOST ?? "").trim() || "127.0.0.1", port: options.port };';

function fixture(binText, serverText) {
	const dir = mkdtempSync(join(tmpdir(), "pi-compat-"));
	mkdirSync(join(dir, "apps/roam/src"), { recursive: true });
	writeFileSync(join(dir, "apps/roam/src/bin.ts"), binText);
	writeFileSync(join(dir, "apps/roam/src/server.ts"), serverText);
	return dir;
}

// main-like checkout: compat script must no-op
let dir = fixture('options: { "public-host": { type: "string" } }', `x\n${listenLine}\ny\n`);
let r = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
check("compat: main checkout exits 0", r.status === 0, r.stderr);
check("compat: main checkout reports no-op", r.stdout.includes("nothing to patch"), r.stdout);
check(
	"compat: main checkout left unchanged",
	readFileSync(join(dir, "apps/roam/src/server.ts"), "utf8") === `x\n${listenLine}\ny\n`,
	"server.ts changed",
);
rmSync(dir, { recursive: true, force: true });

// v1.11.0 checkout: listen host patch applied
dir = fixture("// v1.11.0 bin without public-host option", `x\n${listenLine}\ny\n`);
r = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
check("compat: v1.11.0 exits 0", r.status === 0, r.stderr);
check("compat: v1.11.0 reports patched", r.stdout.includes("patched v1.11.0"), r.stdout);
const serverAfter = readFileSync(join(dir, "apps/roam/src/server.ts"), "utf8");
check("compat: v1.11.0 listen host reads PI_HOST", serverAfter.includes(patchedLine), serverAfter.slice(0, 200));
rmSync(dir, { recursive: true, force: true });

// missing expected line must fail loudly
dir = fixture("// v1.11.0 bin without public-host option", "unexpected server content\n");
r = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
check("compat: unknown source fails loudly", r.status !== 0 && String(r.stderr).includes("expected listen line not found"), `status=${r.status}`);
rmSync(dir, { recursive: true, force: true });

if (container) {
	const liveBin = execFileSync("docker", ["exec", container, "cat", "/opt/pi/apps/roam/src/bin.ts"], { encoding: "utf8", maxBuffer: 4_000_000 });
	const liveServer = execFileSync("docker", ["exec", container, "cat", "/opt/pi/apps/roam/src/server.ts"], { encoding: "utf8", maxBuffer: 4_000_000 });
	check("live: v1.11.0 bin has no public-host option", !liveBin.includes('"public-host"'), "bin.ts unexpectedly has --public-host");
	check("live: v1.11.0 server has PI_HOST patch", liveServer.includes('(process.env.PI_HOST ?? "").trim() || "127.0.0.1"'), "server.ts not patched");
	const logs = execFileSync("docker", ["logs", container], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) + "";
	check("live: v1.11.0 owner link printed in logs", logs.includes("_pi-roam/sign-in/owner/"), "owner link not found in logs");
}

console.log(`SUMMARY compat pass=${pass} fail=${fail}`);
if (fail) {
	console.log("FAILURES:");
	for (const f of failures) console.log("- " + f);
	process.exitCode = 1;
}
