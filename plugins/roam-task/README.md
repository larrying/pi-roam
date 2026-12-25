# Roam Tasks

External HTTP API for Pi Roam: other systems submit *tasks* (development tasks); the plugin creates a session in the configured workspace and sends the prompt to the session's agent through the sessions plugin's `SessionControl` (server-only). It keeps one row per task in its own table so status reads are stable and `(workspace, source, requestId)` is idempotent.

## What it adds

- Routes under `/x/roam.task`:
  - `POST /v1/tasks` — create a task: `{ prompt, title?, source?, requestId? }`; answers `202` (or `200` with `duplicate: true` for an already-seen `(workspace, source, requestId)`). Before creating a new task row, the target model is preflighted: a missing model answers `409 {"error":"model not configured",...}` and an unavailable model answers `409 {"error":"model not offered",...}` without creating a row or consuming the idempotency key.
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
- Requires the built-in `pi.sessions`, `pi.harness`, and `pi.coding` plugins.

All routes are public (`crossSite: true`) and the plugin authenticates callers itself: compare `Authorization: Bearer <key>` (or `X-API-Key`) in constant time against the keys configured in the environment. A key is bound to one target workspace and an optional model; a task is visible only to keys naming the same workspace.

## Configuration (environment, read when the plugin loads)

- `PI_ROAM_TASK_KEYS`: JSON array of `{ "name": string, "key": string (>=8), "workspace": <workspace id> | "auto", "model"?: { "provider", "model", "thinking"? }, "callbackUrl"?: "https://...", "requestsPerMinute"?: number }`. Entries with malformed fields, duplicate names/secrets, or invalid `thinking` (must be `off|minimal|low|medium|high|xhigh|max`) are skipped with a warning. A `workspace` of `"auto"` (or the old example placeholder `REPLACE_WITH_PROJECT_WORKSPACE_ID`) is resolved lazily: on first use the plugin creates/reuses a default Project **Tasks** (folder `/workspace`, owner as person) with `makeWorkspace(things, Project, ...)`, then persists its id (mode 0600) to `$PI_DATA_DIR/roam-task-workspace` (default `/data/pi/roam-task-workspace`). If that Project is archived/deleted later, the next request creates a new one (or you can edit/remove the file to reset). `model` is optional; omit it to use the Project's Session defaults. When `model` is set, auto-created Project **Tasks** stores it in the Project's Session defaults. Before inserting a new task row, the plugin preflights `key.model ?? nearestDefaults(workspace).model` against `SessionModels({ workspace, agents: "new" })` + `listOffers`: a null model answers `409 model not configured`, an offered/configured mismatch answers `409 model not offered` (both include `message` and `workspace`, and neither creates a task row; retrying the same `requestId` after fixing the model works). `provider` is Pi's provider id (as stored by the UI model picker), not a display name.
- Or single caller: `PI_ROAM_TASK_KEY` + `PI_ROAM_TASK_WORKSPACE` (+ optional `PI_ROAM_TASK_NAME`, `PI_ROAM_TASK_MODEL`, `PI_ROAM_TASK_CALLBACK_URL`); workspace may also be `"auto"`; `PI_ROAM_TASK_MODEL` has the same optional JSON model semantics as a key's `model`.
- Example placeholders (`REPLACE_WITH_RANDOM_API_KEY`, `REPLACE_WITH_PROJECT_WORKSPACE_ID`) are never accepted as real secrets/workspace ids: the container entrypoint replaces them automatically. With `PI_ROAM_TASK_AUTO=0` and no valid key configured, the API answers 401 to all callers.
- Deployment note: in this repository's Docker image, `scripts/entrypoint.sh` generates and persists a random key at `/data/pi/task-api-key` (0600) when no key is configured, exports `PI_ROAM_TASK_KEYS` with `workspace:"auto"`, and derives the host/public-host defaults; running the plugin directly in another Pi requires configuring keys yourself (the plugin itself never writes secrets from env).
- `PI_ROAM_TASK_POLL_MS`: background loop period (default 2000, 250..60000).
- `PI_ROAM_TASK_MAX_ACTIVE`: global concurrency limit of dispatched sessions (default 4; 0 = unlimited); extra tasks wait as `queued`.
- `PI_ROAM_TASK_STRUCTURED`: `on` (default) appends the commit/branch + JSON block instructions to the sent prompt; `off` sends the raw prompt.
- `PI_ROAM_TASK_CALLBACK_BACKOFF_MS`: first callback retry backoff in ms (default 5000; doubles per attempt, capped at 300000).
- `PI_ROAM_TASK_RATE_PER_MINUTE`: per-key request limit on `POST /v1/tasks` (default 0 = unlimited); key entry's optional `requestsPerMinute` overrides it. In-memory sliding window (reset on reload/restart); answers `429` with `Retry-After`.
- `PI_ROAM_TASK_MAX_PENDING`: cap on in-flight tasks (`queued`+`submitted`+`running`, default 0 = unlimited, max 500); `POST /v1/tasks` answers `429 {"error":"too many pending tasks"}` when reached.
- `PI_ROAM_TASK_IDLE_FAIL_MS`: how long a dispatched task may sit in its session with state `idle` and no final answer before it is marked `failed` (default `10000` ms; `0` disables). This releases the concurrency slot when a model request/agent run ends without a final assistant answer.
- `PI_PUBLIC_HOST`: comma-separated host names admitted besides loopback (for example behind a reverse proxy); needed by the v1.11.0 compatibility path, while newer checkouts also accept `--public-host`.
- `GET /v1/tasks` accepts `notify=failed` (dead letters) besides `limit`/`source`/`status`.

Environment is read when the plugin loads: restart the server or re-apply the plugin to pick up changes. The auto workspace cache is in-memory per plugin load; the persistent mapping lives in `$PI_DATA_DIR/roam-task-workspace`.

Changing the environment needs a Pi restart (or re-applying the plugin): a reload reads it again.

## Security rules of thumb

- Public routes: always run behind TLS and network ACLs; rotate keys; do not expose without `PI_PUBLIC_HOST`/Public address configured for the proxy host.
- A task is executed by the session's agent with the coding tools on the session's machine/folder: untrusted prompts are untrusted code execution. Prefer one project (and folder) per calling system, limit coding tools per project, or place work on a dedicated SSH host / separate Pi.
- `author` is always `{ kind: "plugin", plugin: "roam.task", name: <source> }`: server code trusted the authenticated key, never the request body's claimed user.

## Development

Copy this folder into a Pi's plugin root (e.g. `~/.config/pi/server/<name>/plugins/roam-task/` or `<dir>/plugins/roam-task/`), or install it as a source. In another repository with Node >= 26.15.1 and `@earendil-works/pi-roam` installed: `npm run check`.
