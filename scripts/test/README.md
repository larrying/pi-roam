# Review / API test suite

These scripts are test-only (the production image does not contain them). They were used to review the
`roam.task` plugin against a real Pi Roam container through HTTP.

## Files

- `mock-services.mjs`: combined mock webhook receiver and OpenAI-compatible LLM endpoint on port `19090`.
  - `GET /_events`, `GET /_llm`, `POST /_reset`, `POST /_mode`
  - prompt markers: `[SLOW]` (4s), `[SLOWLONG]` (12s), `[PLAIN]`, `[BADJSON]`, `[TWO]`, `[HUGE]`, `[FAIL]` (401)
- `setup-helper/`: temporary Pi Roam plugin copied only into the test data volume (`plugins/test-setup`) to create
  Project workspaces and report the test provider id. Never copy it into the production image.
- `api-test.mjs`: full public API suite (auth, validation, idempotency, queue/limits, callbacks, dead letters,
  timeouts, cancellation races, structured results, workspace isolation, events).
- `config-test.mjs single`: single-key mode (`PI_ROAM_TASK_KEY` / `WORKSPACE` / `NAME` / `CALLBACK_URL`),
  `PI_ROAM_TASK_STRUCTURED=off`, `PI_ROAM_TASK_MAX_ACTIVE=0`.
- `config-scenarios.mjs <scenario>`: invalid/edge config modes (`dup`, `maxactive` whitespace, `idlefailws`,
  `idlefail0`, `badmodel`, `short`, `wskey`, `singlebadcb`, `singlebadmodel`).
- `race-test.mjs`: Host admission, concurrent GET+cancel audits, worker-kill recovery.
- `restart-test.mjs`: starts a slow task + queued task, `docker restart` with the same data volume, verifies
  rows/idempotency/audit/callback and queued task dispatch survive.
- `compat-test.mjs`: v1.11.0 listen-host patch/no-op fixture tests plus live container patch/owner-link checks.
- `container-checks.mjs`: `/home/pi/.config/pi` named-volume ownership/writability and plugin-overwrite restart checks.
- `fixtures/models.json`: test OpenAI-compatible provider config for the mock LLM.
- `run-review.sh`: end-to-end runner (builds image from `PI_SOURCE_TAR` if `REBUILD=1`/missing, starts mock+setup
  containers, creates two test Projects, runs every suite/config scenario/static check, writes logs to
  `docs/review-results/`).

## Run

```sh
# from repo root; PI_SOURCE_TAR defaults to the legacy path /home/cyl/pi-1.11.0.tar.gz (override for your build source)
REBUILD=1 PI_SOURCE_TAR=/path/to/pi-1.11.0.tar.gz scripts/test/run-review.sh
```

Results/logs are stored under `docs/review-results/`. The runner cleans containers/network/volumes but leaves the
`pi-roam-review:latest` image for inspection. Individual scripts can also be run against a manually started
container with the same env/ports (`127.0.0.1:18799`, mock at `127.0.0.1:19090`/`callback:19090`, projects in
`/tmp/review-projects.json`).
