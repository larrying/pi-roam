# 部署与运维

## 1. 镜像构建

本仓库**没有官方 Pi Roam Docker 镜像**，`Dockerfile` 从 Pi Roam 源码构建：

- builder 阶段：`git clone` Git 仓库（`PI_REPO` / `PI_REF`，默认 `main`，生产建议 pin 到 commit/tag），执行 `npm ci --ignore-scripts && npm run hydrate:model-data && npm run build`，并用 Rust 编译 `packages/env` 的 pi-env daemon（This device 的终端/文件/工具依赖它）。
- runtime 阶段：只保留精简后的 `/opt/pi` 和 pi-env 二进制；复制 `plugins/roam-task`（roam.task）、`plugins/owner-login`、`scripts/set-owner-password.mjs`；安装 `scripts/entrypoint.sh` 和 `pi-roam` 包装命令；创建非 root 用户 `pi`（uid 10001）及 `/workspace`。
- `pi-roam` 入口脚本会：
  - 解析公网 host：`PI_ROAM_TASK_HOST` 显式值优先；为空/占位符时取 `PI_PUBLIC_HOST` 的 host 部分，再否则向公网检测服务（`api.ipify.org`/`ifconfig.me/ip`/`ipv4.icanhazip.com`）请求 IPv4；结果经格式校验后打印 `using public host`；
  - 自动派生 `PI_PUBLIC_HOST=<host>:<port>`（若未显式设置），让 Host 准入在默认拓扑下开箱即用；
  - 在 `PI_ROAM_TASK_AUTO=1`（默认）且没有 API key 配置时生成随机 key，持久化到 `/data/pi/task-api-key`（0600）并打印一次 `auto-generated task API key: ...`，再以 `PI_ROAM_TASK_KEYS=[{"name":"default","key":"...","workspace":"auto"}]` 传给插件；已有显式 key 不会被覆盖，`.env.example` 的 key/workspace 占位符会自动补全；
  - 把镜像内任务插件复制到 `$PI_DATA_DIR/plugins/roam-task`（数据卷为空/首次启动，或设置 `PI_ROAM_TASK_PLUGIN_OVERWRITE=1` 时覆盖）；owner-login 登录插件在每次启动时从镜像同步覆盖；
  - 前台运行 `pi-roam server --host 0.0.0.0 --port 8799 [--public-host ...]`（固定到 `PI_REF=v1.11.0` 时走兼容分支，由 `PI_HOST`/`PI_PUBLIC_HOST` 环境变量生效）。
- `caddy` 的 `deploy/caddy-entrypoint.sh` 使用同一套 host 解析/校验逻辑后执行 `caddy run`；compose 的 `work-init` 一次性服务在 Pi 启动前创建并修正 `./work`（`/workspace`）属主为 uid 10001。
- `roam.task` 插件会在 key 的 `workspace` 为 `auto`（或旧占位符）时，首次请求自动用 `makeWorkspace(things, Project, …)` 创建默认 Project **Tasks**（`/workspace`），并把 workspace id 以 0600 持久化到 `/data/pi/roam-task-workspace`；之后复用（Project 被归档/删除时会重新创建）。key 显式提供 `model` 时，该模型会写入自动 Project 的 Session defaults；每次新建任务前预检模型（无模型 → 409 `model not configured`，模型未提供 → 409 `model not offered`），失败不创建任务行，也不消耗幂等键。

构建注意：

- Pi Roam 要求 Node ≥ 26.15.1；默认 `NODE_IMAGE=node:26-bookworm-slim`，如不可用请换匹配的 26.x/更新镜像（`--build-arg NODE_IMAGE=...`）。
- 构建需要访问 GitHub、npm registry、crates.io 与 rustup；离线环境请先镜像 Pi 源码并预置 npm/cargo 缓存，或改成 COPY 本地构建产物。`.env` 的 `NPM_REGISTRY`（默认华为云）可在构建时覆盖。
- 固定版本：`docker compose build` 前在 `.env` 设置 `PI_REF=<commit>`，或直接 `docker build --build-arg PI_REF=<commit> -t pi-roam:<tag> .`。
- 镜像内提供 `pi-roam` 包装命令（直接以 `node --conditions=source` 运行源码 `apps/roam/src/bin.ts`），方便 `docker compose exec` 使用；不需要宿主机安装 Node。

## 2. 快速部署（开箱即用，推荐）

```sh
cd pi-roam
docker compose up -d --build
docker compose ps                         # 等 pi-roam 变为 healthy、caddy 为 running
docker compose logs pi-roam | grep -E 'auto-generated task API key|using public host'
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
# 浏览器打开 https://<自动检测到的公网IP或域名>:8799/login
```

无需先创建 `.env`、无需手填 key 或 workspace：Compose 中 `.env` 的 `env_file` 是可选的，入口自动完成 host 检测、随机 API key 生成与持久化、`PI_PUBLIC_HOST` 派生，`work-init` 自动准备 `./work`。首次调用 API 会自动创建默认 Project **Tasks**（`workspace="auto"`）；提交前会预检模型，首次使用请先在 Roam UI 登录并为 Project **Tasks** 选择 Session defaults 模型，否则请求返回 409 且不会创建任务。

前置条件：

- Docker + Docker Compose（Compose v2，支持 optional `env_file`、`depends_on.condition: service_healthy` 与 `service_completed_successfully`）。
- 云安全组/防火墙放行：**`80/tcp`**（Let's Encrypt HTTP-01 签发/续期，并将 HTTP 308 跳到 HTTPS）和 **`8799/tcp`**（HTTPS + WSS）。只放行 8799 会导致证书签发/续期失败。
- `PI_ROAM_TASK_HOST`（自动检测或显式）必须是公网可达的 IPv4 或域名（**不带 `http://`、端口、路径**）。Caddy 用它作为站点地址和 `default_sni`：当浏览器访问裸 IP、不发 SNI 时，仍能命中正确证书。
- 不要在宿主机另外占用 80/8799；容器首次启动需要出网访问公网 IP 检测服务（若网络受限请显式设置 `PI_ROAM_TASK_HOST` 或运行 bootstrap）。

可选固定 host / 预生成 `.env`：

```sh
./scripts/bootstrap.sh <公网IP或域名>     # 无参数时自动检测；生成 .env、随机 key、准备 ./work
docker compose up -d --build
```

`bootstrap.sh` 不会覆盖已有 `.env`；只更新 `PI_ROAM_TASK_HOST`，并把仍是占位符的 API key 替换为新随机密钥（打印一次）；`PI_ROAM_TASK_WORKSPACE` 占位符由插件自动视为 `auto`。若已有 `PI_PUBLIC_HOST` 且等于旧 host 派生的 `host:port`，会跟随新 host 更新；创建 `./work` 并尽量 `chown 10001:10001`；校验 host 不含协议/端口/路径，拒绝 `localhost`。

手动显式配置（也可完全不用，只在需要固定值时复制）：

```sh
cp .env.example .env
chmod 600 .env
# 编辑 .env：设置 PI_ROAM_TASK_HOST=<host>；API key/workspace 可保留占位符由入口自动补全，或显式填写
docker compose up -d --build
```

- `docker compose config -q` 可在启动前检查配置；没有 `.env` 也能通过。
- 自动 key 保存在数据卷 `/data/pi/task-api-key`（权限 600），日志只在首次生成时打印一次；以后可以用 `docker compose exec pi-roam cat /data/pi/task-api-key` 取回，或显式配置 `PI_ROAM_TASK_KEYS` 覆盖。
- 自动 workspace id 保存在 `/data/pi/roam-task-workspace`；可用 `docker compose logs pi-roam | grep 'auto workspace'` 查看创建/复用日志。
- `docker compose ps` 中 `pi-roam` 的健康检查每 5 秒请求 `GET /x/roam.task/v1/health`（最多 12 次重试、start period 15 秒）；`caddy` 在 `pi-roam` healthy 后启动。
- compose 文件头部的注释也给出完整启动步骤。

### 2.1 内网/离线部署（镜像导入，不重新构建）

适用于：有网机器先构建镜像，内网机器只加载镜像并通过 Compose 启动。

有网构建机：

```sh
cd /home/admin/pi-roam
docker compose build pi-roam
docker pull caddy:2.11.9
docker save -o pi-roam-images.tar pi-roam:latest caddy:2.11.9
tar czf pi-roam-compose.tar.gz docker-compose.yml .env.example deploy README.md docs/deploy.md
```

`pi-roam-compose.tar.gz` 至少包含 `docker-compose.yml`、`.env.example`、整个 `deploy/`；运行插件与 `entrypoint.sh`、`set-owner-password.mjs` 已打进 `pi-roam:latest`，不需要传源码。`work-init` 与 `caddy` 都使用 `caddy:2.11.9`，所以两张镜像都要 `docker save/load`。

内网机器：

```sh
docker load -i pi-roam-images.tar
mkdir -p /opt/pi-roam && tar xzf pi-roam-compose.tar.gz -C /opt/pi-roam
cd /opt/pi-roam
cp .env.example .env
chmod 600 .env
```

编辑 `.env`：

```env
PI_ROAM_TASK_HOST=192.168.10.20
PI_PUBLIC_HOST=192.168.10.20:8799
PI_ROAM_CADDYFILE=./deploy/Caddyfile.internal
# 宿主机 80 被占用时可改（内网模式不需要 80 做 ACME）：
# PI_ROAM_HTTP_PORT=18080
```

`PI_ROAM_TASK_HOST` 必须是内网客户端实际访问用的 IP 或域名（不带协议、端口、路径）；不能用 `localhost`/`0.0.0.0`。`PI_ROAM_TASK_KEYS` 可保留 `.env.example` 的 `workspace: "auto"` 和 placeholder key，由入口自动生成/补全。

```sh
docker compose up -d --no-build
docker compose ps
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
```

`--no-build` 必须加，Compose 才会直接使用 `docker load` 的 `pi-roam:latest`，不在内网重新构建。

内网 TLS：

- `PI_ROAM_CADDYFILE=./deploy/Caddyfile.internal` 使用 Caddy 本地 CA（`tls internal`），不访问 Let's Encrypt，使用 `default_sni` 支持 IP 直连。
- 导出根证书并在访问端信任：

  ```sh
  docker compose exec caddy cat /data/caddy/pki/authorities/local/root.crt > caddy-root.crt
  ```

  导入访问机器的系统/浏览器信任存储（Firefox 单独导入）；否则页面会有证书警告，登录/WebSocket 可能不可用。
- 若已有企业内网 CA，复制 `deploy/Caddyfile.internal` 为 `deploy/Caddyfile.custom`，把 `tls internal` 换成 `tls /etc/caddy/cert.pem /etc/caddy/key.pem`，在 compose 的 `caddy.volumes` 额外挂载证书并设置 `PI_ROAM_CADDYFILE=./deploy/Caddyfile.custom`。
- 内网客户端只需能访问 `8799/tcp`；不需要 `80/tcp` 对公网开放，也不应依赖公网 IP 检测或 ACME。
- 模型 provider 需在内网可达并在 UI 中配置（或迁移已有 `/data/pi` 卷）；否则任务会因无可用模型而失败。

## 3. 进程模型与运行

- 容器内是 `pi-roam server` **前台**运行：单个 Pi server 进程 + 按需 fork 的每 session worker 进程（同一容器、同一用户）。
- 因为前台运行没有外部 supervisor，Roam 页面/agent 发起的 “Restart” 会让 server 退出；容器由 `restart: unless-stopped` 拉起。需要页内 Restart 时，可在页面操作后等待容器自动恢复，或手工 `docker compose restart pi-roam`。
- 每个 session 一个 worker 进程：并行 N 个任务 ≈ N 个 Node 进程；注意容器内存/CPU 限额，先用 2–4 并发压测（`PI_ROAM_TASK_MAX_ACTIVE`、`PI_ROAM_TASK_MAX_PENDING`）。
- 容器需要可写的 `HOME=/home/pi` 和 `XDG_RUNTIME_DIR`（默认 `/tmp`）；数据与配置落在挂载卷中。

## 4. 数据卷与权限

| 路径 | 用途 |
| --- | --- |
| `pi-data:/data`（`PI_DATA_DIR=/data/pi`） | Pi 的全部数据：store、secrets、登录会话（含 `owner-login.json` 密码哈希）、sessions、日志、插件目录（`$PI_DATA_DIR/plugins`） |
| `pi-home-config:/home/pi/.config/pi` | 机器上 agents 的 `AGENTS.md`、`mcp.json`、`skills/`、`prompts/`（agent 在 This device 读取） |
| `./work:/workspace` | agent 实际修改的项目代码目录；`work-init` 服务会自动创建并 chown 到容器 uid `10001`（挂载卷仍应在宿主机可维护） |
| `caddy-data:/data`（Caddy 容器） | Caddy 的 ACME 账户密钥与证书缓存；短生命周期 IP 证书（约 6 天）会自动续期 |
| `caddy-config:/config`（Caddy 容器） | Caddy 运行时配置 |

权限检查（对应 Pi 的 `src/files.ts`）：

- Pi 启动时会把自己的数据/状态/缓存目录设为私有（0700/0600）；这些目录的**父目录**必须属于容器用户或 root，且不能是“其他人可写且无 sticky bit”，否则拒绝启动。
- config 目录、`pi.json`、插件根目录若对 group/other 可写，或 group 不是用户私有组，会被拒绝。入口脚本会 `chmod go-w`；bind mount 时建议 `chown -R 10001:10001` 并去掉 group/other 写权限。
- named volume 首次启动时 Docker 会继承镜像内 `/data` 的属主权限（`pi:pi`）；直接挂空宿主机目录需手动 chown。
- `work` 权限：compose 的 `work-init` 服务会在每次启动前（一次性）创建并 `chown 10001:10001 ./work`；`bootstrap.sh` 也会做同样处理。若你用普通用户维护宿主机上的 git 仓库，注意它可能只能读/不能直接写；可用 `sudo` 或在仓库目录内协作。任务 agent 写入失败时优先检查 `ls -ld work` 和 `docker compose logs work-init`。
- 备份：定期备份 `pi-data`（包含模型 key、登录 token、密码哈希、sessions、自动生成的 `task-api-key` 与 `roam-task-workspace`）与 `pi-home-config`；`caddy-data` 可选备份（证书会自动续期，但重新签发受 ACME 频率限制，建议保留）。停容器或使用卷快照。

## 5. 网络、TLS、Host 准入与登录

### 5.1 默认网络拓扑与端口

- `pi-roam` 容器内部监听 `0.0.0.0:8799`（`PI_HOST`/`PI_PORT` 可改，但 Caddyfile 与健康检查按 8799 写死；修改端口需同步调整）。
- `docker-compose.yml` 对宿主机只发布 `127.0.0.1:18799 -> pi-roam:8799`，用于宿主机回环调试；**外部访问必须经过 Caddy**。
- Caddy 发布 `0.0.0.0:8799`（HTTPS/WSS）与 `0.0.0.0:80`（ACME HTTP-01 与 HTTP→HTTPS 跳转）。Caddy 保留原始 Host 并代理 WebSocket Upgrade（`/chord`）。
- `http://<host>/`（80）会 308 跳到 `https://<host>:8799/`；`http://<host>:8799/` 是明文打到 TLS 端口，会返回 400，请直接用 `https://<host>:8799/`。
- 宿主机 `127.0.0.1:18799` 的直连请求同样受 Host 准入约束：必须带允许的 Host（例如 `curl -H 'Host: <你的host>:8799' http://127.0.0.1:18799/x/roam.task/v1/health`），直接 `http://127.0.0.1:18799` 会因为 Host 端口不匹配返回 403。日常诊断请直接走 `https://<host>:8799/...` 或进入容器内 `http://127.0.0.1:8799/...`。

### 5.2 TLS 证书

- 默认 `deploy/Caddyfile` 使用 Caddy 2.11.9（compose 已固定镜像 `caddy:2.11.9`）的 `tls { issuer acme { profile shortlived } }`，由 Let's Encrypt 为 `PI_ROAM_TASK_HOST`（公网 IP 或域名）签发约 6 天有效期的短生命周期证书并自动续期。
- `default_sni {$PI_ROAM_TASK_HOST}` 用于裸 IP 访问：浏览器访问 IP 字面量时通常不发送 SNI，没有默认 SNI 会握手失败。
- 公网 IP 的短生命周期证书依赖 Let's Encrypt 的 IP 证书支持（Caddy 2.11+）；需要 80/tcp 从公网可达以完成 HTTP-01。证书签发/续期日志看 `docker compose logs caddy`。
- 仅内网/私有 IP 无法通过公网 ACME 验证：纯内网请设置 `PI_ROAM_CADDYFILE=./deploy/Caddyfile.internal` 使用 Caddy 本地 CA（见 2.1 节），并让客户端信任导出的 `root.crt`；或改用可信企业证书；不要直接把私有 IP 填进 `PI_ROAM_TASK_HOST` 并保留默认 ACME Caddyfile。
- 若前面还有云负载均衡/外部反代，可把 8799 隐藏在内网，只由外层终止 TLS；此时保留 `PI_ROAM_TASK_HOST`（或按需调整 Caddyfile）并设置正确的 `PI_PUBLIC_HOST`，不要同时暴露冲突的 80/8799 端口。

### 5.3 Host 准入（`PI_PUBLIC_HOST`）

- Pi 只接受 `Host` 属于允许列表的远程请求。允许列表来源：启动参数 `--public-host`（入口脚本从 `PI_PUBLIC_HOST` 注入）以及 Roam UI 的 **Public address**。
- 默认拓扑下，若 `.env` 中 `PI_PUBLIC_HOST` 为空，入口脚本自动派生 `PI_PUBLIC_HOST=<PI_ROAM_TASK_HOST>:<PI_PORT>`（默认 `:8799`）；`PI_ROAM_TASK_HOST` 本身可由入口自动检测，通常完全不需要设置 `PI_PUBLIC_HOST`。
- Host 必须和浏览器实际发送的 `Host` **完全一致**（含非默认端口）：
  - 直接访问 `https://tasks.example.com:8799` → `Host: tasks.example.com:8799` → `PI_PUBLIC_HOST=tasks.example.com:8799`；
  - 外部反代在 443 终止 TLS，访问 `https://tasks.example.com` → `Host: tasks.example.com` → `PI_PUBLIC_HOST=tasks.example.com`；
  - 多个 Host 用逗号分隔，例如 `PI_PUBLIC_HOST=tasks.example.com,120.79.244.188:8799`。也可在 Roam UI 的 Public address 里维护并持久化。
- 不在列表中的请求返回 403（避免 Host header/DNS rebinding 类问题）。修改 `.env` 后 `docker compose up -d` 重启生效。

### 5.4 浏览器访问 / 反代配置

- 默认用 Caddy；不需要额外配置。若必须用 nginx，可参考 `deploy/nginx.conf.example`，但需要自行完成：
  - TLS 终止、HTTP→HTTPS 跳转；
  - 保留原始 Host（90% 问题来自 `proxy_set_header Host $http_host` 写成 `$host` 丢了端口）；
  - `/chord` 的 WebSocket Upgrade 头；
  - 反向代理到 Pi 使用 HTTP（容器内）：`proxy_pass http://pi-roam:8799;`（同 compose 网络）或对应内网地址；不要在公网明文暴露 Pi 端口；
  - 需要复制的入口跳转：`/login` 302 到 `/_pi-roam/sign-in/owner-password/`，以及 `/sw.js` 的 no-cache/attachment 覆盖（见 `deploy/sw.js` 与 Caddyfile）。
- Caddyfile 中 `handle /sw.js` 用仓库里的 `deploy/sw.js` 覆盖上游 `apps/roam/src/web/public/sw.js`，并用 `Cache-Control: no-cache` 避免浏览器旧 service worker 缓存旧页面。若升级了 Pi 源码，记得同步更新 `deploy/sw.js`（它是在上游 sw.js 基础上做的最小补丁：延迟页内刷新，避免旧页面继续运行旧代码）。
- 页面登录态依赖浏览器 `localStorage` 的 `pi.sign-in`；remote origin 的 cookie 带 Secure，所以远程访问必须 HTTPS。旧 `http://` 地址不可用于登录。

### 5.5 登录方式

- **Owner 密码登录（推荐日常使用）**：
  - 设置/重置密码：`docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs`（交互输入，至少 12 位，不回显；会覆盖 `$PI_DATA_DIR/owner-login.json`，权限 0600，内容为 scrypt 参数+盐+哈希，不含明文密码）。
  - 也可在 `.env` 设置 `PI_ROAM_OWNER_PASSWORD=<至少12位>`（明文覆盖，优先级高于 `owner-login.json`，无需哈希文件；修改后重建容器生效）。明文会进入容器 env（`docker inspect` 可见），请保持 `.env` 0600 且不进版本库。
  - 访问 `https://<host>:8799/login`，Caddy 302 到 `/_pi-roam/sign-in/owner-password/` 表单页；密码错误提示并保持未登录；成功后页面把会话 token 写入 localStorage 并跳 `/`。
  - 未登录访问 `/` 时自动跳 `/login`；已登录访问 `/login` 自动回 `/`。
  - 浏览器会话默认保留 400 天；新设备可登录后在 **Settings → Sign-ins and security → Sign in another device** 生成一次性链接/二维码。
  - 限流：同一客户端 15 分钟内连续输错 5 次锁定 5 分钟（取 `X-Forwarded-For` 最后一跳或 remoteAddress）；成功登录清零失败计数（内存态，重启后清零）。
- **Owner link 应急入口**：
  ```sh
  docker compose exec pi-roam pi-roam login --link --dir /data/pi
  ```
  一次性、10 分钟有效；启动时也会打印到 `pi-roam` 日志（固定 `PI_REF=v1.11.0` 时没有 `login` 子命令，只能看启动日志里的链接）。经 Caddy 访问时把输出里的 `127.0.0.1:8799` 换成你的 `https://<host>:8799`；第 2 次启动后旧链接失效。
- 密码/登录与 API key 相互独立：业务 API（`/x/roam.task/...`）仍只认 `Authorization: Bearer`/`X-API-Key`，不受浏览器登录影响；但同样受 Host 准入和 TLS 要求约束。
- 企业 SSO 场景：可在最前面加反代层 SSO/Authelia/Cloudflare Access 做网络 ACL，但 Roam 页面本身仍需 owner link/密码登录；Pi 原生 Radius 集成适合需要统一组织身份时使用（配置 Remote access 后由 Radius 提供访问控制）。

## 6. 安全建议

- **agent = 以容器用户身份执行代码**：This device 就是容器本身，agent 的 `read/write/edit/bash` 和终端能访问容器文件系统，包括 `/data`。不要把不可信任务直接跑在持有敏感数据/主机凭据的容器里。
- 隔离：按调用方/团队拆 Project（各自文件夹）、按 Project 关闭不必要工具、把执行挪到专用 SSH host/Radius machine，或一个团队一个 Pi 容器；最硬的是每个租户独立容器和独立凭据。
- API key：每个调用方独立 key（≥8 字符，bootstrap/入口生成的 48 位 hex）、定期轮换；反代层再加 IP 白名单/速率限制。key 与 workspace 绑定，不同 workspace 的任务互不可见（404）。不要把 `.env` 或数据卷 `/data/pi/task-api-key` 泄露到日志/仓库（`.gitignore` 已忽略 `.env`）。
- 回调：地址只在服务端 `.env` 配置，虽然回调地址编号由配置决定但不接受请求体指定，避免 SSRF；容器需能访问接收方地址。接收方必须按 `X-Roam-Task-Id` 幂等并用 API key 验签。
- 模型凭据：通过 Roam 的 Model provider 配置，保存在 `/data` 的加密存储中；不要把模型 key 写进镜像或提交进仓库。
- 审批：非信任请求可进入 Inbox 审批，不自动放行；不要默认放开 bash/写权限。
- 密码文件与 `.env` 权限保持 600；不要在日志/终端回显密码；移除/轮换旧 API key 和旧 owner 密码后，重启容器并清理浏览器 cookie/localStorage。

## 7. 升级与回滚

1. 备份 `pi-data`（以及 `pi-home-config`、可选 `caddy-data`）。
2. 修改 `.env` 的 `PI_REF` 到新 commit/tag（或更换 `PI_REPO`/镜像）→ `docker compose build`。
3. 升级时若任务插件有更新：`PI_ROAM_TASK_PLUGIN_OVERWRITE=1 docker compose up -d --force-recreate`（owner-login 登录插件每次启动自动从镜像同步，无需开关）。
4. 同步检查 `deploy/sw.js`、`deploy/Caddyfile` 与 `deploy/caddy-entrypoint.sh` 是否有更新（compose 挂载文件在重启 Caddy 后生效）；如换域名/IP 或自动检测不准，运行 `./scripts/bootstrap.sh <new-host>` 固定 `.env` 后重启。
5. 验证：
   ```sh
   curl -fsS "https://<host>:8799/x/roam.task/v1/health"
   curl -sSI "https://<host>:8799/login" | head
   curl -sSI "http://<host>/" | head     # 应为 308 -> https://<host>:8799/
   docker compose ps
   ```
   再登录验证 UI、提交一个测试任务（见 docs/api.md）。若升级后页面仍旧登录态/旧界面，先强制刷新清掉旧 service worker 缓存。
6. Pi Roam 为 experimental，跨版本可能带数据结构/契约变化；升级前在预发实例用同样数据卷副本验证。回滚：`git checkout`/`PI_REF` 回到旧版本重建镜像，并恢复数据卷备份。

## 8. 常用运维与排障

```sh
docker compose ps
docker compose logs -f pi-roam                         # server/worker 日志
docker compose logs -f caddy                           # ACME/证书/反代日志
docker compose exec pi-roam pi-roam status --dir /data/pi
docker compose exec pi-roam pi-roam paths --dir /data/pi --json
docker compose exec pi-roam pi-roam config check --dir /data/pi
docker compose exec pi-roam pi-roam plugin list --dir /data/pi
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
```

（容器里 `pi-roam --help` 可看完整命令：start/login/plugin/apply/restart/status/stop/...；`pi-roam` 包装命令等价于直接跑 Roam 源码。）

| 现象 | 排查/处理 |
| --- | --- |
| 页面 403 / JSON `host not allowed`/只返回 `Forbidden` | 检查 `PI_ROAM_TASK_HOST` 和 `PI_PUBLIC_HOST` 是否与浏览器地址栏 Host（含端口）一致；默认由入口派生，若显式写了 `PI_PUBLIC_HOST` 请确认包含端口（8799）或外部反代 443 的无端口域名；改 `.env` 后 `docker compose up -d`；也可在 Roam UI Public address 维护 |
| `curl https://<host>:8799/` 证书错误 / `caddy` 日志 ACME 失败 | 确认 80/tcp 公网可达、域名 DNS 指向本机、云安全组放行；`docker compose logs caddy` 查看 HTTP-01 日志；内网 IP 需用域名或自定义 CA；等待 1–2 分钟后重试，短生命周期证书续期失败会影响 8799 访问 |
| 访问 `http://<host>:8799/` 返回 400 | 8799 是 TLS 端口，改用 `https://`；或者用 `http://<host>/`（80 自动 308 跳 https://<host>:8799/） |
| 登录后仍显示 Signed out / 点登录没反应 | 先确认地址是 `https://` 且没有混用 IP/域名；强制刷新或关闭旧标签页（`deploy/sw.js` 在升级时才会刷新旧页面）；检查浏览器控制台是否有 localStorage 禁用/CSP 报错；重新 `pi-roam login --link` 或设置密码 |
| 设置 owner 密码报 EACCES/目录不存在 | 确认 `PI_DATA_DIR` 卷属主 `pi` 且容器健康；脚本固定写入 `$PI_DATA_DIR/owner-login.json`（默认 `/data/pi/owner-login.json`）；看 `docker compose exec pi-roam env` 与挂载 |
| owner 链接打不开/显示无效 | 链接 10 分钟有效且一次性；新开链接会让旧的失效；`v1.11.0` 只在启动日志打印链接；经反代时把链接主机换成公网入口并确认 Host 准入 |
| 任务 failed：`folder ...` 不存在 / 权限错误 | 在容器内创建目录并保证 uid 10001 可写：`docker compose exec pi-roam mkdir -p /workspace/demo`，宿主机 `sudo chown -R 10001:10001 ./work`；检查 Project 的文件夹填的是容器内路径（`/workspace/...`）而非宿主机路径 |
| 无法自动检测公网 IP / 报 `PI_ROAM_TASK_HOST` 格式错误 | 确认容器能出网访问检测端点（`api.ipify.org`/`ifconfig.me/ip`/`ipv4.icanhazip.com`），或运行 `./scripts/bootstrap.sh <公网IP或域名>` / 在 `.env` 设置 `PI_ROAM_TASK_HOST`（不带协议/端口）；确认 `.env` 在仓库根目录且权限可读 |
| API 返回 401（未配置 key） | 查看 `docker compose logs pi-roam` 是否有 `auto-generated task API key: ...`；`cat /data/pi/task-api-key` 取回自动 key，或显式配置 `PI_ROAM_TASK_KEYS` / `PI_ROAM_TASK_KEY`；若设置 `PI_ROAM_TASK_AUTO=0` 且无 key 则一律 401 |
| 首个任务返回 409 `model not configured` / `model not offered` | 首次提交前预检模型：登录 Roam UI 为 Project **Tasks** 选择 Session defaults 模型，或在 API key 配置里写 `model`（auto 创建 Project 时会写入默认模型）；响应带 `message`/`workspace`，未创建任务，修正后相同 `requestId` 可重试 |
| 首个任务 failed / 无法创建默认 Project | 检查 `docker compose logs pi-roam` 的 `auto workspace` 日志、`/workspace` 是否可写（`work-init` 日志）、以及 `/data/pi/roam-task-workspace` 权限；必要时删除该文件让插件重新创建 Project **Tasks**，或在 UI 中手动建 Project 并把 key 的 workspace 改成其 id |
| 构建失败/依赖下载慢 | `.env` 设置 `NPM_REGISTRY` 为可用源；`PI_REPO` 指向可达镜像；确保 Docker 能访问 GitHub/rustup/crates；参考 Dockerfile 顶部 ARG 覆盖 rustup/cargo 镜像 |
| 任务一直 queued | `PI_ROAM_TASK_MAX_ACTIVE` 已满或 `PI_ROAM_TASK_MAX_PENDING` 达到上限；查 `GET /v1/tasks?status=running`、取消卡住任务、查看 health 与日志；`PI_ROAM_TASK_MAX_ACTIVE=0` 可临时不限并发 |

## 9. 后续扩展（在本仓库里加）

- `PI_ROAM_TASK_*` 运行时配置（config file/thing 而非仅 env）。
- 每 key 并发上限、持久化配额/计费、Prometheus 指标导出、结构化结果 schema 版本校验强化。
- Tasks 页面游标分页与更完整事件时间线（当前取最新 200 条后筛选状态/死信）。
- Webhook 出站白名单/代理配置、回调 dead-letter 手动批量重放。
- 审批自动化策略 / 问题自动答复策略（明确白名单）。
