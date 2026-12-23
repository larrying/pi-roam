// The task plugin's shared contract: the task views its API and owner board return, the board object served on
// the server, and the app token. Data only: the server and web facets import it.

import { arr, EpochMs, int, method, nullable, obj, opt, Server, type Static, str } from "@earendil-works/pi-roam/v1";
import { taskPlugin } from "./plugin.ts";

/**
 * A task's structured result: the fenced JSON block the agent ends its answer with (the task asks for it in the
 * delivered prompt). Every field is optional: an agent that answers in plain prose gets `null`.
 */
export const TaskResult = obj({
	branch: opt(str({ max: 200 })),
	commit: opt(str({ max: 100 })),
	summary: opt(str({ max: 2000 })),
	changedFiles: opt(arr(str({ max: 500 }))),
	mrUrl: opt(str({ max: 2000 })),
});

/** A task's structured result (see `TaskResult`). */
export type TaskResult = Static<typeof TaskResult>;

/** One task as the API and the owner board show it. */
export const TaskView = obj({
	id: str({ min: 1, max: 100 }),
	source: str({ max: 200 }),
	title: str({ max: 300 }),
	status: str({ max: 40 }),
	session: nullable(str({ max: 200 })),
	answer: nullable(str({ max: 100_000 })),
	error: nullable(str({ max: 1000 })),
	result: nullable(TaskResult),
	callbackUrl: nullable(str({ max: 2000 })),
	notify: nullable(str({ max: 20 })),
	notifyAttempts: int({ min: 0, max: 100 }),
	notifyError: nullable(str({ max: 1000 })),
	nextNotifyAt: nullable(EpochMs),
	createdAt: EpochMs,
	updatedAt: EpochMs,
});

/** One task as the API and the owner board show it (see `TaskView`). */
export type TaskView = Static<typeof TaskView>;

/** One audit event of a task. */
export const AuditView = obj({
	id: str({ min: 1, max: 100 }),
	taskId: str({ min: 1, max: 100 }),
	at: EpochMs,
	event: str({ max: 100 }),
	detail: str({ max: 1000 }),
});

/** One audit event of a task (see `AuditView`). */
export type AuditView = Static<typeof AuditView>;

/** The task's owner app in Roam: the board of tasks (`Tasks` in the app switcher). */
export const TaskApp = taskPlugin.app("app");

/**
 * The owner's board of tasks (`roam.task.board`), on the server for owners only (`admitOwner`): the latest tasks
 * across every configured caller, their audit events, and actions on them (cancel, retry a dead-lettered callback).
 * No state: the page polls `list` while it is shown.
 */
export const TaskBoard = taskPlugin.remote("board", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		/** The latest tasks (newest first), optionally only those in `status`. */
		list: method(
			obj({
				limit: opt(int({ min: 1, max: 200 })),
				status: opt(str({ max: 40 })),
				notify: opt(str({ max: 20 })),
				source: opt(str({ max: 200 })),
			}),
			arr(TaskView),
		),
		/** A task's audit events, newest first. */
		events: method(obj({ taskId: str({ min: 1, max: 100 }), limit: opt(int({ min: 1, max: 200 })) }), arr(AuditView)),
		/** Stops the task's agent and marks it `cancelled`. */
		cancel: method(obj({ taskId: str({ min: 1, max: 100 }) }), obj({ status: str() })),
		/** Puts a dead-lettered (or failed) callback back to `pending`, attempts reset. */
		redeliver: method(obj({ taskId: str({ min: 1, max: 100 }) }), obj({ notify: str() })),
	},
});
