# pi-roam

容器化部署 [Pi Roam](https://github.com/earendil-works/pi)（`@earendil-works/pi-roam`），并对外提供一个 HTTP API：其他业务系统提交开发任务，服务在 Pi Roam 里创建会话、把任务交给 agent 执行，并可按 id 查询状态与最终回答。

- 仓库/镜像：`pi-roam`
- 内置插件：`roam.task`（API 前缀 `/x/roam.task/v1`）
- 底座：Pi Roam（experimental，当前针对 `@earendil-works/pi-roam` 1.11.0）

## 架构

```text
业务系统 ──HTTP(API key)──► 反代(Caddy/nginx, TLS) ──► Pi Roam server (容器)
                                                          │ /x/roam.task/v1/tasks
                                                          │   ├─ 鉴权（Bearer / X-API-Key）
                                                          │   ├─ 幂等（workspace + source + requestId）
                                                          │   ├─ makeWorkspace(SessionWorkspace)  ← 建会话
                                                          │   └─ SessionControl.send(...)         ← 派给 agent
                                                          ▼
                                                    Session worker（agent 读写/命令/终端…）
                                                          │
                                              GET /tasks/:id → SessionControl.answer
```

API 与状态流转细节见 [docs/api.md](docs/api.md)，部署与运维见 [docs/deploy.md](docs/deploy.md)。

## 目录

```text
.
├── Dockerfile                 # 构建 Pi Roam（源码）+ task 插件镜像
├── docker-compose.yml         # pi-roam 服务 + 可选 Caddy 反代 (profile: proxy)
├── .env.example               # 环境变量样例
├── deploy/                    # Caddyfile / nginx 示例
├── scripts/entrypoint.sh      # 安装插件到 Pi 的 plugin root，前台启动 server
├── plugin/                    # Pi Roam 插件 roam.task（server facet + owner Tasks 面板）
│   ├── plugin.json / plugin.ts / package.json
│   ├── server.ts / contract.ts / web.tsx / messages.ts
│   └── README.md
├── scripts/                   # entrypoint.sh、v1.11.0 兼容补丁、API/配置回归测试脚本
├── docs/
│   ├── api.md
│   ├── deploy.md
│   └── review-report.md
└── README.md
```

## 快速开始

前置：Docker + Docker Compose；镜像构建时需要访问 GitHub/npm/crates（或把 `PI_REPO` 指到你自己的 Pi 源码镜像），不需要宿主机装 Node。

```sh
cp .env.example .env
# 编辑 .env：至少填好 PI_ROAM_TASK_KEYS（或 PI_ROAM_TASK_KEY + PI_ROAM_TASK_WORKSPACE）
docker compose up -d --build
docker compose logs -f pi-roam
```

### 1. 进入 Pi（owner 登录）

```sh
docker compose exec pi-roam pi-roam login --link --dir /data/pi
```

> 使用 `PI_REF=v1.11.0` 时该版本还没有 `login` 子命令：owner 链接会直接打印在 `docker compose logs pi-roam` 的启动日志里（`Open http://127.0.0.1:8799/_pi-roam/sign-in/owner/#...`），其余流程相同。

打开输出的 owner link，完成首次登录；在 Home/Global Settings 里：

1. **Sign in a model provider**（`+ New → Model provider`，OAuth 或 API key）——没有模型会话跑不起来；可在 Session defaults 里选新会话默认模型。
2. **创建目标 Project**（Coding → `+ New → New Project`）：填文件夹（容器内路径，例如 `/workspace/crm`，需存在）、机器（This device）、模型。该 project 自带 Session defaults（文件夹/机器/型号），它的下辖会话就在那里干活。
3. **取得 workspace id**：在 Roam 里打开该 Project，从页面地址取 workspace id；或让任意会话的 agent 调用 `pi__things__workspace__workspaces` 返回 project 的 `workspace` id；把它填到 `.env` 里对应 API key 的 `workspace`（改完 `docker compose up -d` 重启生效）。

> 需要让 agent 改的代码目录要挂进容器，例如在 `docker-compose.yml` 加 `- ./work:/workspace`（见 docs/deploy.md）。

### 2. 调用 API

```sh
curl -sS -X POST http://127.0.0.1:8799/x/roam.task/v1/tasks \
  -H "Authorization: Bearer change-me-crm-secret" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"修复登录页在 Safari 下按钮错位的问题，并跑一遍相关测试","requestId":"crm-20261223-001","source":"crm"}'
# => 202 {"id":"...","session":"...","status":"submitted","title":"...","source":"crm","createdAt":...,"updatedAt":...}

curl -sS http://127.0.0.1:8799/x/roam.task/v1/tasks/<id> \
  -H "Authorization: Bearer change-me-crm-secret"
# => 200 {"id":"...","status":"done","answer":"...","session":"...", ...}
```

经反代/域名访问时，必须把访问用的 Host 加进允许列表：容器启动参数 `--public-host <name>`（本仓库用环境变量 `PI_PUBLIC_HOST` 注入），或在 Roam UI 的 **Public address** 里维护。否则除 loopback 外的请求都返回拒绝（Roam 的 Host 准入）。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `PI_ROAM_TASK_KEYS` | JSON 数组，每个调用方一条：`{"name","key","workspace","model"?,"callbackUrl"?}`；`model` 形如 `{"provider":"anthropic","model":"claude-sonnet-4-5","thinking":"high"}`（省略 thinking 默认 `medium`）。不填 `model` 用该 project 的 Session defaults。`callbackUrl` 可选：任务进入 `done`/`failed`/`cancelled` 时插件回调用它签名的 POST |
| `PI_ROAM_TASK_KEY` | 单调用方模式的密钥（≥8 字符）；与 `PI_ROAM_TASK_WORKSPACE` 一起用 |
| `PI_ROAM_TASK_WORKSPACE` | 单调用方模式的目标 workspace id |
| `PI_ROAM_TASK_NAME` | 单调用方模式的名字，默认 `default` |
| `PI_ROAM_TASK_MODEL` | 单调用方模式的可选模型（JSON） |
| `PI_ROAM_TASK_CALLBACK_URL` | 单调用方模式的可选回调地址（http/https） |
| `PI_ROAM_TASK_POLL_MS` | 后台循环间隔毫秒，默认 `2000`（250..60000）：刷新运行中任务、投递回调、调度排队任务 |
| `PI_ROAM_TASK_MAX_ACTIVE` | 并发运行（`submitted`/`running`）会话上限，默认 `4`；`0` = 不限制；超出时新任务 `queued`，有空位自动派发 |
| `PI_ROAM_TASK_CALLBACK_BACKOFF_MS` | 回调失败后的首次退避毫秒，默认 `5000`（之后 ×2，上限 300000）；一般无需改 |
| `PI_ROAM_TASK_MAX_PENDING` | 在途任务（`queued`+`submitted`+`running`）上限，默认 `0`（不限，最大 500）；超过后 POST `/tasks` 返回 `429` |
| `PI_ROAM_TASK_IDLE_FAIL_MS` | agent 会话进入 `idle` 但没有最终回答时，任务多久后自动标记 `failed` 并释放并发槽位（默认 `10000` 毫秒；`0` = 关闭） |
| `PI_ROAM_TASK_RATE_PER_MINUTE` | 每个 API key 调 POST `/v1/tasks` 的每分钟上限，默认 `0`（不限）；key 配置里 `requestsPerMinute` 可单独覆盖 |
| `PI_ROAM_TASK_STRUCTURED` | 默认 `on`：在任务文本末尾附加“新建分支提交 + 最终回复带 ```json{branch,commit,summary,changedFiles,mrUrl}``` 结构化结果”的指示；`off` 关闭 |
| `PI_DATA_DIR` | Pi 的数据/配置目录（`--dir`），默认 `/data/pi` |
| `PI_HOST` | 监听地址，默认 `0.0.0.0` |
| `PI_PORT` | 监听端口，默认 `8799` |
| `PI_PUBLIC_HOST` | 允许经反代访问的 Host 名（可选，可多个时在 Roam UI 的 Public address 里加） |
| `PI_ROAM_TASK_PLUGIN_OVERWRITE` | 设为 `1` 时启动覆盖数据卷里的 task 插件（升级插件用） |
| `PI_REF` / `PI_REPO` / `NODE_IMAGE` | 构建参数：Pi 源码 ref / 仓库地址 / 基础镜像 |

## API 一览

基础路径：`/x/roam.task/v1`；鉴权：`Authorization: Bearer <key>` 或 `X-API-Key: <key>`（`/health` 除外）。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `POST` | `/tasks` | 创建任务（建 session + 派给 agent）；`workspace + source + requestId` 幂等 |
| `GET` | `/tasks` | 列出本 key 目标 workspace 的任务：`?limit=20&source=&status=&notify=`（`notify=failed` 即死信列表） |
| `GET` | `/tasks/:id` | 查状态与最终回答（`submitted`/`queued`/`running`/`done`/`failed`/`cancelled`） |
| `POST` | `/tasks/:id/cancel` | 停止 agent 并标记 `cancelled` |
| `GET` | `/tasks/:id/events` | 某个任务的审计事件（创建/排队/派发/完成/失败/取消/回调投递与退避/死信等） |
| `POST` | `/tasks/:id/redeliver` | 把死信或失败的 webhook 重置为 `pending` 重投（审计记录 `callback.retry`） |
| `GET` | `/health` | 存活检查（无需鉴权） |

Roam 页面里还带一个 owner 专用 **Tasks** app（`roam.task.app`）：列出任务、状态、结构化结果（分支/commit/MR 链接/改动文件）、打开对应会话、取消、重投回调、查看审计事件。

完整请求/响应字段见 [docs/api.md](docs/api.md)。

## 插件开发

`plugin/` 是一个独立的 Pi Roam 插件目录（`plugin.json` + `plugin.ts` + `server.ts`）。在装有 Node ≥ 26.15.1 的机器上：

```sh
cd plugin
npm install --ignore-scripts
npm run check      # tsc + biome + pi-roam plugin check
npm run format
```

在容器里改插件：改 `plugin/server.ts` → `docker compose build` → `PI_ROAM_TASK_PLUGIN_OVERWRITE=1 docker compose up -d`；或在运行中的 Pi 里让 agent 改 `~/.config/pi/...`/插件目录并 Apply（热重载）。

## 已知限制与路线图

- Pi Roam 自身是 experimental（1.11.0），升级可能带 API/存储变化；上线前 pin `PI_REF` 到具体 commit 并做升级验证。
- 当前 API 的“完成”以 agent 在该会话里给出最终回答为准；`answer` 是纯文本，不包含 git diff/文件列表（可用 `session` id 在 Roam UI 里看 transcript、Changes、Files、Terminals）。
- 回调 webhook 为 at-least-once（最多 5 次，失败后按 5s/10s/20s/40s 退避，之后 `notify=failed` 进入死信，可用 `POST /v1/tasks/:id/redeliver` 重投）；接收方请按 `X-Roam-Task-Id` 幂等处理。详见 docs/api.md。
- 并发上限是**全局**（单 Pi），不是每 key；排队是 FIFO（按创建时间）。每 key 请求限流是内存滑动窗口（插件重载/服务重启后清零），单实例内生效。
- 暂无：持久化配额/计费、审批自动策略、指标导出（Prometheus）。规划见 docs/deploy.md “后续扩展”。
