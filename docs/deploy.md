# 部署与运维

## 1. 镜像构建

本仓库**没有官方 Pi Roam Docker 镜像**，`Dockerfile` 从 Pi Roam 源码构建：

- builder 阶段：`git clone` Git 仓库（`PI_REPO` / `PI_REF`，默认 `main`，建议 pin 到 commit/tag），执行 `npm ci --ignore-scripts && npm run hydrate:model-data && npm run build`，并用 Rust 编译 `packages/env` 的 pi-env daemon（This device 的终端/文件/工具依赖它）。
- runtime 阶段：拷贝构建好的 `/opt/pi`（含 Rust daemon 精简二进制），安装 task 插件，创建非 root 用户 `pi`。入口脚本在前台运行 `pi-roam server`：`main` 分支传 `--host 0.0.0.0 --port 8799`（以及可选 `--public-host`）；固定到 `v1.11.0` 时不传这两个参数，构建期补丁让 server 读取 `PI_HOST` 监听地址，`PI_PUBLIC_HOST` 由插件计入允许 Host。

构建注意：

- Pi Roam 要求 Node ≥ 26.15.1；默认 `NODE_IMAGE=node:26-bookworm-slim`，如不可用请换成匹配的 26.x/更新镜像（`--build-arg NODE_IMAGE=...`）。
- 构建需要访问 GitHub、npm registry、crates.io 与 rustup；离线环境请先把 Pi 源码镜像到内网、并预置 npm/cargo 缓存或改成"本地已构建产物 COPY 进镜像"。
- 固定版本：`docker build --build-arg PI_REF=<commit> -t pi-roam:<tag> .`（compose 里通过 `.env` 的 `PI_REF` 传入）。
- 镜像内提供 `pi-roam` 包装命令（直接执行源码 `src/bin.ts`），方便 `docker compose exec` 使用。

## 2. 运行方式与进程模型

- 容器内是 `pi-roam server` **前台**运行：单个 Pi server 进程 + 按需 fork 的每 session worker 进程（同一容器内，同一用户）。
- 因为没有跑 supervisor，Roam 页面/agent 发起的 “Restart” 只会让 server 退出；容器由 `restart: unless-stopped`（或 k8s/systemd）拉起。需要页内 Restart 时，可把入口改成 `pi-roam start` 后保活日志或交给进程管理器。
- 每个 session 一个 worker 进程：并行跑 N 个任务 ≈ N 个 Node 进程，注意容器内存/CPU 限额。建议从 2–4 个并发开始压测（可用反代限流，或在插件里加队列）。
- 容器需要可写的 `HOME`（`/home/pi`）和 `XDG_RUNTIME_DIR` 可写（默认 `/tmp` 即可）；数据/配置都在挂载卷中。

## 3. 数据卷与权限

| 路径 | 用途 |
| --- | --- |
| `/data`（`PI_DATA_DIR=/data/pi`） | Pi 的全部：store、登录会话、sessions、secrets、日志，以及 `--dir` 模式下的配置与 `plugins/` |
| `/home/pi/.config/pi` | 机器上 agents 的 `AGENTS.md`、`mcp.json`、`skills/`、`prompts/`（被 agent 在 This device 上读到） |
| 工作目录（建议额外挂载，如 `/workspace`） | agent 真正修改的项目代码；配置在 project 的 Session defaults 里 |

权限检查（`src/files.ts`、README 说明）：

- Pi 在启动时把数据/状态/缓存目录设为私有（0700/0600）；目录的**父目录**必须是容器用户或 root，且不能是“其他人可写且无 sticky bit”；否则拒绝启动。
- config 目录、`pi.json`、插件根目录别人可写（group/other w），或 group 不是用户私有组，会被拒绝。容器里 owner 为 `pi:pi`，入口脚本会 `chmod go-w`。如果挂 bind mount，请 `chown -R 10001:10001` 并去掉 group/other 写权限。
- 使用 named volume 时，Docker 会把镜像中 `/data`（含 `/data/pi`，属主 `pi`）的权限复制过去；若直接挂空宿主目录需手动 chown。
- 备份：定期备份 `/data` 卷（停容器或文件系统快照/`pi-roam backup` 插件的目标）；secrets、模型 key、登录 token 都在里面。

## 4. 网络、Host 准入与登录

- Pi 默认只绑 `127.0.0.1`，容器中入口用 `--host 0.0.0.0` 监听。**来自非 loopback 的请求只在 `Host` 属于允许列表时才被接受**（Public address 或启动参数 `--public-host`），其余（包括 `localhost` 和未列出的 IP）会被直接拒绝；且被视为 https 请求。
- 因此经反代/域名访问（如 `https://tasks.internal`）时：
  - `.env` 设置 `PI_PUBLIC_HOST=tasks.internal`（或启动时 `--public-host`），或者启动后在 Roam UI 的 **Public address** 里加 host；多个 host 用 Public address 维护。
  - 反代必须保留原始 `Host`（含端口）并支持 WebSocket Upgrade（`/chord`）：Caddy 默认满足；nginx 需 `proxy_set_header Host $http_host;`、`proxy_http_version 1.1;` 及 `Upgrade`/`Connection` 头（见 `deploy/nginx.conf.example`）。
  - 反代 → Pi 之间是明文（含登录 token），必须放内网/隧道，不要跨不可信网络。
- 第一次登录用 owner link：
  ```sh
  docker compose exec pi-roam pi-roam login --link --dir /data/pi
  ```
  若固定 `PI_REF=v1.11.0`（该版本没有 `login` 子命令），owner 链接打印在 `docker compose logs pi-roam` 的启动日志中。
  link 在 10 分钟内一次性有效；若经域名/反代打开页面，确保该 Host 已在允许列表（上面的 `PI_PUBLIC_HOST`）。之后可以在 UI 里给同事发邀请链接/设置角色。
- 可以让反代前置公司 SSO 只做网络层准入，但 Roam 页面本身仍需要 Roam 的邀请/owner 登录；若想统一身份/外网访问，用 Pi Roam 的 Radius 集成（Global → Radius，登录后同步组织人员并可选开 Remote access）。
- 对外 API（`/x/roam.task/...`）使用本插件自己的 API key（`Authorization: Bearer` / `X-API-Key`），与页面登录无关；仍受上面的 Host 准入约束。生产环境请确保只从内网/入口调用并强制 TLS。

## 5. 安全建议

- **agent = 以容器用户身份执行代码**：This device 就是容器本身，agent 的 `read/write/edit/bash` 和终端能访问容器文件系统，包括 `/data`（只有提示层面的“别碰”约定，不是内核隔离）。不要把不可信任务直接跑在持有敏感数据/主机凭据的容器里。
- 隔离手段：按调用方/团队拆 project（各自文件夹）、按 project 关掉不必要工具（Coding tools 开关）、把执行挪到专用 SSH host / Radius machine（容器只做编排与 UI）、或一个团队一个 Pi/容器；最硬的是每个租户独立容器和独立凭据。
- API key：每调用方独立 key（≥8 字符）、定期轮换；反代层再加 IP 白名单/速率限制。key 与 workspace 绑定，GET/POST 只能看到同 workspace 的任务（否则 404）。
- Webhook 出站：回调地址只在服务端 env 配置（`callbackUrl`），不由请求方指定；容器需能访问调用方回调地址（出站白名单/代理自行控制）；验签用该 key 密钥。
- 模型凭据：用 Roam 支持的 provider 登录/API key，存在 `/data` 的加密 vault 中；不要把 key 写进镜像/env。
- 非信任请求可能需要审批（Inbox），不会自动放行；需要自动策略时务必显式设计，切勿默认放开 bash/写权限。

## 6. 升级

1. 备份 `/data` 卷。
2. 修改 `.env` 的 `PI_REF` 到新 commit/tag（或更新 vendored 源码）→ `docker compose build`。
3. 升级同时改了 task 插件：`PI_ROAM_TASK_PLUGIN_OVERWRITE=1 docker compose up -d`（否则卷里已有的插件目录不会被覆盖）。
4. 验证：`GET /x/roam.task/v1/health`、owner 登录、提交一个测试任务。
5. Pi Roam 为 experimental，跨版本可能带存储/契约变化；升级前在预发实例跑一遍。

## 7. 常用运维命令

```sh
docker compose logs -f pi-roam                   # server/worker 日志（前台输出）
docker compose exec pi-roam pi-roam status --dir /data/pi
docker compose exec pi-roam pi-roam paths --dir /data/pi --json
docker compose exec pi-roam pi-roam config check --dir /data/pi
docker compose exec pi-roam pi-roam plugin list --dir /data/pi
```

（完整 `pi-roam` 命令：start/login/plugin/apply/restart/status/stop/...，见 Pi Roam 的 README；容器里用 `pi-roam --help`。）

## 8. 后续扩展（在本仓库里加）

- `PI_ROAM_TASK_*` 运行时配置（config file/thing 而非仅 env）。
- 每 key 并发上限、持久化配额/计费、指标导出（Prometheus）、结构化 LLM 结果校验更强（schema 版本）。
- 任务页面的游标分页与事件时间线增强（当前 Tasks app 取最新 200 条后按状态/死信筛选）。
- 结构化结果：读取 VCS diff/改动文件，或让 agent 按固定模板输出。
- 审批自动化策略 / 问题自动答复策略（明确白名单）。
- 指标（Prometheus）与审计日志。
