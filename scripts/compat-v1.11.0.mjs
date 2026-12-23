// Pi Roam v1.11.0 compatibility: its server hardcodes listening on 127.0.0.1 and its command line has no
// --host / --public-host flags. Newer checkouts (main) support both, so this script leaves them untouched.
//
// For v1.11.0, make the listen address follow PI_HOST (set by the entrypoint from the container's HOST) so the
// server can listen on 0.0.0.0. Public host admission (PI_PUBLIC_HOST) is contributed by the roam.task plugin's
// Http hosts contribution instead.
//
// Usage: node scripts/compat-v1.11.0.mjs [source-root]  (default /opt/pi)

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? "/opt/pi";
const binPath = join(root, "apps/roam/src/bin.ts");
const serverPath = join(root, "apps/roam/src/server.ts");

const bin = readFileSync(binPath, "utf8");
if (bin.includes('"public-host"')) {
	console.log("pi-roam compat: this checkout supports --host/--public-host; nothing to patch");
	process.exit(0);
}

const server = readFileSync(serverPath, "utf8");
const from = 'const listen = { host: "127.0.0.1", port: options.port };';
const to = 'const listen = { host: (process.env.PI_HOST ?? "").trim() || "127.0.0.1", port: options.port };';
if (!server.includes(from)) {
	console.error(`pi-roam compat: expected listen line not found in ${serverPath}`);
	process.exit(1);
}
writeFileSync(serverPath, server.replace(from, to));
console.log("pi-roam compat: patched v1.11.0 listen host to read PI_HOST");
