# Roam Tasks

External HTTP API for Pi Roam: other systems submit *tasks* (development tasks); the plugin creates a session in the configured workspace and sends the prompt to the session's agent through the sessions plugin's `SessionControl` (server-only). It keeps one row per task in its own table so status reads are stable and `(source, requestId)` is idempotent.

## What it adds

- Routes under `/x/roam.task`:
  - `POST /v1/tasks` — create a task: `{ prompt, title?, source?, requestId? }`; answers `202` (or `200` with `duplicate: true` for an already-seen `(source, requestId)`).
  - `GET /v1/tasks` — the workspace's tasks, newest first: `?limit=20&source=&status=`.
  - `GET /v1/tasks/:id` — the task row plus live state from `SessionControl.answer`: `status`, `state`, `answer`, `result`, `error`, `session`.
  - `POST /v1/tasks/:id/cancel` — stop the session's agent (if any) and mark the task `cancelled`.
  - `GET /v1/tasks/:id/events` — the task's audit events (`?limit=50`).
  - `POST /v1/tasks/:id/redeliver` — reset a terminal task's callback (dead letter recovery) to `pending`.
  - `GET /v1/health` — `{ ok, plugin, version }` (no auth).
- Background loop (`self.onLive`, period `PI_ROAM_TASK_POLL_MS`, default 2000ms): refreshes active tasks, delivers due callbacks with exponential backoff (5s/10s/20s/40s, dead-letter after 5 attempts) and dispatches queued tasks FIFO while under `PI_ROAM_TASK_MAX_ACTIVE` (default 4; 0 = unlimited).
- Structured results: by default (`PI_ROAM_TASK_STRUCTURED=on`) the prompt sent to the agent ends with instructions to commit on a new git branch and end the reply with a fenced JSON block; the task parses the last such block into `result` (`branch`, `commit`, `summary`, `changedFiles`, `mrUrl`).
- Audit events in table `roam.task.audits` (created/queued/dispatched/running/done/failed/cancelled/callback.*).
- The owner-only **Tasks** app (`roam.task.app`, web facet `web.tsx` + `TaskBoard` remote, admitted by `admitOwner`): lists tasks, opens sessions in Coding, cancels, redelivers callbacks and shows audit events.
- The table `roam.task.tasks` and the local store `roam.task.task-store`.
- Requires the built-in `pi.sessions` and `pi.harness` plugins.

All routes are public (`crossSite: true`) and the plugin authenticates callers itself: compare `Authorization: Bearer <key>` (or `X-API-Key`) in constant time against the keys configured in the environment. A key is bound to one target workspace and an optional model; a task is visible only to keys naming the same workspace.

## Configuration (environment, read when the plugin loads)

- `PI_ROAM_TASK_KEYS`: JSON array of `{ "name": string, "key": string (>=8), "workspace": <workspace id>, "model"?: { "provider", "model", "thinking"? }, "callbackUrl"?: "https://...", "requestsPerMinute"?: number }`.
- Or single caller: `PI_ROAM_TASK_KEY` + `PI_ROAM_TASK_WORKSPACE` (+ optional `PI_ROAM_TASK_NAME`, `PI_ROAM_TASK_MODEL`, `PI_ROAM_TASK_CALLBACK_URL`).
- `PI_ROAM_TASK_POLL_MS`: background loop period (default 2000, 250..60000).
- `PI_ROAM_TASK_MAX_ACTIVE`: global concurrency limit of dispatched sessions (default 4; 0 = unlimited); extra tasks wait as `queued`.
- `PI_ROAM_TASK_STRUCTURED`: `on` (default) appends the commit/branch + JSON block instructions to the sent prompt; `off` sends the raw prompt.
- `PI_ROAM_TASK_CALLBACK_BACKOFF_MS`: first callback retry backoff in ms (default 5000; doubles per attempt, capped at 300000).
- `PI_ROAM_TASK_RATE_PER_MINUTE`: per-key request limit on `POST /v1/tasks` (default 0 = unlimited); key entry's optional `requestsPerMinute` overrides it. In-memory sliding window (reset on reload/restart); answers `429` with `Retry-After`.
- `PI_ROAM_TASK_MAX_PENDING`: cap on in-flight tasks (`queued`+`submitted`+`running`, default 0 = unlimited, max 500); `POST /v1/tasks` answers `429 {"error":"too many pending tasks"}` when reached.
- `GET /v1/tasks` accepts `notify=failed` (dead letters) besides `limit`/`source`/`status`.

Environment is read when the plugin loads: restart the server or re-apply the plugin to pick up changes.

Changing the environment needs a Pi restart (or re-applying the plugin): a reload reads it again.

## Security rules of thumb

- Public routes: always run behind TLS and network ACLs; rotate keys; do not expose without `PI_PUBLIC_HOST`/Public address configured for the proxy host.
- A task is executed by the session's agent with the coding tools on the session's machine/folder: untrusted prompts are untrusted code execution. Prefer one project (and folder) per calling system, limit coding tools per project, or place work on a dedicated SSH host / separate Pi.
- `author` is always `{ kind: "plugin", plugin: "roam.task", name: <source> }`: server code trusted the authenticated key, never the request body's claimed user.

## Development

Copy this folder into a Pi's plugin root (e.g. `~/.config/pi/server/<name>/plugins/roam-task/` or `<dir>/plugins/roam-task/`), or install it as a source. In another repository with Node >= 26.15.1 and `@earendil-works/pi-roam` installed: `npm run check`.
