import { randomBytes, scryptSync } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const OUT = join(process.env.PI_DATA_DIR ?? "/data/pi", "owner-login.json");
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32 };

function promptHidden(label) {
	return new Promise((resolve, reject) => {
		const input = process.stdin;
		input.setRawMode(true);
		input.resume();
		input.setEncoding("utf8");
		process.stdout.write(label);
		let value = "";
		const finish = (callback) => {
			input.setRawMode(false);
			input.pause();
			input.off("data", onData);
			process.stdout.write("\n");
			callback();
		};
		const onData = (chunk) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") return finish(() => resolve(value));
				if (ch === "\u0003") return finish(() => reject(new Error("Cancelled")));
				if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
				else if (ch >= " ") value += ch;
			}
		};
		input.on("data", onData);
	});
}

async function readPassword() {
	if (process.stdin.isTTY) return await promptHidden("Owner password: ");
	let text = "";
	for await (const chunk of process.stdin) text += chunk;
	return text.replace(/\r?\n$/, "");
}

try {
	const password = await readPassword();
	if (password.length < 12) throw new Error("Password must be at least 12 characters");
	if (password.length > 256) throw new Error("Password must be at most 256 characters");
	const salt = randomBytes(16);
	const hash = scryptSync(password, salt, SCRYPT.keylen, {
		N: SCRYPT.N,
		r: SCRYPT.r,
		p: SCRYPT.p,
		maxmem: 128 * 1024 * 1024,
	});
	const record = {
		kdf: "scrypt",
		N: SCRYPT.N,
		r: SCRYPT.r,
		p: SCRYPT.p,
		keylen: SCRYPT.keylen,
		salt: salt.toString("base64url"),
		hash: hash.toString("base64url"),
	};
	const temp = `${OUT}.tmp-${process.pid}`;
	mkdirSync(dirname(OUT), { recursive: true });
	writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, OUT);
	console.log(`Owner password updated: ${OUT}`);
} catch (error) {
	console.error(`set-owner-password: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
