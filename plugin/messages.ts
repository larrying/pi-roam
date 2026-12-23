// The task's texts people read in the Tasks app.

import { taskPlugin } from "./plugin.ts";

export const messages = taskPlugin.messages({
	en: {
		app: "Tasks",
		lead: "Tasks sent to this Pi through the task API. They refresh every few seconds.",
		empty: "No tasks match. Call POST /x/roam.task/v1/tasks to send one.",
		refresh: "Refresh",
		loading: "Loading…",
		all: "All",
		deadLetters: "Dead letters",
		openSession: "Open session",
		cancel: "Cancel",
		cancelling: "Cancelling…",
		redeliver: "Redeliver callback",
		redelivering: "Redelivering…",
		details: "Details",
		hideDetails: "Hide details",
		noEvents: "No events recorded.",
		answer: "Answer",
		callback: "Callback",
		callbackFailed: "Last callback error",
		branch: "Branch",
		commit: "Commit",
		mrUrl: "Merge request",
		changedFiles: "Changed files",
		statusCreating: "Creating",
		statusQueued: "Queued",
		statusSubmitted: "Submitted",
		statusRunning: "Running",
		statusDone: "Done",
		statusFailed: "Failed",
		statusCancelled: "Cancelled",
	},
});
