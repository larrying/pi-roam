# pi-roam

容器化部署 [Pi Roam](https://github.com/earendil-works/pi)（`@earendil-works/pi-roam`），并额外提供：

- 一个对外 HTTP API（`roam.task`）：业务系统提交开发任务，Pi Roam 在目标 Project 里创建会话、交给 agent 执行，并可轮询/回调结果；
- 一个固定入口的 owner 密码登录页：`https://<host>:8799/login`（保留一次性 owner link 作为应急入口）；
- 开箱即用的 HTTPS 入口（Caddy + Let's Encrypt 短生命周期证书，支持裸 IP 或域名）。

底座：Pi Roam（experimental，当前针对 `@earendil-works/pi-roam` 1.11.0，支持 `PI_REF=v1.11.0` 兼容路径）。

## 架构

```text
业务系统 ──HTTPS(API key)──► Caddy :8799 (TLS) ──► Pi Roam server (容器)
浏览器   ──HTTPS───────────►   │                    ├─ /login（owner 密码登录）
                              │                    ├─ /x/roam.task/v1/*（任务 API）
                              │                    │    ├─ 鉴权（Bearer / X-API-Key）
                              │                    │    ├─ 幂等（workspace+source+requestId）
                              │                    │    ├─ makeWorkspace(SessionWorkspace) ← 建会话
                              │                    │    └─ SessionControl.send(...)        ← 派给 agent
                              ▼                    ▼
                          HTTP :80             Session worker（agent 读写/命令/终端…）
                     (ACME + 跳转 HTTPS)                 │
                                             GET /tasks/:id → SessionControl.answer
```

API 细节见 [docs/api.md](docs/api.md)，部署/运维/排障见 [docs/deploy.md](docs/deploy.md)，插件说明见 [plugins/roam-task/README.md](plugins/roam-task/README.md) 和 [plugins/owner-login/README.md](plugins/owner-login/README.md)。

## 目录

```text
.
├── Dockerfile                    # 构建 Pi Roam（源码）+ 内置插件镜像
├── docker-compose.yml            # pi-roam + Caddy + work-init 默认拓扑（健康检查、端口、卷）
├── .env.example                  # 完整环境变量样例（所有非密钥默认值）
├── deploy/
│   ├── Caddyfile                 # 默认公网 HTTPS/ACME/反代/入口跳转配置（读取 PI_ROAM_TASK_HOST）
│   ├── Caddyfile.internal        # 内网/离线模式：Caddy 本地 CA（tls internal），不依赖外网 ACME
│   ├── caddy-entrypoint.sh       # Caddy 入口：自动检测/校验 host 后启动 Caddy
│   ├── sw.js                     # 覆盖上游 /sw.js：避免旧 service worker 缓存旧登录态页面
│   └── nginx.conf.example        # 不用 Caddy 时的 nginx 参考（需自行准备证书）
├── scripts/
│   ├── bootstrap.sh              # 可选：固定 host / 预生成 .env / 随机 API key / work 目录
│   ├── entrypoint.sh             # 安装插件、派生 PI_PUBLIC_HOST，前台启动 server
│   ├── set-owner-password.mjs    # 设置 owner 密码（scrypt 哈希写入数据卷）
│   ├── compat-v1.11.0.mjs        # 固定 PI_REF=v1.11.0 时的启动补丁（main 上自动跳过）
│   └── test/                     # API/配置/回归测试脚本（不进入镜像）
├── plugins/
│   ├── roam-task/                # roam.task 任务 API 插件（server API + owner Tasks 面板）
│   └── owner-login/              # owner 密码登录插件（/login，保留 owner link 应急）
├── docs/
│   ├── api.md
│   ├── deploy.md
│   └── review-report.md
└── work/                         # agent 实际改代码的目录（挂载为容器 /workspace；不提交 Git）
```

## 快速开始（开箱即用，无需先建 `.env`）

前置：

- Docker + Docker Compose（宿主机**不需要** Node；容器内已有 Node 26）。
- 至少开放 `80/tcp`（Let's Encrypt HTTP-01 证书签发与自动续期，HTTP 自动跳转 HTTPS）和 `8799/tcp`（HTTPS + WSS）。
- 容器构建需要访问 GitHub / npm / crates.io / rustup（或配置内网镜像）；首次启动需要容器能访问外网以自动检测公网 IP。安全组/云防火墙需放行上述两个端口。

```sh
cd pi-roam
docker compose up -d --build
docker compose ps                         # 等 pi-roam 变为 healthy、caddy 为 running
docker compose logs pi-roam | grep -E 'auto-generated task API key|using public host'
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
# 浏览器打开 https://<公网IP或域名>:8799/login
```

**默认行为（零配置）：**

1. 没有 `.env` 时 Compose 也可直接启动（`.env` 是可选的显式配置）；`pi-roam` 与 `caddy` 入口都会自动检测公网 IPv4（依次请求 `api.ipify.org`、`ifconfig.me/ip`、`ipv4.icanhazip.com`），并打印 `using public host <IP>`。若在 NAT/多网卡环境检测不准，执行 `./scripts/bootstrap.sh <公网IP或域名>` 或复制 `.env.example` 填 `PI_ROAM_TASK_HOST` 即可固定。
2. 未配置任何 API key 时，入口自动生成随机 key 并持久化到数据卷 `/data/pi/task-api-key`（权限 600），在首次启动日志中打印一次 `auto-generated task API key: <key>`；之后复用同一 key。API key 对应的 workspace 默认为 `auto`。
3. `workspace=auto`（或 `.env.example` 的旧占位符）的 key 第一次使用 API 时会先做模型预检：若 key 配了 `model`，自动创建/复用默认 Project **Tasks**（文件夹 `/workspace`）时把该 model 写入 Session defaults；未配 `model` 则使用 Project 的 Session defaults。缺少模型返回 409 `model not configured`，模型未提供/配置错误返回 409 `model not offered`，**不会创建任务行也不消耗幂等键**；在 Roam UI 配好模型，或在 key 上写 `model` 后重试即可。预检通过才创建任务；workspace id 持久化到 `/data/pi/roam-task-workspace` 并以后复用（可在 Roam UI 修改默认模型/设置）。不会覆盖你显式填写的 Project workspace id。
4. `PI_PUBLIC_HOST` 自动派生为 `<公网host>:<端口>`（默认 `:8799`），无需手填。
5. `work-init` 一次性服务会在启动 Pi 前修正 `./work`（容器内 `/workspace`）属主为 uid `10001`，避免普通用户无写权限。

> 如需固定 host / 预生成 `.env`，可先运行 `./scripts/bootstrap.sh <公网IP或域名>`（无参数时自动检测 host），再 `docker compose up -d --build`。也可以在已有 `.env` 中只改需要的字段；`docker compose config -q` 可检查配置。

### 1. 登录 Pi（owner）

先设置 owner 密码（之后任意设备都用密码登录；密码至少 12 位，脚本交互输入且不回显）：

```sh
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
```

密码用 scrypt 哈希后保存在数据卷的 `/data/pi/owner-login.json`（权限 0600；路径为 `$PI_DATA_DIR/owner-login.json`）。

也可以在 `.env` 里直接写 `PI_ROAM_OWNER_PASSWORD=<至少12位密码>`（优先级高于哈希文件，修改后需 `docker compose up -d --force-recreate pi-roam`）。注意这是明文配置，会出现在容器环境和 `docker inspect` 中；`.env` 已是 0600 且不入库，单 owner 自用可接受，介意则继续用哈希文件。

打开 `https://<你的公网IP或域名>:8799/login` 输入密码即可：

- 未登录访问 `/` 会自动跳转到 `/login`；已登录访问 `/login` 会回到 `/`；登录态存在浏览器本地存储（会话默认保留 400 天）；
- 同一客户端 15 分钟内连续输错 5 次会锁定 5 分钟；登录成功后失败计数清零（内存态，重启后清零）；
- 新设备也可以在已登录页面的 **Settings → Sign-ins and security → Sign in another device** 里生成一次性二维码/链接登录；
- 忘记密码：用 shell 再跑一次 `set-owner-password.mjs` 覆盖即可（会使旧密码文件被替换）；旧浏览器会话仍按 Pi 的会话机制管理，可在 Sign-ins 里撤销。

> 入口说明：只开 8799 时请用 HTTPS（`http://<host>:8799/` 是 TLS 端口会返回 400）；`http://<host>/`（80 端口）会 308 跳转到 `https://<host>:8799/`。`/login` 由 Caddy 302 到 `/_pi-roam/sign-in/owner-password/`。

应急入口仍保留一次性 owner link（登录后也可在 Sign-ins 页面管理设备）：

```sh
docker compose exec pi-roam pi-roam login --link --dir /data/pi
```

链接 10 分钟内一次性有效；`PI_REF=v1.11.0` 时该版本没有 `login` 子命令，服务启动时会把链接打印在 `docker compose logs pi-roam` 里（`Open http://127.0.0.1:8799/_pi-roam/sign-in/owner/#...`，经反代时请把 host 换为你的公网域名/IP 和端口）。

### 2. 配置模型、Project 与 workspace

登录后在 Roam UI 中：

1. **配置模型 Provider**：Home/Global Settings → Models → `+ New → Model provider`（OAuth 或 API key），可在 Session defaults 里选择新会话默认模型；没有可用模型会话无法运行。
2. **默认 Project**：零配置首次调用 API 会自动创建 Project **Tasks**，文件夹为容器内 `/workspace`（对应宿主机 `./work`），无需手动创建或填写 workspace id。首次调用前插件会预检模型：没有可用模型时返回 409 且不会创建任务；key 里写了 `model` 会自动带入默认 Project，忘了写则先在 Project 的 Session defaults 选择模型。也可以自己建 Project：Coding → `+ New → New Project`，文件夹填容器内路径（例如 `/workspace/demo`，需先存在且可写；`./work` 已挂载到 `/workspace`），机器选 `This device`，并选择模型。
3. **使用自定义 Project（可选）**：打开该 Project，地址栏可见 workspace id；或让任意会话里的 agent 调用 `pi__things__workspace__workspaces` 查询。把该 id 填到 `.env` 中对应 API key 的 `workspace`（或 `PI_ROAM_TASK_WORKSPACE`），把该 key 的 `workspace` 从 `auto` 改掉，然后重启 `docker compose up -d`。

`work/` 下的代码目录就是 agent 实际修改的地方；建议每个调用方/项目一个子目录（如 `./work/crm` 对应 `/workspace/crm`）。默认 Tasks 指向 `/workspace`，你可以直接把仓库放到 `./work/` 下。

### 3. 调用 API

```sh
# KEY 来自首次启动日志 `auto-generated task API key: ...`、数据卷 /data/pi/task-api-key，
# 或你显式配置在 .env 中的 PI_ROAM_TASK_KEYS / PI_ROAM_TASK_KEY
export BASE="https://<你的公网IP或域名>:8799/x/roam.task/v1"
export KEY="<你的API key>"

# 提交任务（幂等键 crm-001；prompt、source、requestId 等见 docs/api.md）
curl -sS -X POST "$BASE/tasks" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"读 README，把构建脚本从 npm 换成 pnpm，并更新 CI","source":"crm","requestId":"crm-001"}'

# 查询状态（done/failed/cancelled 时带 answer/result）
curl -sS "$BASE/tasks/<id>" -H "X-API-Key: $KEY"

# 健康检查（无需鉴权）
curl -sS "$BASE/health"
```

经反代/域名访问时，浏览器/调用方发送的 `Host` 必须命中准入列表：

- 默认拓扑下，`PI_ROAM_TASK_HOST` 由入口自动检测或用 `.env` / `bootstrap.sh` 固定，容器入口会派生 `PI_PUBLIC_HOST=<host>:8799`；无需重复配置。
- 如你在外面又套了一层反代（例如 443 端口、Host 为 `tasks.example.com`），请显式设置 `PI_PUBLIC_HOST=tasks.example.com`（与浏览器发送的 Host 完全一致，包括端口若有），或在 Roam UI 的 **Public address** 里维护；否则除 loopback 外的请求会返回 403。详见 [docs/deploy.md](docs/deploy.md)。
- API 必须走 HTTPS（生产）；`PI_ROAM_TASK_KEYS` 与 workspace 绑定，一个 key 只能看见同 workspace 的任务。

## 环境变量

`.env.example` 含全部可配置项及注释；常用项：

| 变量 | 说明 |
| --- | --- |
| `PI_ROAM_TASK_HOST` | 可选（默认自动检测公网 IPv4；检测失败时用 `.env` 或 `bootstrap.sh` 固定）：公网域名或 IPv4，不含协议/端口。用于 Caddy 签发短生命周期证书和访问入口；Caddy 配置也从这里取 Host |
| `PI_ROAM_TASK_KEYS` | 可选（无 key 时入口自动生成并持久化，默认 `workspace:"auto"`）：JSON 数组，每个调用方一条：`{"name","key","workspace","model"?,"callbackUrl"?,"requestsPerMinute"?}`。`key` ≥ 8 字符且各条唯一；`workspace` 可为已有 Project workspace id，或 `"auto"`（首次调用自动创建/复用 Project **Tasks**，`/workspace`）；`model` 形如 `{"provider":"<Pi provider id>","model":"<model id>","thinking":"high"}`（省略 `thinking` 默认 `medium`；UI 选模型不用手填 provider id）；auto 创建 Project 时把 `model` 写进 Session defaults，未填 `model` 使用 Project 默认模型；**提交前预检模型**，缺失/不可用返回 409 `model not configured`/`model not offered` 且不创建任务；`callbackUrl` 用于终态回调 |
| `PI_ROAM_TASK_AUTO` | 自动配置开关，默认 `1`：无 key 配置时生成并持久化 `/data/pi/task-api-key`，并替换占位符；设为 `0` 可关闭自动生成（此时未配置 key 的 API 均返回 401） |
| `PI_ROAM_TASK_KEY` / `PI_ROAM_TASK_WORKSPACE` / `PI_ROAM_TASK_NAME` / `PI_ROAM_TASK_MODEL` / `PI_ROAM_TASK_CALLBACK_URL` | 单调用方模式（替代 `PI_ROAM_TASK_KEYS`）；`PI_ROAM_TASK_WORKSPACE` 也可填 `auto`；`PI_ROAM_TASK_MODEL` 与 key 的 `model` 相同（JSON，auto Project 会用其作为 Session defaults，且首个任务前预检） |
| `PI_PUBLIC_HOST` | 允许的 Host 列表（可选）；留空时入口自动派生为 `<PI_ROAM_TASK_HOST>:<PI_PORT>`；多层反代或额外 Host 时显式设置 |
| `PI_ROAM_TASK_POLL_MS` | 后台循环间隔毫秒，默认 `2000`（250..60000） |
| `PI_ROAM_TASK_MAX_ACTIVE` | 全局并发运行的会话上限，默认 `4`；`0` = 不限制；超出的任务进入 `queued` 并由后台 FIFO 派发 |
| `PI_ROAM_TASK_MAX_PENDING` | 在途任务上限（`queued`+`submitted`+`running`），默认 `0`（不限，最大 500）；超出返回 429 |
| `PI_ROAM_TASK_IDLE_FAIL_MS` | 会话进入 `idle` 但一直没有最终回答时，多久标记 `failed` 释放槽位（默认 `10000`，`0` 关闭） |
| `PI_ROAM_TASK_RATE_PER_MINUTE` | 每个 API key 调 `POST /v1/tasks` 的每分钟上限（默认 `0` 不限）；key 的 `requestsPerMinute` 可覆盖 |
| `PI_ROAM_TASK_STRUCTURED` | 默认 `on`：在任务文本末尾附加“新分支提交 + 最终回复输出结构化 JSON”的指示；`off` 关闭（原文仍保存） |
| `PI_ROAM_TASK_CALLBACK_BACKOFF_MS` | 回调失败后的首次退避毫秒，默认 `5000`；最多 5 次尝试后进死信 |
| `PI_ROAM_TASK_PLUGIN_OVERWRITE` | 设为 `1` 时启动强制覆盖数据卷里的 roam.task 插件（升级任务插件时用） |
| `PI_DATA_DIR` | Pi 数据/配置目录（`--dir`），默认 `/data/pi` |
| `PI_HOST` / `PI_PORT` | 容器内监听地址/端口，默认 `0.0.0.0` / `8799`；端口同时用于 Caddy 对外 HTTPS |
| `PI_REF` / `PI_REPO` / `NODE_IMAGE` / `NPM_REGISTRY` | 编译期参数（`docker compose build`）：Pi 源码 ref / 仓库 / Node 基础镜像 / npm 源 |

## API 一览

基础路径：`/x/roam.task/v1`；除 `/health` 外鉴权：`Authorization: Bearer <key>` 或 `X-API-Key: <key>`。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| `POST` | `/tasks` | 创建任务（建 session + 派给 agent）；同一 `workspace+source+requestId` 幂等 |
| `GET` | `/tasks` | 列出本 key 目标 workspace 的任务：`?limit=20&source=&status=&notify=`（`notify=failed` 是死信） |
| `GET` | `/tasks/:id` | 实时查询状态、回答、结构化结果与 `state` |
| `POST` | `/tasks/:id/cancel` | 停止 agent 并标记 `cancelled`（排队中直接取消） |
| `GET` | `/tasks/:id/events` | 任务审计事件（创建/排队/派发/完成/回调投递/死信等） |
| `POST` | `/tasks/:id/redeliver` | 把死信/失败回调重置为 `pending` 重投 |
| `GET` | `/health` | 存活检查（无需鉴权） |

Roam 页面里还有一个 owner 专用的 **Tasks** app：列出任务、状态与结构化结果、打开对应会话、取消、重投回调、查看审计事件。

完整请求/响应字段、回调和验签见 [docs/api.md](docs/api.md)。

## 常见问题排查

- **页面显示 403 / “Host not allowed”**：反代/浏览器发送的 `Host` 没在允许列表。检查 `.env` 的 `PI_ROAM_TASK_HOST` 和 `PI_PUBLIC_HOST`（含端口），重启 `docker compose up -d`；或登录后在 Public address 里添加。
- **`http://<host>:8799/` 返回 400**：8799 是 TLS 端口，请改用 `https://<host>:8799/`，或访问 `http://<host>/` 让 80 端口跳转。
- **首个任务返回 409 `model not configured` / `model not offered`**：首次任务提交前会预检模型。先登录 Roam UI 为 Project **Tasks** 选择 Session defaults 模型，或在 API key 配置里写 `model`（auto 创建 Project 时会写入 Session defaults）；响应包含 `message`/`workspace`，**未创建任务**，修正后原 `requestId` 可直接重试。
- **证书签发失败/快过期**：确认 80/tcp 对公网可达（ACME HTTP-01），且 `PI_ROAM_TASK_HOST` 是公网可达的 IP/域名；看 `docker compose logs caddy`。内网/私有 IP 不能用 Let's Encrypt 公网 IP 证书：设置 `PI_ROAM_CADDYFILE=./deploy/Caddyfile.internal` 改用 Caddy 本地 CA（见「内网/离线部署」），或使用可信内网/企业证书。证书保存在 `caddy-data` 卷，续期自动完成（公网短期证书有效期约 6 天）。

## 内网/离线部署（预构建镜像）

支持“有网机器构建镜像 → 传镜像和部署文件 → 内网 `docker compose up --no-build` 启动”。不需要在内网重新构建 Pi Roam。

**1) 有网构建机准备镜像和文件：**

```sh
cd /home/admin/pi-roam
docker compose build pi-roam                 # 产出 pi-roam:latest
docker pull caddy:2.11.9                     # work-init/caddy 共用此镜像（已存在可跳过）
docker save -o pi-roam-images.tar pi-roam:latest caddy:2.11.9
tar czf pi-roam-compose.tar.gz docker-compose.yml .env.example deploy README.md docs/deploy.md
```

只需把 `pi-roam-images.tar` 和 `pi-roam-compose.tar.gz` 传到内网；`pi-roam-compose.tar.gz` 必须包含 `docker-compose.yml`、`.env.example` 和整个 `deploy/`（Caddyfile、`Caddyfile.internal`、`caddy-entrypoint.sh`、`sw.js`）。插件和 `entrypoint.sh` 已内置在 `pi-roam:latest` 镜像里，无需额外传源码。

**2) 内网机器加载并配置：**

```sh
docker load -i pi-roam-images.tar
mkdir -p /opt/pi-roam && tar xzf pi-roam-compose.tar.gz -C /opt/pi-roam
cd /opt/pi-roam
cp .env.example .env
chmod 600 .env
```

编辑 `.env`，至少填内网访问地址，并改用内网本地 CA 的 Caddyfile：

```env
PI_ROAM_TASK_HOST=192.168.10.20
PI_PUBLIC_HOST=192.168.10.20:8799
PI_ROAM_CADDYFILE=./deploy/Caddyfile.internal
# 如内网宿主机 80 已被占用，可改映射端口（内网 tls internal 不需要 ACME 的 80）：
# PI_ROAM_HTTP_PORT=18080
```

`PI_ROAM_TASK_KEYS` 里的 `workspace: "auto"` 和 `key` 占位符可保持不动：入口会在首个任务时自动生成 key、自动创建默认 Project **Tasks**。

**3) 启动与验收：**

```sh
docker compose up -d --no-build              # 关键：--no-build，使用 docker load 的镜像，不在内网构建
docker compose ps
docker compose logs pi-roam | grep -E 'auto-generated task API key|using public host'
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
```

**4) 信任内网根证书：**

`tls internal` 不会访问 Let's Encrypt；导出 Caddy 本地 CA 根证书，安装到访问浏览器的系统/浏览器信任存储（Firefox 需单独导入）：

```sh
docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt > caddy-root.crt
```

然后打开 `https://<内网IP或域名>:8799/login`。不信任根证书时浏览器会有证书警告，WebSocket/登录可能不可用。已有企业 CA 证书时可复制 `deploy/Caddyfile.internal` 为自定义 Caddyfile，把 `tls internal` 换成 `tls /etc/caddy/cert.pem /etc/caddy/key.pem`，并在 compose 的 `caddy.volumes` 挂载证书文件后设置 `PI_ROAM_CADDYFILE=./deploy/Caddyfile.custom`。

内网/离线注意：

- 必须显式设置 `PI_ROAM_TASK_HOST` 和内网可访问的 `PI_PUBLIC_HOST`；不要依赖公网 IP 检测（无外网时检测会失败）。
- 必须同时传输/加载 `pi-roam:latest` 和 `caddy:2.11.9`（`work-init` 和 `caddy` 都要用后者），否则 Compose 会尝试拉取/构建并失败。
- 内网只需对客户端开放 `8799/tcp`；使用 `Caddyfile.internal` 时不需要公网 ACME/80，但 compose 仍默认映射 80，端口冲突时设置 `PI_ROAM_HTTP_PORT`。
- 模型 provider 仍需在内网可访问：登录后在 Roam UI 配置（或迁移已有 `/data/pi` 数据卷）；`set-owner-password`、API key 生成、默认 Tasks Project 均不依赖外网。
- **登录后又跳回登录页 / 旧页面显示 Signed out**：先强制刷新（Ctrl/Cmd+Shift+R）或关闭旧标签页重开；本仓库 `deploy/sw.js` 会替换旧 service worker 并在激活时刷新页面。检查浏览器是否清除了站点数据，或是否混用了 HTTP/HTTPS 地址。
- **任务报权限错误**：`work-init` 和 `bootstrap.sh` 会处理 `./work` 属主为 uid `10001`；如仍失败，执行 `sudo chown -R 10001:10001 ./work` 后 `docker compose up -d`（或确认挂载的目录对 uid 10001 可写）。
- **无法自动检测公网 IP / `PI_ROAM_TASK_HOST` 报错**：确认容器能访问外网（检测端点 `api.ipify.org` / `ifconfig.me/ip` / `ipv4.icanhazip.com`），或运行 `./scripts/bootstrap.sh <公网IP或域名>` / 在 `.env` 固定 `PI_ROAM_TASK_HOST`。不要在值里带 `http://`、端口或路径；证书签发仍需 80/tcp 公网可达。
- **API 返回 401**：查看首次启动日志是否有 `auto-generated task API key: ...`（或设置 `PI_ROAM_TASK_AUTO=1` / 显式配置 key）；请求头带 `Authorization: Bearer <key>` 或 `X-API-Key: <key>`。若设置 `PI_ROAM_TASK_AUTO=0` 且无 key，API 一律 401。

## 插件开发

`plugins/roam-task/` 是独立 Pi Roam 插件目录（`plugin.json` + `plugin.ts` + `server.ts` + `web.tsx`）。在有 Node ≥ 26.15.1 的机器上：

```sh
cd plugins/roam-task
npm install --ignore-scripts
npm run check      # tsc + biome + pi-roam plugin check
npm run format
```

在容器里改插件：编辑 `plugins/roam-task/server.ts` → `docker compose build` → `PI_ROAM_TASK_PLUGIN_OVERWRITE=1 docker compose up -d --force-recreate`；或在运行中的 Pi 里通过插件目录热重载/Apply。`plugins/owner-login` 每次启动自动从镜像同步，直接重建镜像并重启即可。

## 已知限制与路线图

- Pi Roam 自身是 experimental（1.11.0），升级可能带 API/存储变化；上线前把 `PI_REF` pin 到具体 commit/tag，并按 [docs/deploy.md](docs/deploy.md) 升级流程验证。
- 任务“完成”以 agent 在会话里给出最终回答为准；`answer` 是文本，完整 transcript / 文件改动 / 终端在 Roam UI 的对应会话里查看。
- 回调为 at-least-once（最多 5 次，最终进入死信，可用 `redeliver` 重投）；接收方按 `X-Roam-Task-Id` 幂等处理。
- 并发上限是全局单 Pi；排队按创建时间 FIFO；每 key 速率限制为内存滑动窗口（插件重载/服务重启后清零）。
- 暂无：持久化配额/计费、Prometheus 指标、审批自动策略、游标分页。
