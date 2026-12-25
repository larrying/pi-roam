import { readFile } from "node:fs/promises";
import { createHash, scrypt, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { contribute, defineFacet, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { PageHeadScripts, People, type Ctx, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { SignInFlow, SignInProviders } from "@earendil-works/pi-roam/v1/server/sign-in";
import { ownerLoginPlugin } from "./plugin.ts";

const PROVIDER = "owner-password";
const PASSWORD_FILE = join(process.env.PI_DATA_DIR ?? "/data/pi", "owner-login.json");
// Optional plaintext override: simplest for single-owner deployments, but visible via docker inspect/env.
const ENV_PASSWORD = process.env.PI_ROAM_OWNER_PASSWORD || undefined;
const MAX_CLIENTS = 1000;
const WINDOW_MS = 15 * 60_000;
const LOCK_MS = 5 * 60_000;
const MAX_CLIENT_FAILS = 5;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

interface Credential {
	N: number;
	r: number;
	p: number;
	keylen: number;
	salt: Buffer;
	hash: Buffer;
}

interface Attempts {
	fails: number;
	resetAt: number;
	blockedUntil: number;
}

const attempts = new Map<string, Attempts>();

function clientKey(request: HttpRequest): string {
	// Caddy appends the peer address to X-Forwarded-For; use the last hop, not the client-controlled first one.
	const forwarded = request.headers.get("x-forwarded-for");
	const address = forwarded?.split(",").at(-1)?.trim() || request.remoteAddress || "unknown";
	return address.slice(0, 100);
}

function retryAfter(key: string, now: number): number {
	const bucket = attempts.get(key);
	if (!bucket || bucket.resetAt <= now) return 0;
	return bucket.blockedUntil > now ? Math.ceil((bucket.blockedUntil - now) / 1000) : 0;
}

function recordFailure(key: string, now: number): number {
	let bucket = attempts.get(key);
	if (!bucket || bucket.resetAt <= now) {
		if (attempts.size >= MAX_CLIENTS) {
			const oldest = attempts.keys().next().value;
			if (oldest !== undefined) attempts.delete(oldest);
		}
		bucket = { fails: 0, resetAt: now + WINDOW_MS, blockedUntil: 0 };
		attempts.set(key, bucket);
	}
	bucket.fails += 1;
	if (bucket.fails >= MAX_CLIENT_FAILS) bucket.blockedUntil = now + LOCK_MS;
	return retryAfter(key, now);
}

function decodeBuffer(value: unknown): Buffer {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid credential");
	return Buffer.from(value, "base64url");
}

function intInRange(value: unknown, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error("invalid credential");
	}
	return value;
}

async function readCredential(): Promise<Credential | undefined> {
	let text: string;
	try {
		text = await readFile(PASSWORD_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (text.length > 8192) throw new Error("credential file is too large");
	const raw = JSON.parse(text) as Record<string, unknown>;
	if (!raw || typeof raw !== "object" || raw.kdf !== "scrypt") throw new Error("unsupported credential");
	const N = intInRange(raw.N, 16384, 1048576);
	const r = intInRange(raw.r, 1, 16);
	const p = intInRange(raw.p, 1, 4);
	const keylen = intInRange(raw.keylen, 16, 64);
	if ((N & (N - 1)) !== 0 || N * r * 128 > SCRYPT_MAXMEM) throw new Error("invalid scrypt parameters");
	const salt = decodeBuffer(raw.salt);
	const hash = decodeBuffer(raw.hash);
	if (salt.length < 16 || hash.length !== keylen) throw new Error("invalid credential");
	return { N, r, p, keylen, salt, hash };
}

function deriveKey(password: string, cred: Credential): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, cred.salt, cred.keylen, { N: cred.N, r: cred.r, p: cred.p, maxmem: SCRYPT_MAXMEM }, (error, key) => {
			if (error) reject(error);
			else resolve(key);
		});
	});
}

function browserLabel(ua: string | null): string {
	const text = ua ?? "";
	const browser = /Edg\//.test(text) ? "Edge"
		: /Chrome\//.test(text) ? "Chrome"
		: /Firefox\//.test(text) ? "Firefox"
		: /Safari\//.test(text) ? "Safari"
		: "Browser";
	return `Owner password · ${browser}`;
}

function jsonResponse(status: number, value: Record<string, unknown>): HttpResponse {
	return { kind: "json", status, value };
}

const LOGIN_HTML = (nonce: string): string => {
	const storage = JSON.stringify(SIGN_IN_STORAGE).replaceAll("<", "\\u003c");
	return `<!doctype html>
<html lang="zh-CN">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Owner sign in · Pi Roam</title>
	<link rel="stylesheet" href="login.css">
</head>
<body>
	<main>
		<h1>Owner sign in</h1>
		<p>输入此 Pi Roam 实例的 owner 密码以登录当前浏览器。</p>
		<form id="form">
			<label for="password">Owner 密码</label>
			<input id="password" name="password" type="password" autocomplete="current-password" required autofocus minlength="12" maxlength="256">
			<button id="submit" type="submit">登录</button>
		</form>
		<p id="error" class="error" role="alert" hidden></p>
		<p>首次使用或忘记密码时，仍可在服务器终端生成一次性 owner link 登录。</p>
	</main>
	<script nonce="${nonce}">
		(() => {
			const STORAGE = ${storage};
			try {
				if (localStorage.getItem(STORAGE)) {
					location.replace("/");
					return;
				}
			} catch {}
			const form = document.getElementById("form");
			const password = document.getElementById("password");
			const button = document.getElementById("submit");
			const error = document.getElementById("error");
			const show = (text) => { error.textContent = text; error.hidden = !text; };
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				const value = password.value;
				if (!value) return;
				button.disabled = true;
				show("");
				try {
					const response = await fetch(location.pathname, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ password: value })
					});
					const answer = await response.json().catch(() => ({}));
					if (response.ok && typeof answer.token === "string") {
						try {
							localStorage.setItem(STORAGE, answer.token);
						} catch {
							show("浏览器禁止本地存储，无法登录。");
							return;
						}
						location.replace(typeof answer.open === "string" ? answer.open : "/");
						return;
					}
					if (answer.error === "rate-limited") {
						const seconds = typeof answer.retryAfter === "number" ? answer.retryAfter : 300;
						show("尝试次数过多，请 " + Math.max(1, Math.ceil(seconds / 60)) + " 分钟后再试。");
					} else if (answer.error === "unconfigured") {
						show("服务器尚未设置 owner 密码，请先在服务器终端设置密码或使用 owner link 登录。");
					} else if (answer.error === "unavailable") {
						show("服务暂时不可用，请稍后重试。");
					} else if (answer.error === "bad-request") {
						show("请求无效，请刷新页面重试。");
					} else {
						show("密码不正确。");
					}
				} catch {
					show("无法连接服务器，请检查网络后重试。");
				} finally {
					button.disabled = false;
					password.value = "";
					password.focus();
				}
			});
		})();
	</script>
</body>
</html>`;
};

const LOGIN_CSS = `:root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #f6f6f4; color: #1e1e1c; }
main { width: min(100% - 32px, 360px); }
h1 { font-size: 1.35rem; margin: 0 0 12px; }
p { margin: 0 0 12px; color: #5b5b57; font-size: 0.92rem; line-height: 1.5; }
label { display: block; margin-bottom: 2px; font-size: 0.9rem; }
form { display: flex; flex-direction: column; gap: 10px; }
input, button { min-height: 42px; padding: 0 12px; font: inherit; border-radius: 6px; }
input { width: 100%; border: 1px solid #b9b8b2; background: #fff; color: inherit; }
button { border: 0; background: #1e1e1c; color: #fff; cursor: pointer; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.error { color: #a1261b; font-weight: 600; }
[hidden] { display: none !important; }
@media (prefers-color-scheme: dark) {
	body { background: #161615; color: #f2f1ed; }
	p { color: #b6b5ae; }
	input { background: #222220; border-color: #55544f; }
	button { background: #f2f1ed; color: #161615; }
	.error { color: #ff9a8b; }
}`;
const LOGIN_CSS_BUFFER = Buffer.from(LOGIN_CSS);

const PAGE_HEADERS: Readonly<Record<string, string>> = { "Cache-Control": "no-store" };

// Signed out, the base page would otherwise sit on the generic "Signed out" notice. Send it to the password page
// instead; the base runs `signedOut` head scripts only when no sign-in token is stored.
const SIGNED_OUT_REDIRECT_SCRIPT = `(() => {
	if (location.pathname === "/login" || location.pathname.startsWith("/_pi-roam/")) return;
	location.replace("/login");
})();`;

export default defineFacet((host) => {
	contribute(host, ownerLoginPlugin.id("provider"), (self) => {
		self.contribute(PageHeadScripts, { source: SIGNED_OUT_REDIRECT_SCRIPT, when: "signedOut" });
		self.contribute(SignInProviders, {
			name: PROVIDER,
			title: ownerLoginPlugin.messages({
				en: { title: "Owner password" },
				zh: { title: "Owner 密码" },
			}).message("title"),
			routes: {
				"GET /": (request) => ({
					kind: "html",
					body: LOGIN_HTML(request.nonce),
					headers: PAGE_HEADERS,
				}),
				"GET /login.css": () => ({
					kind: "bytes",
					mime: "text/css; charset=utf-8",
					size: LOGIN_CSS_BUFFER.length,
					inline: true,
					read: async (offset, length) => LOGIN_CSS_BUFFER.subarray(offset, offset + length),
					headers: { "Cache-Control": "public, max-age=86400" },
				}),
				"POST /": async (request, ctx: Ctx) => {
					const now = Date.now();
					const key = clientKey(request);
					const wait = retryAfter(key, now);
					if (wait > 0) return jsonResponse(429, { error: "rate-limited", retryAfter: wait });

					let body: unknown;
					try {
						body = await request.json();
					} catch {
						return jsonResponse(400, { error: "bad-request" });
					}
					const password = (body as { password?: unknown } | null)?.password;
					if (typeof password !== "string" || password.length === 0 || password.length > 256) {
						return jsonResponse(400, { error: "bad-request" });
					}

					let valid = false;
					if (ENV_PASSWORD !== undefined) {
						if (ENV_PASSWORD.length < 12 || ENV_PASSWORD.length > 256) {
							console.error("owner.login: PI_ROAM_OWNER_PASSWORD must be 12..256 characters");
							return jsonResponse(503, { error: "unavailable" });
						}
						const expected = createHash("sha256").update(ENV_PASSWORD, "utf8").digest();
						const actual = createHash("sha256").update(password, "utf8").digest();
						valid = timingSafeEqual(actual, expected);
					} else {
						let cred: Credential | undefined;
						try {
							cred = await readCredential();
						} catch (error) {
							console.error("owner.login: cannot read credential file:", error instanceof Error ? error.message : error);
							return jsonResponse(503, { error: "unavailable" });
						}
						if (!cred) return jsonResponse(503, { error: "unconfigured" });

						try {
							const actual = await deriveKey(password, cred);
							valid = actual.length === cred.hash.length && timingSafeEqual(actual, cred.hash);
						} catch (error) {
							console.error("owner.login: password verification failed:", error instanceof Error ? error.message : error);
							return jsonResponse(503, { error: "unavailable" });
						}
					}
					if (!valid) {
						const retry = recordFailure(key, now);
						console.warn(`owner.login: refused password from ${key}`);
						return retry > 0
							? jsonResponse(429, { error: "rate-limited", retryAfter: retry })
							: jsonResponse(403, { error: "bad-password" });
					}

					attempts.delete(key);
					const people = await ctx.get(People, {});
					const owner = await people.owner({}, ctx);
					const flow = await ctx.get(SignInFlow, {});
					await flow.identify({ provider: PROVIDER, subject: owner.person, person: owner.person }, ctx);
					const outcome = await flow.complete({
						provider: PROVIDER,
						subject: owner.person,
						name: owner.name,
						makes: "none",
						label: browserLabel(request.headers.get("user-agent")),
						kind: "browser",
					}, ctx);
					if (outcome.kind !== "signed-in") return jsonResponse(403, { error: "not-allowed" });
					return {
						kind: "json",
						headers: PAGE_HEADERS,
						value: { token: outcome.issued.token, open: "/" },
					};
				},
			},
		});
	});
});
