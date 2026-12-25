// The task plugin on the server: public HTTP routes (`/x/roam.task/v1/...`) that accept tasks from other
// systems, queue them under a concurrency limit, make a Pi Roam session in the caller's target workspace, and hand
// the task to the session's agent through the sessions plugin's `SessionControl` (the server's own admitted path).
// Tasks and their audit events live in the plugin's own tables. A background loop refreshes active tasks, delivers
// signed webhooks (with backoff and a dead-letter state) and dispatches queued tasks; owners also get a board
// (`TaskBoard`) behind the Tasks app.

import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	and,
	arr,
	bool,
	type Ctx,
	contribute,
	defineFacet,
	EpochMs,
	epochNow,
	eq,
	type FacetHost,
	int,
	type JsonValue,
	method,
	NO_TIME,
	nul,
	obj,
	type PiRoamPrincipal,
	query,
	type Reference,
	type SessionId,
	sessionOf,
	str,
	union,
	uuidv7,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import {
	admitOwner,
	Http,
	type HttpRequest,
	type HttpResponse,
	makeWorkspace,
	ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { listOffers } from "@earendil-works/pi-roam/v1/server/providers";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { TaskBoard, type TaskResult, type TaskView } from "./contract.ts";
import { taskPlugin } from "./plugin.ts";

/** The plugin's version, as `/v1/health` reports it. */
const PLUGIN_VERSION = "0.4.0";

/** The API-key workspace value that lazily creates and uses a default Project. */
const AUTO_WORKSPACE = "auto";
const KEY_PLACEHOLDER = "REPLACE_WITH_RANDOM_API_KEY";
const WORKSPACE_PLACEHOLDER = "REPLACE_WITH_PROJECT_WORKSPACE_ID";
/** Where the auto-created workspace id is persisted in the Pi data directory. */
const AUTO_WORKSPACE_FILE = "roam-task-workspace";

/** How long a task title may be (a workspace's name). */
const TITLE_MAX = 120;

/** How long a task's prompt may be. */
const PROMPT_MAX = 20_000;

/** How many newest entries `SessionControl.answer` reads to find the task's answer. */
const ANSWER_ENTRIES = 10;

/** How long a callback URL may be. */
const CALLBACK_URL_MAX = 2000;

/** How many callback deliveries are tried before a delivery is marked failed (dead letter). */
const CALLBACK_MAX_ATTEMPTS = 5;

/** The first wait after a failed callback delivery; doubled per attempt, at most `CALLBACK_BACKOFF_MAX_MS`. */
const CALLBACK_BACKOFF_BASE_MS = 5000;

/** The longest wait between two callback attempts. */
const CALLBACK_BACKOFF_MAX_MS = 300_000;

/** How long one callback POST may take. */
const CALLBACK_TIMEOUT_MS = 5000;

/** How many pending callbacks one pass reads. */
const PENDING_CALLBACK_LIMIT = 50;

/** How many active tasks one pass refreshes and counts against the concurrency limit. */
const ACTIVE_LIMIT = 100;

/** Default concurrency limit (env `PI_ROAM_TASK_MAX_ACTIVE`; 0 = unlimited). */
const DEFAULT_MAX_ACTIVE = 4;

/** Default background loop period in milliseconds (env `PI_ROAM_TASK_POLL_MS`). */
const DEFAULT_POLL_MS = 2000;

/** How long a task may sit in `submitted`/`running` with an idle session and no answer before it is failed. */
const DEFAULT_IDLE_FAIL_MS = 10_000;

/** Thinking levels accepted in a configured model choice (matches harness `ModelChoice`). */
const MODEL_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** How much of an answer's parsed structured result is stored (JSON text). */
const RESULT_MAX = 50_000;

/** How long an audit event's detail may be. */
const AUDIT_DETAIL_MAX = 1000;

/** A task's row, as the table stores it. `session` is empty until its session is made. */
type TaskRow = {
	readonly id: string;
	readonly source: string;
	readonly keyName: string;
	readonly title: string;
	readonly prompt: string;
	readonly requestId: string;
	readonly workspace: string;
	readonly session: string;
	readonly status: string;
	readonly answer: string;
	readonly error: string;
	readonly result: string;
	readonly callbackUrl: string;
	readonly notify: string;
	readonly notifyAttempts: number;
	readonly notifyError: string;
	readonly nextNotifyAt: EpochMs;
	readonly createdAt: EpochMs;
	readonly updatedAt: EpochMs;
};

const TaskRowSchema = obj({
	id: str({ min: 1, max: 100 }),
	source: str({ max: 200 }),
	keyName: str({ max: 200 }),
	title: str({ max: 300 }),
	prompt: str({ max: PROMPT_MAX }),
	requestId: str({ max: 200 }),
	workspace: str({ max: 200 }),
	session: str({ max: 200 }),
	status: str({ max: 40 }),
	answer: str({ max: 100_000 }),
	error: str({ max: 1000 }),
	result: str({ max: RESULT_MAX }),
	callbackUrl: str({ max: CALLBACK_URL_MAX }),
	notify: str({ max: 20 }),
	notifyAttempts: int({ min: 0, max: 100 }),
	notifyError: str({ max: 1000 }),
	nextNotifyAt: EpochMs,
	createdAt: EpochMs,
	updatedAt: EpochMs,
});

const AuditRowSchema = obj({
	id: str({ min: 1, max: 100 }),
	at: EpochMs,
	taskId: str({ min: 1, max: 100 }),
	workspace: str({ max: 200 }),
	keyName: str({ max: 200 }),
	source: str({ max: 200 }),
	event: str({ max: 100 }),
	detail: str({ max: AUDIT_DETAIL_MAX }),
});

// Table columns take scalar schemas only (`str()`, `int()`, ...: no bounds in columns; the method schemas check the
// wire values).
const TASK_COLUMNS = {
	id: str(),
	source: str(),
	keyName: str(),
	title: str(),
	prompt: str(),
	requestId: str(),
	workspace: str(),
	session: str(),
	status: str(),
	answer: str(),
	error: str(),
	result: str(),
	callbackUrl: str(),
	notify: str(),
	notifyAttempts: int(),
	notifyError: str(),
	nextNotifyAt: EpochMs,
	createdAt: EpochMs,
	updatedAt: EpochMs,
};

const AUDIT_COLUMNS = {
	id: str(),
	at: EpochMs,
	taskId: str(),
	workspace: str(),
	keyName: str(),
	source: str(),
	event: str(),
	detail: str(),
};

/** One task per row, keyed by its id; the indexes serve idempotency, lists, active/queued scans and callbacks. */
const Tasks = taskPlugin.table("tasks", {
	version: 1,
	columns: TASK_COLUMNS,
	key: ["id"],
	indexes: {
		by_request: ["source", "requestId"],
		by_workspace_created: ["workspace", "createdAt"],
		by_status_created: ["status", "createdAt"],
		by_notify_next: ["notify", "nextNotifyAt"],
		by_created: ["createdAt"],
	},
});

/** Audit events, one row each, keyed by event id: appended as tasks move through their states. */
const Audits = taskPlugin.table("audits", {
	version: 1,
	columns: AUDIT_COLUMNS,
	key: ["id"],
	indexes: { by_task: ["taskId", "at"], by_at: ["at"] },
});

/** The plugin's own store of tasks and audit events: the server's methods only. */
const TaskStore = taskPlugin.local("task-store", {
	version: 1,
	params: {},
	members: {
		/** Stores a new task row. */
		create: method(obj({ row: TaskRowSchema })),
		/** Task `id`, or `null`. */
		get: method(obj({ id: str({ min: 1, max: 100 }) }), union([TaskRowSchema, nul()])),
		/** The task in `workspace` that `source` already sent with `requestId`, or `null` (idempotency). */
		find: method(
			obj({ workspace: str({ max: 200 }), source: str({ max: 200 }), requestId: str({ max: 200 }) }),
			union([TaskRowSchema, nul()]),
		),
		/** Workspace `workspace`'s tasks, newest first, at most `limit`. */
		list: method(obj({ workspace: str({ max: 200 }), limit: int({ min: 1, max: 100 }) }), arr(TaskRowSchema)),
		/** Every workspace's latest tasks (newest first), optionally of one `status` (`""`: any). */
		listAll: method(obj({ limit: int({ min: 1, max: 200 }), status: str({ max: 40 }) }), arr(TaskRowSchema)),
		/** Tasks being worked (`submitted` or `running`), oldest first, at most `limit`. */
		active: method(obj({ limit: int({ min: 1, max: 100 }) }), arr(TaskRowSchema)),
		/** Tasks waiting for a concurrency slot (`queued`), oldest first, at most `limit`. */
		queued: method(obj({ limit: int({ min: 1, max: 100 }) }), arr(TaskRowSchema)),
		/** Tasks in flight (`queued`, `submitted` or `running`), at most `limit` (a cap check). */
		inFlight: method(obj({ limit: int({ min: 1, max: 500 }) }), arr(TaskRowSchema)),
		/** Tasks whose webhook is pending, earliest due first, at most `limit`. */
		pendingCallbacks: method(obj({ limit: int({ min: 1, max: 100 }) }), arr(TaskRowSchema)),
		/** Atomically marks a queued task submitted with its session; false when it is no longer queued. */
		markSubmitted: method(
			obj({ id: str({ min: 1, max: 100 }), session: str({ max: 200 }), updatedAt: EpochMs }),
			bool(),
		),
		/** Changes a task's status, answer, result and error; answers the previous status, or null when not applied. */
		setStatus: method(
			obj({
				id: str({ min: 1, max: 100 }),
				status: str({ max: 40 }),
				answer: str({ max: 100_000 }),
				error: str({ max: 1000 }),
				result: str({ max: RESULT_MAX }),
				updatedAt: EpochMs,
			}),
			union([str({ max: 40 }), nul()]),
		),
		/** Records a callback delivery attempt's outcome (`notify`: `pending`, `sent` or `failed`). */
		setNotify: method(
			obj({
				id: str({ min: 1, max: 100 }),
				notify: str({ max: 20 }),
				notifyAttempts: int({ min: 0, max: 100 }),
				notifyError: str({ max: 1000 }),
				nextNotifyAt: EpochMs,
			}),
		),
		/** Puts a task's callback back to pending with attempts reset. */
		retryNotify: method(obj({ id: str({ min: 1, max: 100 }) })),
		/** Appends an audit event. */
		audit: method(obj({ entry: AuditRowSchema })),
		/** Task `taskId`'s audit events, newest first, at most `limit`. */
		events: method(obj({ taskId: str({ min: 1, max: 100 }), limit: int({ min: 1, max: 200 }) }), arr(AuditRowSchema)),
	},
});

/** One configured caller: its name, its secret, target workspace, optional model and optional webhook. */
type TaskApiKey = {
	readonly name: string;
	readonly key: string;
	readonly workspace: WorkspaceId | typeof AUTO_WORKSPACE;
	readonly model?: ModelChoice;
	readonly callbackUrl?: string;
	/** Requests per minute allowed on POST /v1/tasks for this key (`0`: unlimited). */
	readonly ratePerMinute: number;
};

/** What the environment configures: callers, loop period, concurrency limit and structured-result instructions. */
type TaskConfig = {
	readonly keys: readonly TaskApiKey[];
	readonly pollMs: number;
	readonly maxActive: number;
	readonly structured: boolean;
	readonly callbackBackoffMs: number;
	readonly ratePerMinute: number;
	readonly maxPending: number;
	/** How long an idle session without an answer keeps a task alive before it is failed (`0`: never). */
	readonly idleFailMs: number;
	/** Host names admitted besides loopback (env `PI_PUBLIC_HOST`, comma-separated), as the client sends them. */
	readonly publicHosts: readonly string[];
};

/** Mutable per-server cache for the lazily created default workspace. */
type AutoWorkspaceState = {
	id?: WorkspaceId;
	promise?: Promise<WorkspaceId>;
};

/** What the routes and the loop read: the server runtime, the loaded configuration and the auto workspace cache. */
type Deps = {
	readonly runtime: { readonly value: ServerRuntime };
	readonly config: TaskConfig;
	readonly autoWorkspace: AutoWorkspaceState;
};

const TASKS_PATH = taskPlugin.route("v1/tasks");
const TASK_PATH = taskPlugin.route("v1/tasks/:id");
const TASK_CANCEL_PATH = taskPlugin.route("v1/tasks/:id/cancel");
const TASK_REDELIVER_PATH = taskPlugin.route("v1/tasks/:id/redeliver");
const TASK_EVENTS_PATH = taskPlugin.route("v1/tasks/:id/events");
const HEALTH_PATH = taskPlugin.route("v1/health");

/** Serializes dispatch decisions in this server process so concurrent requests can't exceed the version limit. */
let dispatchGate: Promise<unknown> = Promise.resolve();

/** Tasks whose dispatch is in flight: a cancel waits for it so it can stop the new session instead of racing it. */
const dispatchInFlight = new Map<string, Promise<void>>();

/** Runs `fn` after every earlier dispatch decision settled (a rejection doesn't hold up the next). */
function withDispatchGate<T>(fn: () => Promise<T>): Promise<T> {
	const run = dispatchGate.then(fn, fn);
	dispatchGate = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

export default defineFacet((host) => {
	const config = readConfig();
	serveTaskStore(host);
	serveBoard(host);
	contribute(host, taskPlugin.id("http"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const deps: Deps = { runtime, config, autoWorkspace: {} };
		self.contribute(Http, {
			...(config.publicHosts.length === 0 ? {} : { hosts: config.publicHosts }),
			routes: {
				[`POST ${TASKS_PATH}`]: { crossSite: true, handler: (request, ctx) => createTask(request, ctx, deps) },
				[`GET ${TASKS_PATH}`]: { crossSite: true, handler: (request, ctx) => listTasks(request, ctx, deps) },
				[`GET ${TASK_PATH}`]: {
					crossSite: true,
					handler: (request, ctx) => getTask(request, request.params.id ?? "", ctx, deps),
				},
				[`POST ${TASK_CANCEL_PATH}`]: {
					crossSite: true,
					handler: (request, ctx) => cancelTask(request, request.params.id ?? "", ctx, deps),
				},
				[`POST ${TASK_REDELIVER_PATH}`]: {
					crossSite: true,
					handler: (request, ctx) => redeliverTask(request, request.params.id ?? "", ctx, deps),
				},
				[`GET ${TASK_EVENTS_PATH}`]: {
					crossSite: true,
					handler: (request, ctx) => listEvents(request, request.params.id ?? "", ctx, deps),
				},
				[`GET ${HEALTH_PATH}`]: {
					crossSite: true,
					handler: async () => jsonResponse(200, { ok: true, plugin: taskPlugin.name, version: PLUGIN_VERSION }),
				},
			},
		});
		self.onLive((ctx) => taskLoop(ctx, deps));
	});
});

/** Serves `TaskStore` on `host`. */
function serveTaskStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TaskStore, (_params, self) => {
		const rows = self.table(Tasks);
		const audits = self.table(Audits);
		return {
			create: ({ row }, ctx) =>
				self.tx(async (tx) => {
					tx.put(rows, row);
					return null;
				}, ctx),
			get: ({ id }, ctx) => self.tx(async (tx) => (await tx.get(rows, { id })) ?? null, ctx),
			find: ({ workspace, source, requestId }, ctx) =>
				self.tx(async (tx) => {
					const page = await tx.page(
						rows,
						query(Tasks).where((row) =>
							and(eq(row.workspace, workspace), eq(row.source, source), eq(row.requestId, requestId)),
						),
						1,
					);
					return page.items[0] ?? null;
				}, ctx),
			list: ({ workspace, limit }, ctx) =>
				self.tx(
					async (tx) =>
						(
							await tx.page(
								rows,
								query(Tasks)
									.where((row) => eq(row.workspace, workspace))
									.orderBy((row) => row.createdAt, "desc"),
								limit,
							)
						).items,
					ctx,
				),
			listAll: ({ limit, status }, ctx) =>
				self.tx(async (tx) => {
					if (status === "")
						return (
							await tx.page(
								rows,
								query(Tasks).orderBy((row) => row.createdAt, "desc"),
								limit,
							)
						).items;
					return (
						await tx.page(
							rows,
							query(Tasks)
								.where((row) => eq(row.status, status))
								.orderBy((row) => row.createdAt, "desc"),
							limit,
						)
					).items;
				}, ctx),
			active: ({ limit }, ctx) =>
				self.tx(async (tx) => {
					const submitted = (
						await tx.page(
							rows,
							query(Tasks)
								.where((row) => eq(row.status, "submitted"))
								.orderBy((row) => row.createdAt, "asc"),
							limit,
						)
					).items;
					const running = (
						await tx.page(
							rows,
							query(Tasks)
								.where((row) => eq(row.status, "running"))
								.orderBy((row) => row.createdAt, "asc"),
							limit,
						)
					).items;
					return [...submitted, ...running].sort((a, b) => a.createdAt - b.createdAt).slice(0, limit);
				}, ctx),
			queued: ({ limit }, ctx) =>
				self.tx(
					async (tx) =>
						(
							await tx.page(
								rows,
								query(Tasks)
									.where((row) => eq(row.status, "queued"))
									.orderBy((row) => row.createdAt, "asc"),
								limit,
							)
						).items,
					ctx,
				),
			inFlight: ({ limit }, ctx) =>
				self.tx(async (tx) => {
					const found: TaskRow[] = [];
					for (const status of ["queued", "submitted", "running"]) {
						const remaining = limit - found.length;
						if (remaining <= 0) break;
						const page = await tx.page(
							rows,
							query(Tasks)
								.where((row) => eq(row.status, status))
								.orderBy((row) => row.createdAt, "asc"),
							remaining,
						);
						found.push(...page.items);
					}
					return found;
				}, ctx),
			pendingCallbacks: ({ limit }, ctx) =>
				self.tx(
					async (tx) =>
						(
							await tx.page(
								rows,
								query(Tasks)
									.where((row) => eq(row.notify, "pending"))
									.orderBy((row) => row.nextNotifyAt, "asc"),
								limit,
							)
						).items,
					ctx,
				),
			markSubmitted: ({ id, session, updatedAt }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined || row.status !== "queued") return false;
					tx.update(rows, { id }, { session, status: "submitted", updatedAt });
					return true;
				}, ctx),
			setStatus: ({ id, status, answer, error, result, updatedAt }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined) return null;
					// A terminal state is sticky: a late dispatch/refresh/cancel never overwrites done/failed/cancelled.
					const terminal = row.status === "done" || row.status === "failed" || row.status === "cancelled";
					if (terminal && row.status !== status) return null;
					tx.update(rows, { id }, { status, answer, error, result, updatedAt });
					return row.status;
				}, ctx),
			setNotify: ({ id, notify, notifyAttempts, notifyError, nextNotifyAt }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined) return null;
					tx.update(rows, { id }, { notify, notifyAttempts, notifyError, nextNotifyAt });
					return null;
				}, ctx),
			retryNotify: ({ id }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(rows, { id });
					if (row === undefined) return null;
					tx.update(
						rows,
						{ id },
						{ notify: "pending", notifyAttempts: 0, notifyError: "", nextNotifyAt: NO_TIME },
					);
					return null;
				}, ctx),
			audit: ({ entry }, ctx) =>
				self.tx(async (tx) => {
					tx.put(audits, entry);
					return null;
				}, ctx),
			events: ({ taskId, limit }, ctx) =>
				self.tx(
					async (tx) =>
						(
							await tx.page(
								audits,
								query(Audits)
									.where((row) => eq(row.taskId, taskId))
									.orderBy((row) => row.at, "desc"),
								limit,
							)
						).items,
					ctx,
				),
		};
	});
}

/** Serves the owner's `TaskBoard` (the Tasks app's data and actions). */
function serveBoard(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		TaskBoard,
		(_params, _principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				list: ({ limit, status, notify, source }, ctx) =>
					runtime.value.host.root(async (root) => {
						const store = await root.get(TaskStore, {});
						const rows = await store.listAll({ limit: 200, status: status ?? "" }, root);
						return rows
							.filter(
								(row) =>
									(notify === undefined || notify === "" || row.notify === notify) &&
									(source === undefined || source === "" || row.source === source),
							)
							.slice(0, limit ?? 100)
							.map((row) => taskView(row));
					}, ctx),
				events: ({ taskId, limit }, ctx) =>
					runtime.value.host.root(async (root) => {
						const store = await root.get(TaskStore, {});
						const rows = await store.events({ taskId, limit: limit ?? 50 }, root);
						return rows.map((row) => ({
							id: row.id,
							taskId: row.taskId,
							at: row.at,
							event: row.event,
							detail: row.detail,
						}));
					}, ctx),
				cancel: ({ taskId }, ctx) =>
					runtime.value.host.root(async (root) => {
						const outcome = await cancelById(root, taskId);
						return { status: outcome === null ? "missing" : outcome.row.status };
					}, ctx),
				redeliver: ({ taskId }, ctx) =>
					runtime.value.host.root(async (root) => {
						const outcome = await redeliverById(root, taskId);
						return { notify: outcome === null ? "missing" : outcome.row.notify };
					}, ctx),
			};
		},
		{ admit: admitOwner },
	);
}

/** Creates a task: authorizes the caller, stores the task, queues or dispatches it, answers its current view. */
async function createTask(request: HttpRequest, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	const rate = checkRateLimit(key);
	if (!rate.ok) return rateLimited(rate.retryAfterSeconds);
	const raw = await request.json();
	const parsed = parseCreate(raw, key.name);
	if (!parsed.ok) return jsonResponse(400, { error: parsed.error });
	const body = parsed.body;
	return deps.runtime.value.host.root(async (root) => {
		let workspace: string;
		try {
			workspace = String(await keyWorkspace(root, key, deps));
		} catch (error) {
			if (error instanceof ModelPreflightError) {
				console.warn(`pi-roam: task rejected for key ${key.name}: ${error.message}`);
				return jsonResponse(409, { error: error.code, message: error.message });
			}
			const message = errorMessage(error).slice(0, 500);
			console.error(`pi-roam: cannot resolve workspace for task: ${message}`);
			return jsonResponse(500, { error: "workspace unavailable", detail: message });
		}
		const store = await root.get(TaskStore, {});
		const id = uuidv7();
		const now = epochNow();
		const title = body.title ?? defaultTitle(body.prompt);
		const callbackUrl = key.callbackUrl ?? "";
		const row: TaskRow = {
			id,
			source: body.source,
			keyName: key.name,
			title,
			prompt: body.prompt,
			requestId: body.requestId,
			workspace,
			session: "",
			status: "queued",
			answer: "",
			error: "",
			result: "",
			callbackUrl,
			notify: callbackUrl === "" ? "" : "pending",
			notifyAttempts: 0,
			notifyError: "",
			nextNotifyAt: NO_TIME,
			createdAt: now,
			updatedAt: now,
		};
		let existing: TaskRow | null = null;
		let capped = false;
		let modelIssue: ModelPreflightIssue | undefined;
		// The lookup, preflight and insert are one dispatch-gated decision, so concurrent retries with the same
		// (source, requestId) cannot both pass the lookup and create two rows, and a rejected model never leaves a row.
		await withDispatchGate(async () => {
			existing = await store.find(
				{ workspace, source: body.source, requestId: body.requestId },
				root,
			);
			if (existing !== null) return;
			const workspaceId = workspace as WorkspaceId;
			const defaults = await nearestDefaults(workspaceId, root);
			modelIssue = await checkModelPreflight(root, workspaceId, key.model ?? defaults.model);
			if (modelIssue !== undefined) return;
			if (deps.config.maxPending > 0) {
				const inFlight = await store.inFlight({ limit: deps.config.maxPending }, root);
				if (inFlight.length >= deps.config.maxPending) {
					capped = true;
					return;
				}
			}
			await store.create({ row }, root);
			await recordAudit(root, store, row, "task.created", `requestId=${body.requestId}`);
		});
		if (existing !== null) return jsonResponse(200, { ...jsonObject(taskView(existing)), duplicate: true });
		if (modelIssue !== undefined) {
			console.warn(`pi-roam: task rejected for key ${key.name}: ${modelIssue.message}`);
			return jsonResponse(409, { error: modelIssue.code, message: modelIssue.message, workspace });
		}
		if (capped) return jsonResponse(429, { error: "too many pending tasks", limit: deps.config.maxPending });
		// Dispatch as many queued tasks as free slots allow (this one included when it fits).
		await withDispatchGate(() => drainQueue(root, deps));
		const updated = (await store.get({ id }, root)) ?? row;
		if (updated.status === "queued")
			await recordAudit(root, store, updated, "task.queued", `maxActive=${deps.config.maxActive}`);
		const view = jsonObject(taskView(updated));
		if (updated.status === "failed") return jsonResponse(500, { ...view, error: updated.error });
		return jsonResponse(202, view);
	}, ctx);
}

/** Lists the caller's workspace's tasks, newest first: `?limit=20&source=&status=`. */
async function listTasks(request: HttpRequest, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	const limit = intParam(request.query.get("limit"), 20, 1, 100);
	if (limit === undefined) return jsonResponse(400, { error: "limit must be an integer from 1 to 100" });
	const source = request.query.get("source");
	const status = request.query.get("status");
	const notify = request.query.get("notify");
	return deps.runtime.value.host.root(async (root) => {
		const workspace = String(await keyWorkspace(root, key, deps));
		const store = await root.get(TaskStore, {});
		const rows = await store.list({ workspace, limit: 100 }, root);
		const filtered = rows.filter(
			(row) =>
				(source === null || source === "" || row.source === source) &&
				(status === null || status === "" || row.status === status) &&
				(notify === null || notify === "" || row.notify === notify),
		);
		const tasks = filtered.slice(0, limit).map((row) => jsonObject(taskView(row)));
		return jsonResponse(200, { tasks, count: tasks.length });
	}, ctx);
}

/** Reads a task and refreshes its live state (`SessionControl.answer`): the answer, working, or failed. */
async function getTask(request: HttpRequest, id: string, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	if (id === "") return jsonResponse(400, { error: "missing task id" });
	if (id.length > 100) return jsonResponse(404, { error: "task not found" });
	return deps.runtime.value.host.root(async (root) => {
		const workspace = String(await keyWorkspace(root, key, deps));
		const store = await root.get(TaskStore, {});
		const row = await store.get({ id }, root);
		if (row === null || row.workspace !== workspace)
			return jsonResponse(404, { error: "task not found" });
		const refreshed = await refreshTask(root, store, row, deps.config.idleFailMs);
		const viewRow =
			refreshed.error === undefined ? refreshed.row : { ...refreshed.row, error: refreshed.error.slice(0, 1000) };
		return jsonResponse(200, {
			...jsonObject(taskView(viewRow)),
			state: refreshed.state,
		});
	}, ctx);
}

/** Cancels a task the caller's key may see: stops its agent and marks it cancelled. */
async function cancelTask(request: HttpRequest, id: string, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	if (id === "") return jsonResponse(400, { error: "missing task id" });
	if (id.length > 100) return jsonResponse(404, { error: "task not found" });
	return deps.runtime.value.host.root(async (root) => {
		const workspace = String(await keyWorkspace(root, key, deps));
		const store = await root.get(TaskStore, {});
		const row = await store.get({ id }, root);
		if (row === null || row.workspace !== workspace)
			return jsonResponse(404, { error: "task not found" });
		const outcome = await cancelById(root, id);
		if (outcome === null) return jsonResponse(404, { error: "task not found" });
		return jsonResponse(200, { id, status: outcome.row.status, stopped: outcome.stopped });
	}, ctx);
}

/** Retries a dead-lettered (or failed) callback for a task the caller's key may see. */
async function redeliverTask(request: HttpRequest, id: string, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	if (id === "") return jsonResponse(400, { error: "missing task id" });
	if (id.length > 100) return jsonResponse(404, { error: "task not found" });
	return deps.runtime.value.host.root(async (root) => {
		const workspace = String(await keyWorkspace(root, key, deps));
		const store = await root.get(TaskStore, {});
		const row = await store.get({ id }, root);
		if (row === null || row.workspace !== workspace)
			return jsonResponse(404, { error: "task not found" });
		if (row.callbackUrl === "") return jsonResponse(400, { error: "no callback configured for this key" });
		if (row.status !== "done" && row.status !== "failed" && row.status !== "cancelled")
			return jsonResponse(409, { error: "task is not in a terminal state" });
		const outcome = await redeliverById(root, id);
		if (outcome === null) return jsonResponse(404, { error: "task not found" });
		return jsonResponse(200, { id, notify: outcome.row.notify });
	}, ctx);
}

/** A task's audit events, newest first (`?limit=50`), scoped to the caller's workspace. */
async function listEvents(request: HttpRequest, id: string, ctx: Ctx, deps: Deps): Promise<HttpResponse> {
	const key = authorize(request, deps.config);
	if (key === undefined) return jsonResponse(401, { error: "unauthorized" });
	if (id === "") return jsonResponse(400, { error: "missing task id" });
	if (id.length > 100) return jsonResponse(404, { error: "task not found" });
	const limit = intParam(request.query.get("limit"), 50, 1, 200);
	if (limit === undefined) return jsonResponse(400, { error: "limit must be an integer from 1 to 200" });
	return deps.runtime.value.host.root(async (root) => {
		const workspace = String(await keyWorkspace(root, key, deps));
		const store = await root.get(TaskStore, {});
		const row = await store.get({ id }, root);
		if (row === null || row.workspace !== workspace)
			return jsonResponse(404, { error: "task not found" });
		const rows = await store.events({ taskId: id, limit }, root);
		return jsonResponse(200, {
			events: rows.map((entry) => ({
				id: entry.id,
				at: entry.at,
				event: entry.event,
				detail: entry.detail,
			})),
		});
	}, ctx);
}

/** Stops the task's session (when it has one) and marks the task cancelled; existing terminal tasks stay as they are. */
async function cancelById(
	root: Ctx<PiRoamPrincipal>,
	id: string,
): Promise<{ readonly row: TaskRow; readonly stopped: boolean } | null> {
	// A cancel that lands while the task is still being dispatched (workspace/session made, prompt in send) waits
	// for that dispatch to finish, then stops the running session; otherwise dispatch would resurrect the task.
	const pendingDispatch = dispatchInFlight.get(id);
	if (pendingDispatch !== undefined) await pendingDispatch;
	const store = await root.get(TaskStore, {});
	const row = await store.get({ id }, root);
	if (row === null) return null;
	if (isTerminalStatus(row.status)) return { row, stopped: false };
	let stopped = false;
	if (row.session !== "") {
		try {
			const control = await root.get(SessionControl, { session: row.session as SessionId });
			stopped = (await control.stop({}, root)).stopped;
		} catch {
			// No worker to stop: cancelling the task still stands.
		}
	}
	const updatedAt = epochNow();
	const previous = await store.setStatus(
		{ id: row.id, status: "cancelled", answer: row.answer, error: row.error, result: row.result, updatedAt },
		root,
	);
	const final = (await store.get({ id }, root)) ?? { ...row, status: "cancelled", updatedAt };
	if (previous !== null && previous !== "cancelled" && final.status === "cancelled")
		await recordAudit(root, store, row, "task.cancelled", stopped ? "stopped" : "");
	return { row: final, stopped };
}

/** Resets a terminal task's callback to pending (attempts reset, due now). */
async function redeliverById(root: Ctx<PiRoamPrincipal>, id: string): Promise<{ readonly row: TaskRow } | null> {
	const store = await root.get(TaskStore, {});
	const row = await store.get({ id }, root);
	if (row === null) return null;
	if (row.callbackUrl === "") return { row };
	if (row.status !== "done" && row.status !== "failed" && row.status !== "cancelled") return { row };
	await store.retryNotify({ id }, root);
	await recordAudit(root, store, row, "callback.retry", `after ${row.notifyAttempts} attempt(s)`);
	return { row: { ...row, notify: "pending", notifyAttempts: 0, notifyError: "", nextNotifyAt: NO_TIME } };
}

/** The background loop: refreshes active tasks, delivers callbacks that are due, dispatches queued tasks. */
async function taskLoop(ctx: Ctx, deps: Deps): Promise<void> {
	while (!isAborted(ctx)) {
		try {
			await taskPass(ctx, deps);
		} catch (error) {
			if (!isAborted(ctx)) console.warn(`pi-roam: task pass failed: ${errorMessage(error)}`);
		}
		try {
			await delay(deps.config.pollMs, undefined, { signal: ctx.abortSignal });
		} catch {
			// Aborted while waiting: the loop ends.
		}
	}
}

/** One pass of the background loop (see `taskLoop`). */
async function taskPass(ctx: Ctx, deps: Deps): Promise<void> {
	await deps.runtime.value.host.root(async (root) => {
		const store = await root.get(TaskStore, {});
		// 1. Refresh tasks being worked: a finished run frees its concurrency slot and may make its callback due.
		const active = await store.active({ limit: ACTIVE_LIMIT }, root);
		for (const row of active) {
			if (isAborted(root)) return;
			await refreshTask(root, store, row, deps.config.idleFailMs);
		}
		// 2. Deliver callbacks whose backoff elapsed (sorted by nextNotifyAt, so stop at the first future one).
		const pending = await store.pendingCallbacks({ limit: PENDING_CALLBACK_LIMIT }, root);
		const now = epochNow();
		for (const row of pending) {
			if (row.nextNotifyAt > now) break;
			if (isAborted(root)) return;
			await attemptCallback(root, store, deps, row);
		}
		// 3. Dispatch queued tasks while the concurrency limit leaves slots free.
		await withDispatchGate(() => drainQueue(root, deps));
	}, ctx);
}

/** Refreshes one task from its session's worker: sets `running`, `done` + answer/result, or leaves it as it is. */
async function refreshTask(
	root: Ctx<PiRoamPrincipal>,
	store: Reference<typeof TaskStore>,
	row: TaskRow,
	idleFailMs: number,
): Promise<{ readonly row: TaskRow; readonly state: "working" | "idle" | null; readonly error?: string }> {
	if (row.session === "" || row.status === "queued" || isTerminalStatus(row.status)) return { row, state: null };
	try {
		const control = await root.get(SessionControl, { session: row.session as SessionId });
		const read = await control.answer({ entries: ANSWER_ENTRIES }, root);
		let status = row.status;
		let answer = row.answer;
		let error = row.error;
		let result = row.result;
		const latest = read.answers[read.answers.length - 1];
		if (latest !== undefined) {
			status = "done";
			answer = latest.text.slice(0, 100_000);
			error = "";
			result = resultFor(answer);
		} else if (read.state === "working") {
			status = "running";
		} else if (read.state === "idle" && idleFailMs > 0 && epochNow() - row.updatedAt >= idleFailMs) {
			// The agent run ended without a final answer (for example the model request failed): fail the task so it
			// becomes terminal and frees its concurrency slot instead of staying `running` forever.
			status = "failed";
			error = "the agent run ended without a final answer";
			result = "";
		}
		if (status !== row.status || answer !== row.answer || error !== row.error || result !== row.result) {
			const updatedAt = epochNow();
			const previous = await store.setStatus(
				{ id: row.id, status, answer, error: error.slice(0, 1000), result: result.slice(0, RESULT_MAX), updatedAt },
				root,
			);
			if (previous === null) {
				// A concurrent terminal write won (for example cancel): report that stored row, not a stale guess.
				const fresh = (await store.get({ id: row.id }, root)) ?? row;
				return { row: fresh, state: isTerminalStatus(fresh.status) ? null : read.state };
			}
			const updated: TaskRow = { ...row, status, answer, error: error.slice(0, 1000), result, updatedAt };
			if (status !== previous)
				await recordAudit(
					root,
					store,
					row,
					statusEvent(status),
					status === "failed" ? error : result === "" ? "" : result,
				);
			return { row: updated, state: read.state };
		}
		return { row, state: read.state };
	} catch (caught) {
		// The worker is not available (stopped, failed to start, removed). Give it the same idle grace before
		// failing the task, so a transient startup error does not kill it but a dead worker cannot hold a slot forever.
		const message = errorMessage(caught).slice(0, 1000);
		if (idleFailMs > 0 && epochNow() - row.updatedAt >= idleFailMs) {
			const updatedAt = epochNow();
			const error = `the session worker is unavailable: ${message}`.slice(0, 1000);
			const previous = await store.setStatus(
				{ id: row.id, status: "failed", answer: row.answer, error, result: row.result, updatedAt },
				root,
			);
			if (previous === null) {
				const fresh = (await store.get({ id: row.id }, root)) ?? row;
				return { row: fresh, state: null };
			}
			const updated: TaskRow = { ...row, status: "failed", error, updatedAt };
			if (previous !== "failed") await recordAudit(root, store, row, "task.failed", error);
			return { row: updated, state: null, error };
		}
		return { row, state: null, error: message };
	}
}

/** Dispatches queued tasks, oldest first, while the concurrency limit allows (unlimited when `maxActive` is 0). */
async function drainQueue(root: Ctx<PiRoamPrincipal>, deps: Deps): Promise<void> {
	const store = await root.get(TaskStore, {});
	for (;;) {
		if (deps.config.maxActive > 0) {
			const active = await store.active({ limit: ACTIVE_LIMIT }, root);
			if (active.length >= deps.config.maxActive) return;
		}
		const [next] = await store.queued({ limit: 1 }, root);
		if (next === undefined) return;
		await dispatchTask(root, deps, store, next);
	}
}

/** Dispatches one queued task, tracking it so a concurrent cancel can wait for the dispatch before stopping it. */
async function dispatchTask(
	root: Ctx<PiRoamPrincipal>,
	deps: Deps,
	store: Reference<typeof TaskStore>,
	row: TaskRow,
): Promise<void> {
	const run = dispatchTaskNow(root, deps, store, row);
	dispatchInFlight.set(
		row.id,
		run.then(
			() => undefined,
			() => undefined,
		),
	);
	try {
		await run;
	} finally {
		dispatchInFlight.delete(row.id);
	}
}

/** Dispatches one queued task: makes its session in its workspace and sends the prompt to its agent. */
async function dispatchTaskNow(
	root: Ctx<PiRoamPrincipal>,
	deps: Deps,
	store: Reference<typeof TaskStore>,
	row: TaskRow,
): Promise<void> {
	const key = deps.config.keys.find((entry) => entry.name === row.keyName);
	if (key === undefined) {
		const message = `the API key "${row.keyName}" is no longer configured`;
		const previous = await store.setStatus(
			{ id: row.id, status: "failed", answer: "", error: message, result: "", updatedAt: epochNow() },
			root,
		);
		if (previous !== null) await recordAudit(root, store, row, "task.failed", message);
		return;
	}
	let session: SessionId | undefined;
	try {
		const things = await root.get(Things, {});
		const owner = await things.owner({}, root);
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: row.workspace as WorkspaceId,
				name: row.title,
				input: key.model === undefined ? {} : { model: key.model },
				by: { kind: "person", person: owner },
			},
			root,
		);
		session = sessionOf(made.workspace);
		const control = await root.get(SessionControl, { session });
		await control.send(
			{
				text: buildPrompt(row, deps.config),
				author: { kind: "plugin", plugin: taskPlugin.name, name: row.source },
				requestId: row.id,
				whenBusy: "followUp",
			},
			root,
		);
		const submitted = await store.markSubmitted({ id: row.id, session, updatedAt: epochNow() }, root);
		if (!submitted) {
			const current = await store.get({ id: row.id }, root);
			if (current?.status === "cancelled") {
				try {
					await control.stop({}, root);
				} catch {
					// The session ended already.
				}
			}
			return;
		}
		await recordAudit(root, store, row, "task.dispatched", `session=${session}`);
	} catch (error) {
		const message = errorMessage(error).slice(0, 1000);
		const previous = await store.setStatus(
			{ id: row.id, status: "failed", answer: "", error: message, result: "", updatedAt: epochNow() },
			root,
		);
		if (previous !== null && previous !== "failed") await recordAudit(root, store, row, "task.failed", message);
	}
}

/** Tries once to deliver a terminal task's webhook; updates `notify` (with backoff or dead letter). */
async function attemptCallback(
	root: Ctx<PiRoamPrincipal>,
	store: Reference<typeof TaskStore>,
	deps: Deps,
	row: TaskRow,
): Promise<void> {
	if (row.notify !== "pending") return;
	if (row.status !== "done" && row.status !== "failed" && row.status !== "cancelled") return;
	const outcome = await deliverCallback(deps.config, row);
	const attempts = row.notifyAttempts + 1;
	if (outcome.ok) {
		await store.setNotify(
			{ id: row.id, notify: "sent", notifyAttempts: attempts, notifyError: "", nextNotifyAt: NO_TIME },
			root,
		);
		await recordAudit(root, store, row, "callback.delivered", `attempt=${attempts}`);
		return;
	}
	const message = outcome.error.slice(0, 1000);
	const dead = attempts >= CALLBACK_MAX_ATTEMPTS;
	const nextNotifyAt = dead ? NO_TIME : ((epochNow() + backoffMs(attempts, deps.config.callbackBackoffMs)) as EpochMs);
	await store.setNotify(
		{
			id: row.id,
			notify: dead ? "failed" : "pending",
			notifyAttempts: attempts,
			notifyError: message,
			nextNotifyAt,
		},
		root,
	);
	await recordAudit(
		root,
		store,
		row,
		dead ? "callback.dead" : "callback.failed",
		`attempt=${attempts} error=${message}`,
	);
}

/** Wait after failed callback attempt `attempt` (1-based): exponential from `base`, capped. */
function backoffMs(attempt: number, base: number): number {
	return Math.min(base * 2 ** Math.max(0, attempt - 1), CALLBACK_BACKOFF_MAX_MS);
}

/** Delivers one task's webhook, signed with its API key's secret. */
async function deliverCallback(
	config: TaskConfig,
	row: TaskRow,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
	if (row.callbackUrl === "") return { ok: false, error: "no callback URL" };
	const key = config.keys.find((entry) => entry.name === row.keyName);
	if (key === undefined) return { ok: false, error: `the API key "${row.keyName}" is no longer configured` };
	const event = row.status === "done" ? "task.done" : row.status === "cancelled" ? "task.cancelled" : "task.failed";
	const payload = JSON.stringify({
		id: row.id,
		event,
		source: row.source,
		title: row.title,
		status: row.status,
		session: row.session === "" ? null : row.session,
		answer: row.answer === "" ? null : row.answer,
		error: row.error === "" ? null : row.error,
		result: parseStoredResult(row.result) ?? null,
		updatedAt: row.updatedAt,
	});
	const signature = createHmac("sha256", key.key).update(payload).digest("hex");
	try {
		const response = await fetch(row.callbackUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"user-agent": `pi-roam/${PLUGIN_VERSION}`,
				"x-roam-task-id": row.id,
				"x-roam-task-event": event,
				"x-roam-task-attempt": String(row.notifyAttempts + 1),
				"x-roam-task-signature": `sha256=${signature}`,
			},
			body: payload,
			signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
		});
		if (response.status < 200 || response.status >= 300) return { ok: false, error: `HTTP ${response.status}` };
		return { ok: true };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

/** Appends one audit event for `row`. */
async function recordAudit(
	root: Ctx<PiRoamPrincipal>,
	store: Reference<typeof TaskStore>,
	row: Pick<TaskRow, "id" | "workspace" | "keyName" | "source">,
	event: string,
	detail = "",
): Promise<void> {
	await store.audit(
		{
			entry: {
				id: uuidv7(),
				at: epochNow(),
				taskId: row.id,
				workspace: row.workspace,
				keyName: row.keyName,
				source: row.source,
				event,
				detail: detail.slice(0, AUDIT_DETAIL_MAX),
			},
		},
		root,
	);
}

/** The audit event name of a status transition. */
function statusEvent(status: string): string {
	return status === "done" ? "task.done" : status === "running" ? "task.running" : `task.${status}`;
}

/** Whether a task status is final (never overwritten). */
function isTerminalStatus(status: string): boolean {
	return status === "done" || status === "failed" || status === "cancelled";
}

/** What the agent is sent: the task's prompt, plus the structured-result instructions unless disabled. */
function buildPrompt(row: Pick<TaskRow, "id" | "prompt">, config: TaskConfig): string {
	if (!config.structured) return row.prompt;
	return `${row.prompt}\n\n---\n[pi-roam ${row.id}] Delivery instructions (not part of the user's request):\n1. Work on a new git branch (do not commit on the current branch).\n2. Commit all your changes on that branch.\n3. End your final reply with one fenced json code block of this form:\n\`\`\`json\n{"branch":"<branch name>","commit":"<commit sha>","summary":"<one sentence>","changedFiles":["<path>"],"mrUrl":"<merge request URL if you opened one, else empty string>"}\n\`\`\`\nIf the task changed no files, use empty strings and an empty array.`;
}

/** Non-empty text up to `max` characters, or `undefined`. */
function cleanText(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.slice(0, max) : undefined;
}

/** Parses the last fenced ```json block of `answer` into a structured result, or `undefined` when there is none. */
function parseResult(answer: string): TaskResult | undefined {
	const blocks = answer.matchAll(/```json\s*([\s\S]*?)```/gi);
	let last: unknown;
	let found = false;
	for (const match of blocks) {
		try {
			last = JSON.parse(match[1] ?? "");
			found = true;
		} catch {
			// Not JSON: try the next block.
		}
	}
	if (!found || last === null || typeof last !== "object" || Array.isArray(last)) return undefined;
	const raw = last as Record<string, unknown>;
	const branch = cleanText(raw.branch, 200);
	const commit = cleanText(raw.commit, 100);
	const summary = cleanText(raw.summary, 2000);
	const mrUrl = cleanText(raw.mrUrl, 2000);
	const changedFiles = Array.isArray(raw.changedFiles)
		? raw.changedFiles
				.filter((file): file is string => typeof file === "string" && file !== "")
				.slice(0, 100)
				.map((file) => file.slice(0, 500))
		: undefined;
	const result: TaskResult = {
		...(branch === undefined ? {} : { branch }),
		...(commit === undefined ? {} : { commit }),
		...(summary === undefined ? {} : { summary }),
		...(mrUrl === undefined ? {} : { mrUrl }),
		...(changedFiles === undefined || changedFiles.length === 0 ? {} : { changedFiles }),
	};
	return Object.keys(result).length === 0 ? undefined : result;
}

/** The JSON text stored in a task's `result` column (`""` when the answer had no structured block). */
function resultFor(answer: string): string {
	const result = parseResult(answer);
	if (result === undefined) return "";
	let json = JSON.stringify(result);
	if (json.length <= RESULT_MAX) return json;
	// Trim changedFiles (then other optional fields) until the stored JSON fits, so it always stays parseable.
	if (result.changedFiles !== undefined) {
		const files = [...result.changedFiles];
		while (files.length > 1) {
			files.pop();
			json = JSON.stringify({ ...result, changedFiles: files });
			if (json.length <= RESULT_MAX) return json;
		}
	}
	const rest: Record<string, unknown> = { ...result };
	delete rest.changedFiles;
	json = JSON.stringify(rest);
	if (json.length <= RESULT_MAX) return json;
	for (const field of ["mrUrl", "summary", "commit", "branch"]) {
		delete rest[field];
		json = JSON.stringify(rest);
		if (json.length <= RESULT_MAX) return json;
	}
	return json.length <= RESULT_MAX ? json : "";
}

/** A stored structured result, parsed; `undefined` when none. */
function parseStoredResult(text: string): TaskResult | undefined {
	if (text === "") return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as TaskResult) : undefined;
	} catch {
		return undefined;
	}
}

/** A task row as the API and the board show it. */
function taskView(row: TaskRow): TaskView {
	return {
		id: row.id,
		source: row.source,
		title: row.title,
		status: row.status,
		session: row.session === "" ? null : row.session,
		answer: row.answer === "" ? null : row.answer,
		error: row.error === "" ? null : row.error,
		result: parseStoredResult(row.result) ?? null,
		callbackUrl: row.callbackUrl === "" ? null : row.callbackUrl,
		notify: row.notify === "" ? null : row.notify,
		notifyAttempts: row.notifyAttempts,
		notifyError: row.notifyError === "" ? null : row.notifyError,
		nextNotifyAt: row.notify === "pending" && row.nextNotifyAt !== NO_TIME ? row.nextNotifyAt : null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
}

/** `view` as a JSON object. */
function jsonObject(view: TaskView): Record<string, JsonValue> {
	return view as unknown as Record<string, JsonValue>;
}

/** What a create request's body must hold: `prompt`, and optionally `title`, `source` and `requestId`. */
type CreateBody = {
	readonly prompt: string;
	readonly title?: string;
	readonly source: string;
	readonly requestId: string;
};

/** Parses and checks a create request's body (a trust boundary: the caller may be any JSON). */
function parseCreate(
	value: unknown,
	keyName: string,
): { readonly ok: true; readonly body: CreateBody } | { readonly ok: false; readonly error: string } {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return { ok: false, error: "body must be a JSON object" };
	const body = value as Record<string, unknown>;
	const prompt = body.prompt;
	if (typeof prompt !== "string" || prompt.trim().length === 0)
		return { ok: false, error: "prompt must be a non-empty string" };
	if (prompt.length > PROMPT_MAX) return { ok: false, error: `prompt must be at most ${PROMPT_MAX} characters` };
	const title = checkText(body.title, TITLE_MAX);
	if (title === false)
		return { ok: false, error: `title must be a string of at most ${TITLE_MAX} characters (or omitted)` };
	const source = checkText(body.source, 200);
	if (source === false) return { ok: false, error: "source must be a string (or omitted)" };
	const requestId = checkText(body.requestId, 200);
	if (requestId === false) return { ok: false, error: "requestId must be a string (or omitted)" };
	return {
		ok: true,
		body: {
			prompt,
			source: source !== undefined && source.trim() !== "" ? source : keyName,
			requestId: requestId !== undefined && requestId.trim() !== "" ? requestId : uuidv7(),
			...(title === undefined || title.trim() === "" ? {} : { title }),
		},
	};
}

/** `value` as an optional text up to `max` characters; `undefined` when left out; `false` when it is not text. */
function checkText(value: unknown, max: number): string | undefined | false {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string" || value.length > max) return false;
	return value;
}

/** A task's session name when the caller gave no title: the prompt's first line, cut to fit. */
function defaultTitle(prompt: string): string {
	const line = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "";
	const text = line.length > 0 ? line : prompt.trim();
	return text.slice(0, 80) || "Task";
}

/** Path of the persisted auto-created workspace id. */
function autoWorkspacePath(): string {
	return join(process.env.PI_DATA_DIR ?? "/data/pi", AUTO_WORKSPACE_FILE);
}

/** Reads the persisted auto workspace id, or `undefined` when absent/invalid. */
async function readAutoWorkspaceId(): Promise<WorkspaceId | undefined> {
	try {
		const text = (await readFile(autoWorkspacePath(), "utf8")).trim();
		if (text === "" || text.length > 200 || /\s/.test(text)) {
			console.warn(`pi-roam: ${autoWorkspacePath()} is not a valid workspace id; ignoring it`);
			return undefined;
		}
		return text as WorkspaceId;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			console.warn(`pi-roam: cannot read ${autoWorkspacePath()}: ${errorMessage(error)}; creating a new default Project`);
		}
		return undefined;
	}
}

/** Persists the auto-created workspace id (best effort; creation itself still succeeds if writing fails). */
async function writeAutoWorkspaceId(id: WorkspaceId): Promise<void> {
	const path = autoWorkspacePath();
	try {
		const temporary = `${path}.${process.pid}.tmp`;
		await writeFile(temporary, `${id}\n`, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		console.warn(`pi-roam: cannot persist auto workspace id to ${path}: ${errorMessage(error)}`);
	}
}

/** Resolves a configured key's workspace, lazily creating the default "Tasks" Project for `"auto"`. */
async function keyWorkspace(root: Ctx<PiRoamPrincipal>, key: TaskApiKey, deps: Deps): Promise<WorkspaceId> {
	if (key.workspace !== AUTO_WORKSPACE) return key.workspace;
	const state = deps.autoWorkspace;
	if (state.id !== undefined) return state.id;
	if (state.promise === undefined) {
		state.promise = createOrReadAutoWorkspace(root, key.model).then(
			(workspace) => {
				state.id = workspace;
				return workspace;
			},
			(error: unknown) => {
				state.promise = undefined;
				throw error;
			},
		);
	}
	return state.promise;
}

/** A model/workspace configuration problem `POST /v1/tasks` reports as 409 before creating a task row. */
interface ModelPreflightIssue {
	readonly code: "model not configured" | "model not offered";
	readonly message: string;
}

class ModelPreflightError extends Error {
	constructor(
		readonly code: ModelPreflightIssue["code"],
		message: string,
	) {
		super(message);
		this.name = "ModelPreflightError";
	}
}

/** Checks the model a new task session would start with: a configured model, offered by the workspace now. */
async function checkModelPreflight(
	root: Ctx<PiRoamPrincipal>,
	workspace: WorkspaceId,
	model: ModelChoice | null,
): Promise<ModelPreflightIssue | undefined> {
	if (model === null) {
		return {
			code: "model not configured",
			message: `no model is configured for workspace ${workspace}; configure a model on the Project's Session defaults in Pi Roam, or set "model" on the API key`,
		};
	}
	const offered = await listOffers(await root.get(SessionModels, { workspace, agents: "new" }), model, root);
	if (!offered) {
		return {
			code: "model not offered",
			message: `model ${model.provider}/${model.model} is not offered in workspace ${workspace}; configure the provider/model in Pi Roam, or set an offered model on the API key`,
		};
	}
	return undefined;
}

/** Reuses the persisted default Project when it still exists live, otherwise creates it and persists its id. */
async function createOrReadAutoWorkspace(root: Ctx<PiRoamPrincipal>, model?: ModelChoice): Promise<WorkspaceId> {
	const things = await root.get(Things, {});
	const persisted = await readAutoWorkspaceId();
	if (persisted !== undefined) {
		const [state] = await things.archivedOf({ workspaces: [persisted] }, root);
		if (state?.archived === false) {
			console.log(`pi-roam: auto workspace: using Project ${persisted} from ${autoWorkspacePath()}`);
			return persisted;
		}
		console.warn(`pi-roam: saved auto workspace ${persisted} no longer exists; creating a new default Project`);
	}
	const pi = await things.pi({}, root);
	const owner = await things.owner({}, root);
	if (model !== undefined) {
		const issue = await checkModelPreflight(root, pi, model);
		if (issue !== undefined) throw new ModelPreflightError(issue.code, issue.message);
	}
	const made = await makeWorkspace(
		things,
		Project,
		{
			workspace: pi,
			name: "Tasks",
			input: model === undefined ? { folder: "/workspace" } : { folder: "/workspace", model },
			by: { kind: "person", person: owner },
		},
		root,
	);
	await writeAutoWorkspaceId(made.workspace);
	console.log(
		model === undefined
			? `pi-roam: auto workspace: created Project "Tasks" (${made.workspace}); configure its model in the Pi Roam UI or set a model on the API key`
			: `pi-roam: auto workspace: created Project "Tasks" (${made.workspace}) with model ${model.provider}/${model.model}`,
	);
	return made.workspace;
}

/** The configured caller whose key `request` carries (Bearer or `X-API-Key`), or `undefined`. */
function authorize(request: HttpRequest, config: TaskConfig): TaskApiKey | undefined {
	const given = apiKeyOf(request);
	if (given === undefined) return undefined;
	let found: TaskApiKey | undefined;
	// Compare against every key (no early exit) and keep the last match: the compare is constant time per entry.
	for (const entry of config.keys) if (sameSecret(given, entry.key)) found = entry;
	return found;
}

/** The API key a request carries: its `Authorization: Bearer` token, else its `X-API-Key` header. */
function apiKeyOf(request: HttpRequest): string | undefined {
	const authorization = request.headers.get("authorization");
	if (authorization !== null) {
		const bearer = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
		if (bearer?.[1] !== undefined) return bearer[1];
	}
	const header = request.headers.get("x-api-key");
	const trimmed = header?.trim();
	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** Whether two secrets are equal, compared in constant time. */
function sameSecret(given: string, expected: string): boolean {
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

/** Sliding-window request timestamps per API key (in memory; reset on reload/restart). */
const rateWindows = new Map<string, number[]>();

/** Checks `key`'s per-minute request limit, recording this request's time when allowed. */
function checkRateLimit(
	key: TaskApiKey,
): { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number } {
	const limit = key.ratePerMinute;
	if (limit <= 0) return { ok: true };
	const now = Date.now();
	const recent = (rateWindows.get(key.name) ?? []).filter((at) => now - at < 60_000);
	if (recent.length >= limit) {
		rateWindows.set(key.name, recent);
		const oldest = recent[0] ?? now;
		return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)) };
	}
	recent.push(now);
	rateWindows.set(key.name, recent);
	return { ok: true };
}

/** A 429 answer for an exhausted per-key rate limit. */
function rateLimited(retryAfterSeconds: number): HttpResponse {
	return jsonResponse(
		429,
		{ error: "rate limit exceeded", retryAfterSeconds },
		{ "retry-after": String(retryAfterSeconds) },
	);
}

/** An optional non-negative integer from env/config, or `false` when invalid. */
function countFrom(value: unknown, where: string, fallback: number, max: number): number | false {
	if (value === undefined || value === null) return fallback;
	if (typeof value === "string" && value.trim() === "") return fallback;
	const parsed = typeof value === "string" ? Number(value) : value;
	if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 0 || parsed > max) {
		console.warn(`pi-roam: ${where} must be an integer from 0 to ${max}`);
		return false;
	}
	return parsed;
}

/** Reads the task's configuration from the environment when the plugin loads. */
function readConfig(): TaskConfig {
	const keys: TaskApiKey[] = [];
	const seenNames = new Set<string>();
	const seenSecrets = new Set<string>();
	const addKey = (key: TaskApiKey): void => {
		if (seenNames.has(key.name)) {
			console.warn(`pi-roam: API key name "${key.name}" is configured twice; the later entry is ignored`);
			return;
		}
		if (seenSecrets.has(key.key)) {
			console.warn(`pi-roam: API key secret for "${key.name}" is configured twice; the later entry is ignored`);
			return;
		}
		seenNames.add(key.name);
		seenSecrets.add(key.key);
		keys.push(key);
	};
	const rateRaw = countFrom(process.env.PI_ROAM_TASK_RATE_PER_MINUTE, "PI_ROAM_TASK_RATE_PER_MINUTE", 0, 100_000);
	const ratePerMinute = rateRaw === false ? 0 : rateRaw;
	const raw = process.env.PI_ROAM_TASK_KEYS;
	if (raw !== undefined && raw.trim() !== "") {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!Array.isArray(parsed)) {
				console.warn("pi-roam: PI_ROAM_TASK_KEYS must be a JSON array");
			} else {
				for (const [index, item] of parsed.entries()) {
					const key = keyFrom(item, ratePerMinute);
					if (key === undefined) {
						console.warn(
							`pi-roam: PI_ROAM_TASK_KEYS[${index}] is not { name, key, workspace, model?, callbackUrl?, requestsPerMinute? }`,
						);
						continue;
					}
					addKey(key);
				}
			}
		} catch {
			console.warn("pi-roam: PI_ROAM_TASK_KEYS is not valid JSON");
		}
	}
	const singleKey = process.env.PI_ROAM_TASK_KEY ?? "";
	const singleWorkspace = process.env.PI_ROAM_TASK_WORKSPACE ?? "";
	const hasKey = singleKey !== "";
	const hasWorkspace = singleWorkspace !== "";
	if (hasKey !== hasWorkspace) {
		console.warn(
			"pi-roam: PI_ROAM_TASK_KEY and PI_ROAM_TASK_WORKSPACE must be set together; single-key config ignored",
		);
	} else if (hasKey && hasWorkspace) {
		let valid = true;
		if (singleKey.trim() === "" || singleKey.length < 8 || singleKey === KEY_PLACEHOLDER) {
			console.warn("pi-roam: PI_ROAM_TASK_KEY must be at least 8 non-whitespace characters (not the example placeholder)");
			valid = false;
		}
		if (singleWorkspace.trim() === "" || singleWorkspace.length > 200) {
			console.warn("pi-roam: PI_ROAM_TASK_WORKSPACE must be a non-empty workspace id of at most 200 characters");
			valid = false;
		}
		const singleWorkspaceResolved =
			singleWorkspace === WORKSPACE_PLACEHOLDER ? AUTO_WORKSPACE : singleWorkspace;
		const nameRaw = process.env.PI_ROAM_TASK_NAME;
		const name = nameRaw === undefined || nameRaw.trim() === "" ? "default" : nameRaw;
		if (name.length > 200) {
			console.warn("pi-roam: PI_ROAM_TASK_NAME must be at most 200 characters");
			valid = false;
		}
		const modelRaw = process.env.PI_ROAM_TASK_MODEL;
		const modelInput = modelRaw === undefined || modelRaw.trim() === "" ? undefined : modelRaw;
		const model = modelFrom(modelInput, "PI_ROAM_TASK_MODEL");
		if (modelInput !== undefined && model === undefined) valid = false;
		const callbackUrl = callbackUrlFrom(process.env.PI_ROAM_TASK_CALLBACK_URL, "PI_ROAM_TASK_CALLBACK_URL");
		if (callbackUrl === false) valid = false;
		if (valid)
			addKey({
				name,
				key: singleKey,
				workspace: singleWorkspaceResolved === AUTO_WORKSPACE ? AUTO_WORKSPACE : (singleWorkspaceResolved as WorkspaceId),
				...(model === undefined ? {} : { model }),
				...(typeof callbackUrl === "string" ? { callbackUrl } : {}),
				ratePerMinute,
			});
	}
	if (keys.length === 0) {
		console.warn(
			"pi-roam: no API keys configured: set PI_ROAM_TASK_KEYS (JSON array) or PI_ROAM_TASK_KEY and PI_ROAM_TASK_WORKSPACE; the API answers 401 to everyone",
		);
	}
	const pollRaw = Number(process.env.PI_ROAM_TASK_POLL_MS);
	const pollMs = Number.isFinite(pollRaw) && pollRaw >= 250 ? Math.min(Math.floor(pollRaw), 60_000) : DEFAULT_POLL_MS;
	const maxRaw = countFrom(process.env.PI_ROAM_TASK_MAX_ACTIVE, "PI_ROAM_TASK_MAX_ACTIVE", DEFAULT_MAX_ACTIVE, 100);
	const maxActive = maxRaw === false ? DEFAULT_MAX_ACTIVE : maxRaw;
	const structuredFlag = (process.env.PI_ROAM_TASK_STRUCTURED ?? "on").trim().toLowerCase();
	const structured = !["0", "false", "off", "no"].includes(structuredFlag);
	const backoffRaw = Number(process.env.PI_ROAM_TASK_CALLBACK_BACKOFF_MS);
	const callbackBackoffMs =
		Number.isFinite(backoffRaw) && backoffRaw >= 100
			? Math.min(Math.floor(backoffRaw), 60_000)
			: CALLBACK_BACKOFF_BASE_MS;
	const pendingRaw = countFrom(process.env.PI_ROAM_TASK_MAX_PENDING, "PI_ROAM_TASK_MAX_PENDING", 0, 500);
	const maxPending = pendingRaw === false ? 0 : pendingRaw;
	const idleFailRaw = countFrom(
		process.env.PI_ROAM_TASK_IDLE_FAIL_MS,
		"PI_ROAM_TASK_IDLE_FAIL_MS",
		DEFAULT_IDLE_FAIL_MS,
		600_000,
	);
	const idleFailMs = idleFailRaw === false ? DEFAULT_IDLE_FAIL_MS : idleFailRaw;
	const publicHosts = (process.env.PI_PUBLIC_HOST ?? "")
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "");
	return {
		keys,
		pollMs,
		maxActive,
		structured,
		callbackBackoffMs,
		ratePerMinute,
		maxPending,
		idleFailMs,
		publicHosts,
	};
}

/** One configured caller from a parsed JSON entry, or `undefined` when it is not one. */
function keyFrom(value: unknown, defaultRate: number): TaskApiKey | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	const name = entry.name;
	const key = entry.key;
	const workspaceRaw = entry.workspace;
	if (typeof name !== "string" || name.trim() === "" || name.length > 200) return undefined;
	if (
		typeof key !== "string" ||
		key.trim() === "" ||
		key.length < 8 ||
		key.length > 2000 ||
		key === KEY_PLACEHOLDER
	)
		return undefined;
	if (typeof workspaceRaw !== "string" || workspaceRaw.trim() === "" || workspaceRaw.length > 200) return undefined;
	const workspace = workspaceRaw === WORKSPACE_PLACEHOLDER ? AUTO_WORKSPACE : workspaceRaw;
	const model = modelFrom(entry.model, `PI_ROAM_TASK_KEYS[${name}].model`);
	if (entry.model !== undefined && model === undefined) return undefined;
	const callbackUrl = callbackUrlFrom(entry.callbackUrl, `PI_ROAM_TASK_KEYS[${name}].callbackUrl`);
	if (callbackUrl === false) return undefined;
	const rate =
		entry.requestsPerMinute === undefined
			? defaultRate
			: countFrom(entry.requestsPerMinute, `PI_ROAM_TASK_KEYS[${name}].requestsPerMinute`, defaultRate, 100_000);
	if (rate === false) return undefined;
	return {
		name,
		key,
		workspace: workspace === AUTO_WORKSPACE ? AUTO_WORKSPACE : (workspace as WorkspaceId),
		...(model === undefined ? {} : { model }),
		...(typeof callbackUrl === "string" ? { callbackUrl } : {}),
		ratePerMinute: rate,
	};
}

/** An optional callback URL: `undefined` when left out; `false` when it is not an http(s) URL. */
function callbackUrlFrom(value: unknown, where: string): string | undefined | false {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || value.length > CALLBACK_URL_MAX) {
		console.warn(`pi-roam: ${where} must be an http(s) URL`);
		return false;
	}
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("not http(s)");
	} catch {
		console.warn(`pi-roam: ${where} must be an http(s) URL`);
		return false;
	}
	return value;
}

/** A model choice from config (`{ provider, model, thinking? }`), or `undefined` when absent or malformed. */
function modelFrom(value: unknown, where: string): ModelChoice | undefined {
	if (value === undefined || value === null) return undefined;
	let parsed: unknown = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			console.warn(`pi-roam: ${where} is not valid JSON`);
			return undefined;
		}
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		console.warn(`pi-roam: ${where} must name a provider and a model`);
		return undefined;
	}
	const choice = parsed as Record<string, unknown>;
	if (
		typeof choice.provider !== "string" ||
		choice.provider.trim() === "" ||
		choice.provider.length > 200 ||
		typeof choice.model !== "string" ||
		choice.model.trim() === "" ||
		choice.model.length > 200
	) {
		console.warn(`pi-roam: ${where} must name a provider and a model (non-empty, at most 200 characters)`);
		return undefined;
	}
	const thinking = choice.thinking === undefined ? "medium" : choice.thinking;
	if (typeof thinking !== "string" || !MODEL_THINKING_LEVELS.has(thinking)) {
		console.warn(
			`pi-roam: ${where}.thinking must be one of ${[...MODEL_THINKING_LEVELS].join(", ")}; the entry is ignored`,
		);
		return undefined;
	}
	return { provider: choice.provider, model: choice.model, thinking } as ModelChoice;
}

/** A bounded integer query parameter, or `undefined` when it is not one. */
function intParam(raw: string | null, fallback: number, min: number, max: number): number | undefined {
	if (raw === null || raw === "") return fallback;
	if (!/^-?\d+$/.test(raw)) return undefined;
	const value = Number.parseInt(raw, 10);
	return value >= min && value <= max ? value : undefined;
}

/** Whether `context` was aborted (a helper keeps TypeScript from narrowing the signal across awaits). */
function isAborted(context: Ctx): boolean {
	return context.abortSignal?.aborted === true;
}

/** `error` in one line for a log line or an API answer. */
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A JSON answer with `status` and optional extra headers. */
function jsonResponse(status: number, value: JsonValue, headers?: Readonly<Record<string, string>>): HttpResponse {
	return headers === undefined ? { kind: "json", status, value } : { kind: "json", status, value, headers };
}
