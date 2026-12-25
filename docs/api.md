# 对外 API 文档（roam.task v1）

- Base URL：`https://<host>:8799/x/roam.task`（远程访问必须 HTTPS；`http://<host>/` 会 308 跳到 HTTPS。Host 需在 Pi 的允许列表里，默认部署由 `PI_ROAM_TASK_HOST` 自动派生）
- 认证：除 `/v1/health` 外，所有请求必须带 `Authorization: Bearer <api-key>` 或 `X-API-Key: <api-key>`
- 每个 API key 绑定一个目标 **workspace**（通常是 Pi Roam 的一个 Project，`pi.coding.project`）和可选的默认 `model`、回调 `callbackUrl`；`workspace: "auto"` 首次使用时创建/复用默认 Project **Tasks**，key 的 `model` 会写入其 Session defaults
- 请求与响应均为 JSON（UTF-8）
- 一个任务对应 Pi Roam 里在目标 workspace 下创建的一个 session；`session` id 可在 Roam UI 的 Coding app 打开看完整 transcript / 改动 / 终端

## 任务状态（status）

| status | 含义 |
| --- | --- |
| `queued` | 等待并发空位（`PI_ROAM_TASK_MAX_ACTIVE` 已满），尚无会话；有空位时后台按创建时间 FIFO 自动派发 |
| `submitted` | 会话已创建、任务已投递给 agent；等待 worker 开始/产出 |
| `running` | agent 正在运行（来自 `SessionControl.answer` 的 `working`） |
| `done` | 读到最终回答（`answer` 非空；如回答含结构化 JSON 则解析到 `result`） |
| `failed` | 派发/创建会话失败，或 agent 运行结束但一直没有最终回答（`PI_ROAM_TASK_IDLE_FAIL_MS`，`error` 有原因）；用户取消是 `cancelled` |
| `cancelled` | 已调用 cancel 停止（或在队列中直接取消） |

## 结构化结果（result）

默认（`PI_ROAM_TASK_STRUCTURED=on`）发给 agent 的任务文本末尾会附上一段“交付指示”（不改变保存的 `prompt` 字段）：

1. 在新 git 分支上工作并提交全部改动；
2. 最终回复以一个 ```json 代码块结尾：
```json
{"branch":"<branch name>","commit":"<commit sha>","summary":"<one sentence>","changedFiles":["<path>"],"mrUrl":"<merge request URL if you opened one, else empty string>"}
```

服务解析**最后一个**可解析的 fenced ```json 代码块，提炼出（所有字段可选）：

```ts
result: {
  branch?: string;
  commit?: string;
  summary?: string;
  changedFiles?: string[];
  mrUrl?: string;
} | null
```

没有该代码块或解析为空 => `result: null`（`answer` 仍然保留原文）。`result` 会同时出现在 `GET /v1/tasks/:id`、列表、回调 payload 和 Roam 的 Tasks 页面里。

## 单个任务视图（task view）

所有返回任务的接口（创建/查询/列表/回调）都使用该视图：

| 字段 | 说明 |
| --- | --- |
| `id` | 任务 id（uuidv7） |
| `source` | 来源系统名（`source` 字段或 key 的 `name`） |
| `title` | 会话名 |
| `status` | 见上表 |
| `session` | Pi Roam session（会话 workspace）id；未派发/失败前为 `null` |
| `answer` | agent 最终回答文本；尚未完成为 `null` |
| `error` | 失败/不可用原因；无则 `null` |
| `result` | 结构化结果对象或 `null`（见上） |
| `callbackUrl` | 该 key 配置的回调地址；未配置为 `null` |
| `notify` | 回调状态：`pending` / `sent` / `failed`（死信）；未配置为 `null` |
| `notifyAttempts` | 已尝试的回调投递次数（0..5） |
| `notifyError` | 最近一次回调失败原因；无则 `null` |
| `nextNotifyAt` | 下一次回调重试时间（毫秒）；未在等待重试为 `null` |
| `createdAt` / `updatedAt` | 毫秒时间戳 |

## POST /v1/tasks — 提交开发任务

请求体：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 任务描述（≤ 20000 字符），交给 agent（末尾会附结构化指示，见上） |
| `title` | string | 否 | 会话名，≤ 120 字符；缺省取 `prompt` 第一行前 80 字符 |
| `source` | string | 否 | 调用方/来源系统名，≤ 200 字符；缺省为该 API key 的 `name`，显示在 agent 看到的发送者信息中 |
| `requestId` | string | 否 | 幂等键，≤ 200 字符；同一 `(workspace, source, requestId)` 重复提交只创建一次；缺省自动生成 |

响应：
- `202 Accepted`：新任务已排队或已派发（看响应里的 `status` 是 `queued` 还是 `submitted`）
- `200 OK`：幂等命中（同一 workspace 内的 `source + requestId`），返回已有记录并带 `"duplicate": true`
- `409 Conflict`：模型预检失败，**不创建任务行**、不消耗幂等键：`{"error":"model not configured","message":"...","workspace":"..."}`（Project 没有默认模型且 key 未配置 model）或 `{"error":"model not offered","message":"...","workspace":"..."}`（配置的 provider/model 未在该 workspace 提供）；修正模型/key 配置后用同一 `requestId` 重试即可
- `500`：派发失败（如 workspace/文件夹配置错误；模型问题已提前返回 409，不会落任务），返回已落库的视图（`status: "failed"`、`error`）
- `400`：body 不合法；`401`：未授权
- `429`：触发限制——该 key 超过每分钟请求上限（响应头 `Retry-After: <秒>`，body `{"error":"rate limit exceeded","retryAfterSeconds":N}`）；或在途任务达到 `PI_ROAM_TASK_MAX_PENDING`（body `{"error":"too many pending tasks","limit":N}`）

说明：
- 返回体就是单个任务视图（见上）。
- 新建任务前先解析 workspace（`auto` 会先创建/复用 Project **Tasks**；key 有 `model` 时创建 Project 会写入其 Session defaults）并预检模型（`key.model ?? nearestDefaults(workspace).model` 必须存在且在 `SessionModels({ workspace, agents: "new" })` 中可用）；预检失败返回 409，不生成任务记录。
- 创建成功后立刻尝试派发；若并发已满则 `status: "queued"`，之后由后台循环自动派发，无需再调用。
- 同一 `(workspace, source, requestId)` 的重复请求不会重复构建会话或重复投递；幂等作用域限制在 key 绑定的 workspace 内，不会返回其他 workspace 的任务。

## GET /v1/tasks — 列出任务

查询参数（都可选）：`limit`（1..100，默认 20）、`source`、`status`、`notify`（`pending`/`sent`/`failed`；`notify=failed` 即死信列表）。

返回 `200 {"tasks": [视图...], "count": N}`，按创建时间倒序，仅限当前 key 绑定的 workspace（先取最新 100 条再过滤/截断）。

## GET /v1/tasks/:id — 查询状态与结果

会实时询问该会话 worker（`SessionControl.answer`，最多看最新 10 个条目）并回写状态/answer/result。返回单个任务视图 + `state` 字段：

- `state`: `working` / `idle` / `null`（会话尚未运行/worker 不可用/已终态）

错误：`401`、`404`（不存在或属于其他 workspace 的 key，不泄露存在性）。

## POST /v1/tasks/:id/cancel — 取消

对进行中的会话调用 `SessionControl.stop`，标记 `cancelled`（排队中的任务直接取消，不创建会话）。已完成/失败/已取消的直接返回当前状态。

返回 `200 {"id": "...", "status": "cancelled" | "done" | "failed", "stopped": true|false}`。错误：`401`、`404`。

## GET /v1/tasks/:id/events — 审计事件

查询参数：`limit`（1..200，默认 50）。

返回 `200 {"events": [{"id","at","event","detail"}...]}`，按时间倒序。`event` 取值包括：

- `task.created`、`task.queued`、`task.dispatched`、`task.running`、`task.done`、`task.failed`、`task.cancelled`
- `callback.delivered`、`callback.failed`、`callback.dead`、`callback.retry`

错误：`400`（`limit` 不合法）、`401`、`404`。

## POST /v1/tasks/:id/redeliver — 重投回调（死信恢复）

把终态任务的回调重置为 `notify: "pending"`、`notifyAttempts: 0`、`notifyError: null`、`nextNotifyAt: null`，由后台循环立即重投，并记录审计 `callback.retry`。

返回 `200 {"id": "...", "notify": "pending"}`。
错误：`400`（该 key 未配置 `callbackUrl`；`409` 任务尚未终态）、`401`、`404`。

## 回调 webhook

API key 配置了 `callbackUrl` 时，后台循环（`PI_ROAM_TASK_POLL_MS`，默认 2000ms）在任务变为终态（`done` / `failed` / `cancelled`）后向该地址 POST：

```http
POST <callbackUrl>
Content-Type: application/json
User-Agent: pi-roam/0.4.0
X-Roam-Task-Id: <task id>
X-Roam-Task-Event: task.done | task.failed | task.cancelled
X-Roam-Task-Attempt: <1..5>
X-Roam-Task-Signature: sha256=<hex(hmac-sha256(apiKey, rawBody))>
```

```json
{
  "id": "...",
  "event": "task.done",
  "source": "crm",
  "title": "修复登录页",
  "status": "done",
  "session": "...",
  "answer": "...",
  "error": null,
  "result": {"branch":"roam/...","commit":"...","summary":"...","changedFiles":["..."],"mrUrl":""},
  "updatedAt": 1798000000000
}
```

- 验签：用该任务所属 API key 的密钥，对**原始请求体**算 HMAC-SHA256，常量时间比较 `X-Roam-Task-Signature` 的 `sha256=` 后十六进制。
- 只有 2xx 算成功；非 2xx、超时（5s）或网络错误会重试，最多 **5** 次，指数退避：失败后分别等 **5s、10s、20s、40s** 再试（加上轮询周期）。
- 第 5 次失败后 `notify` 变为 `failed`（死信），`notifyError` 记录最后原因；可通过 `POST /v1/tasks/:id/redeliver`、`GET /v1/tasks?notify=failed` 查询，或在 Roam 的 Tasks 页面（Dead letters 筛选 + Redeliver callback 按钮）重投。退避首值可用 `PI_ROAM_TASK_CALLBACK_BACKOFF_MS` 调整（默认 5000ms）。
- 语义为 **at-least-once**：请按 `X-Roam-Task-Id` 幂等去重。同一任务重试的 body 相同。
- 若 key 被从配置中移除/改名，投递会失败并记 `notifyError`；恢复同名 key 或配置后用 redeliver。
- 回调地址只在服务端 env 配置（不由请求体指定），避免请求方让 Pi 服务器访问任意内网地址。

Node 验签示例：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(apiKey, rawBody, header) {
  const expected = `sha256=${createHmac("sha256", apiKey).update(rawBody).digest("hex")}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

## GET /v1/health — 健康检查

无需认证：`200 {"ok":true,"plugin":"roam.task","version":"0.4.0"}`。

## 限流与配额

- **每 key 限流**：`PI_ROAM_TASK_RATE_PER_MINUTE`（默认 0 = 不限）为每个 API key 的 `POST /v1/tasks` 设置每分钟请求上限；key 配置里的 `requestsPerMinute` 可单独覆盖。使用内存滑动窗口（1 分钟），超限返回 `429` + `Retry-After`。插件重载或服务重启后计数清零。
- **在途上限**：`PI_ROAM_TASK_MAX_PENDING`（默认 0 = 不限）限制 `queued + submitted + running` 的任务总数，达到后新提交返回 `429`；幂等重放（同一 workspace 内已存在的 `source + requestId`）不占新名额、仍返回 `200 duplicate`。
- 这两项与并发上限 `PI_ROAM_TASK_MAX_ACTIVE` 相互独立。

## 并发与排队

- `PI_ROAM_TASK_MAX_ACTIVE`（默认 4，0 = 不限）：全局正在运行（`submitted` + `running`）的任务上限；达到上限时新任务进入 `queued`，由后台循环在有空位时按创建时间先进先出派发。
- 派发是串行决策的（不会因并发请求超卖名额）；取消/失败/完成会释放名额。
- 每个运行中的任务占用一个 session worker 进程，注意容器内存/CPU。
- 派发后如果 agent 运行结束却一直没有最终回答（例如模型请求失败），会话状态会变成 `idle`；任务超过 `PI_ROAM_TASK_IDLE_FAIL_MS`（默认 10 秒）后会标记 `failed` 并释放并发槽位，避免永远占位。

## curl 示例

```sh
BASE=https://<host>:8799/x/roam.task
KEY=<你的API key>   # 首次启动日志 auto-generated task API key、/data/pi/task-api-key，或 .env 中 PI_ROAM_TASK_KEYS[].key

# 提交（幂等键 crm-001）
curl -sS -X POST "$BASE/v1/tasks" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"prompt":"读 README，把构建脚本从 npm 换成 pnpm，并更新 CI","requestId":"crm-001","source":"crm"}'

# 列表（按状态过滤）
curl -sS "$BASE/v1/tasks?limit=10&status=done" -H "X-API-Key: $KEY"

# 查询单个（含 answer/result/state）
curl -sS "$BASE/v1/tasks/<id>" -H "X-API-Key: $KEY"

# 审计事件
curl -sS "$BASE/v1/tasks/<id>/events" -H "X-API-Key: $KEY"

# 取消
curl -sS -X POST "$BASE/v1/tasks/<id>/cancel" -H "Authorization: Bearer $KEY"

# 重投死信回调
curl -sS -X POST "$BASE/v1/tasks/<id>/redeliver" -H "Authorization: Bearer $KEY"
```

## 暂未提供（规划）

- 游标分页/时间范围查询（当前列表先取最新 100 条）
- 每 key 持久化配额/计费、按 key 的并发上限（速率限制已支持：`PI_ROAM_TASK_RATE_PER_MINUTE` / key 的 `requestsPerMinute`）
- 请求级覆盖 workspace/model/folder
- SSE/WebSocket 事件流、指标导出（Prometheus）、独立审计查询接口（板内/单任务 events 已有）
