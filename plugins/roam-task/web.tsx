// The task plugin's web facet: the owner's Tasks app (the task board) listing tasks submitted through the
// API with status/dead-letter filters, opening their sessions in Coding, cancelling, redelivering dead-lettered
// callbacks and showing an answer with its audit events.

import { Button, Container, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import {
	type AppProps,
	appView,
	ErrorLine,
	LanIcon,
	NotAvailable,
	useAction,
	useHeld,
	useLinks,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useRef, useState } from "react";
import { type AuditView, TaskApp, TaskBoard, type TaskView } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	appView(self, {
		id: TaskApp,
		title: messages.message("app"),
		icon: LanIcon,
		component: TaskBoardView,
	});
	self.contribute(Translations, messages.translations);
});

/** The board's filter buttons: key (`""` all, `status:<s>`, `notify:<n>`) and its message key. */
const FILTERS = [
	["", "all"],
	["status:queued", "statusQueued"],
	["status:submitted", "statusSubmitted"],
	["status:running", "statusRunning"],
	["status:done", "statusDone"],
	["status:failed", "statusFailed"],
	["status:cancelled", "statusCancelled"],
	["notify:failed", "deadLetters"],
] as const;

/** The Tasks app: the owner's board of tasks. */
export function TaskBoardView(_props: AppProps<undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(TaskBoard, {}, []);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction(held?.plain);
	const links = useLinks();
	const [tasks, setTasks] = useState<readonly TaskView[] | undefined>(undefined);
	const [loadError, setLoadError] = useState<string | undefined>(undefined);
	const [filter, setFilter] = useState("");
	const [tick, setTick] = useState(0);
	const [expanded, setExpanded] = useState<string | undefined>(undefined);
	const [events, setEvents] = useState<{ readonly taskId: string; readonly rows: readonly AuditView[] } | undefined>(
		undefined,
	);
	const [busy, setBusy] = useState<string | undefined>(undefined);
	const eventRequest = useRef(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` restarts the poll when Refresh is pressed.
	useEffect(() => {
		if (held === undefined) return;
		const status = filter.startsWith("status:") ? filter.slice("status:".length) : undefined;
		const notify = filter.startsWith("notify:") ? filter.slice("notify:".length) : undefined;
		let stopped = false;
		const load = async () => {
			const answer = await action.overlap((ctx) =>
				held.plain.list(
					{
						limit: 200,
						...(status === undefined ? {} : { status }),
						...(notify === undefined ? {} : { notify }),
					},
					ctx,
				),
			);
			if (stopped) return;
			if (answer.kind === "done") {
				setTasks(answer.value);
				setLoadError(undefined);
			} else {
				setLoadError(answer.error);
			}
		};
		void load();
		const timer = window.setInterval(() => {
			void load();
		}, 3000);
		return () => {
			stopped = true;
			window.clearInterval(timer);
		};
	}, [action, held, tick, filter]);

	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (hold.kind === "unavailable") return <NotAvailable />;

	const word = (status: string): string => {
		switch (status) {
			case "queued":
				return t("statusQueued");
			case "submitted":
				return t("statusSubmitted");
			case "running":
				return t("statusRunning");
			case "done":
				return t("statusDone");
			case "failed":
				return t("statusFailed");
			case "cancelled":
				return t("statusCancelled");
			case "creating":
				return t("statusCreating");
			default:
				return status;
		}
	};

	const toggleDetails = async (task: TaskView) => {
		if (expanded === task.id) {
			eventRequest.current++;
			setExpanded(undefined);
			setEvents(undefined);
			return;
		}
		const request = ++eventRequest.current;
		setExpanded(task.id);
		setEvents(undefined);
		if (held === undefined) return;
		const answer = await action.overlap((ctx) => held.plain.events({ taskId: task.id, limit: 50 }, ctx));
		if (request !== eventRequest.current) return;
		if (answer.kind === "done") {
			setEvents({ taskId: task.id, rows: answer.value });
			setLoadError(undefined);
		} else {
			setLoadError(answer.error);
		}
	};

	const cancelTask = async (task: TaskView) => {
		if (held === undefined) return;
		setBusy(task.id);
		const answer = await action.overlap((ctx) => held.plain.cancel({ taskId: task.id }, ctx));
		if (answer.kind === "failed") setLoadError(answer.error);
		setBusy(undefined);
		setTick((n) => n + 1);
	};

	const redeliverTask = async (task: TaskView) => {
		if (held === undefined) return;
		setBusy(`redeliver:${task.id}`);
		const answer = await action.overlap((ctx) => held.plain.redeliver({ taskId: task.id }, ctx));
		if (answer.kind === "failed") setLoadError(answer.error);
		setBusy(undefined);
		setTick((n) => n + 1);
	};

	return (
		<Container>
			<Stack gap="medium">
				<Text>{t("app")}</Text>
				<Text>{t("lead")}</Text>
				{loadError === undefined ? null : <ErrorLine text={loadError} />}
				<Stack direction="row" gap="small">
					<Button hierarchy="secondary" onClick={() => setTick((n) => n + 1)}>
						{t("refresh")}
					</Button>
				</Stack>
				<Stack direction="row" gap="small">
					{FILTERS.map(([key, label]) => (
						<Button key={key} hierarchy={filter === key ? "primary" : "tertiary"} onClick={() => setFilter(key)}>
							{t(label)}
						</Button>
					))}
				</Stack>
				{held === undefined || tasks === undefined ? (
					<Text>{t("loading")}</Text>
				) : tasks.length === 0 ? (
					<Text>{t("empty")}</Text>
				) : (
					tasks.map((task) => (
						<Stack key={task.id} gap="small">
							<Text>{`${task.title} · ${task.source} · ${word(task.status)}`}</Text>
							<Text>{task.id}</Text>
							{task.error === null || task.error === "" ? null : <ErrorLine text={task.error} />}
							{task.notify === null ? null : (
								<Text>{`${t("callback")}: ${task.notify} (${task.notifyAttempts})`}</Text>
							)}
							{task.notifyError === null || task.notifyError === "" ? null : (
								<Stack gap="small">
									<Text>{t("callbackFailed")}</Text>
									<ErrorLine text={task.notifyError} />
								</Stack>
							)}
							{task.result === null || task.result === undefined ? null : (
								<Stack gap="small">
									{task.result.branch === undefined || task.result.branch === "" ? null : (
										<Text>{`${t("branch")}: ${task.result.branch}`}</Text>
									)}
									{task.result.commit === undefined || task.result.commit === "" ? null : (
										<Text>{`${t("commit")}: ${task.result.commit}`}</Text>
									)}
									{task.result.mrUrl === undefined || task.result.mrUrl === "" ? null : (
										<Text>{`${t("mrUrl")}: ${task.result.mrUrl}`}</Text>
									)}
									{task.result.changedFiles === undefined || task.result.changedFiles.length === 0 ? null : (
										<Text>{`${t("changedFiles")}: ${task.result.changedFiles.join(", ")}`}</Text>
									)}
								</Stack>
							)}
							<Stack direction="row" gap="small">
								{task.session === null ? null : (
									<a
										href={links.href(
											{ kind: "workspace", workspace: task.session as WorkspaceId },
											{ kind: "app", app: CodingApp },
										)}
									>
										{t("openSession")}
									</a>
								)}
								<Button hierarchy="tertiary" onClick={() => void toggleDetails(task)}>
									{expanded === task.id ? t("hideDetails") : t("details")}
								</Button>
								{task.status === "submitted" || task.status === "running" || task.status === "queued" ? (
									<Button
										hierarchy="secondary"
										disabled={busy === task.id}
										onClick={() => void cancelTask(task)}
									>
										{busy === task.id ? t("cancelling") : t("cancel")}
									</Button>
								) : null}
								{task.notify === "failed" ? (
									<Button
										hierarchy="secondary"
										disabled={busy === `redeliver:${task.id}`}
										onClick={() => void redeliverTask(task)}
									>
										{busy === `redeliver:${task.id}` ? t("redelivering") : t("redeliver")}
									</Button>
								) : null}
							</Stack>
							{expanded === task.id ? (
								<Stack gap="small">
									{task.answer === null || task.answer === "" ? null : (
										<Stack gap="small">
											<Text>{t("answer")}</Text>
											<Text>{task.answer}</Text>
										</Stack>
									)}
									{events?.taskId === task.id ? (
										events.rows.length === 0 ? (
											<Text>{t("noEvents")}</Text>
										) : (
											events.rows.map((row) => <Text key={row.id}>{`${row.event} · ${row.detail}`}</Text>)
										)
									) : (
										<Text>{t("loading")}</Text>
									)}
								</Stack>
							) : null}
						</Stack>
					))
				)}
			</Stack>
		</Container>
	);
}
