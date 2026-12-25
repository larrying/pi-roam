# pi-roam 全量 review 覆盖矩阵

> 目标：逐文件 review 自有代码与文档，并通过真实容器 HTTP 调用验证全部 API、状态/配置分支。
> 本文件随 review / 测试 / 修复结果更新。

## 1. 代码文件审查清单

| 路径 | 内容 | 审查结论 |
| --- | --- | --- |
| `plugins/roam-task/server.ts` | HTTP 路由、鉴权、存储、队列、后台循环、回调、审计、配置读取 | 详见第 4 节缺陷与修复 |
| `plugins/roam-task/contract.ts` | TaskView / AuditView schema、TaskBoard remote 契约 | 通过：schema 边界与 server 输出一致；TaskBoard 仅 admitOwner |
| `plugins/roam-task/web.tsx` | 所有者 Tasks 面板 | 发现：展开详情的异步 events 响应存在过期覆盖/失败无提示（F11） |
| `plugins/roam-task/messages.ts` | 面板英文文案 | 通过：所有引用 key 均有英文文案 |
| `plugins/roam-task/plugin.ts` / `plugins/roam-task/plugin.json` / `plugins/roam-task/package.json` | 插件标识、版本、依赖与检查脚本 | 通过：名称/版本/scripts 一致（`npm run check` 已通过） |
| `plugins/roam-task/README.md` | 插件说明 | 发现：requires 漏写 `pi.coding`、幂等键未写 workspace 作用域（F13） |
| `scripts/entrypoint.sh` | 容器入口、插件安装、main/v1.11.0 参数适配 | 通过：sh 语法/参数检测/双版本分支已实测 |
| `scripts/compat-v1.11.0.mjs` | v1.11.0 listen host 兼容补丁 | 通过：main no-op、v1.11.0 精确替换并实测 |
| `Dockerfile` / `.dockerignore` | 两阶段构建、精简、运行时 | 通过：`docker build --check` 无警告；实测镜像 881MB 可启动 |
| `docker-compose.yml` | 服务编排、volumes、Caddy profile | 通过：与 Dockerfile/env 变量一致；F13 文档补充 v1.11.0 登录说明 |
| `.env.example` | 运行配置样例 | 通过：已含 `IDLE_FAIL_MS`；配置校验修复后与实际解析一致 |
| `deploy/Caddyfile` / `deploy/nginx.conf.example` | 反代示例 | 通过：保留 Host/WS，与 Host 准入规则一致 |
| `README.md` / `docs/api.md` / `docs/deploy.md` | 使用、API、部署文档 | 发现：v1.11.0 无 `login` 命令、部署文档入口参数描述需同步（F13） |
| `scripts/test/*` | 回归测试脚本、fixtures、setup helper、run-review.sh | 通过：仅测试使用，`node --check`/`bash -n` 通过，不进入生产镜像 |
| `docs/review-results/*.log` | 最终真实容器测试与静态检查日志 | 通过：由 `scripts/test/run-review.sh` 生成并保留，可逐项复查 |

## 2. HTTP API 覆盖矩阵

基础路径 `/x/roam.task/v1`。

| 路由 | 覆盖分支 | 对应用例/审查项 |
| --- | --- | --- |
| `GET /health` | 无鉴权 200、字段/版本 | health no auth |
| `POST /tasks` | 认证（ Bearer / X-API-Key / 缺失/错误）、限流、body 非 JSON/非对象/字段校验、prompt/title/source/requestId 边界、事件、幂等（重放/跨 source/跨 workspace/并发）、maxPending、排队/并发上限、派发成功/失败、结构化 prompt | 见 API 测试套件全部 `POST /tasks` 用例 |
| `GET /tasks` | 认证、limit 边界、source/status/notify 过滤、组合过滤、排序、workspace 隔离、未知 id 404 | list 用例 |
| `GET /tasks/:id` | 认证、404/跨 workspace 404、刷新状态、state 字段（working/idle/null）、answer/result/error 字段 | get 用例 |
| `POST /tasks/:id/cancel` | 认证、404、活跃停止、排队取消、终态幂等、取消竞态、回调 cancelled | cancel 用例 |
| `GET /tasks/:id/events` | 认证、404、limit 校验、倒序、事件种类 | events 用例 |
| `POST /tasks/:id/redeliver` | 认证、404、无 callback 400、非终态 409、死信重投、审计 callback.retry | redeliver 用例 |
| Webhook（出站） | HMAC 签名、payload/header、2xx 成功、非 2xx 重试 5 次、指数退避、5s 超时、死信、重投后成功 | callback 用例 |
| 页面 | `/` 返回 200、插件加载数量、owner Tasks 面板契约静态审查 | smoke + UI |

## 3. 配置与运行模式覆盖矩阵

| 配置/模式 | 覆盖点 | 对应用例 |
| --- | --- | --- |
| `PI_ROAM_TASK_KEYS` | 多 key、各 key 绑定 workspace/model/callback/requestsPerMinute、非法条目跳过 | 多 key 容器测试 |
| `PI_ROAM_TASK_KEY` + `WORKSPACE` + `NAME` + `MODEL` + `CALLBACK_URL` | 单 key 模式、默认 name、回调 env | 单 key 容器测试 |
| `PI_ROAM_TASK_POLL_MS` | 后台刷新/回调/调度周期 | 运行循环用例（250ms） |
| `PI_ROAM_TASK_MAX_ACTIVE` | 1（串行排队） / 0（不限） | queue、unlimited 用例 |
| `PI_ROAM_TASK_MAX_PENDING` | 达到上限 429、幂等重放不占名额 | maxPending 用例 |
| `PI_ROAM_TASK_RATE_PER_MINUTE` / key `requestsPerMinute` | 超限 429 + Retry-After、其他 key 不受影响、GET 不限流 | rate limit 用例 |
| `PI_ROAM_TASK_CALLBACK_BACKOFF_MS` | 退避首值、指数递增 | dead letter / timeout 用例 |
| `PI_ROAM_TASK_STRUCTURED` | on 注入交付指示 / off 不注入 | 结构化 & 单 key structured=off 用例 |
| `PI_ROAM_TASK_IDLE_FAIL_MS` | idle 无回答超时 failed 并释放槽位、0 关闭（配置审查） | LLM 失败用例 |
| `PI_PUBLIC_HOST` | 允许 Host 准入（反代/宿主端口访问） | container smoke / Host 测试 |
| `PI_ROAM_TASK_PLUGIN_OVERWRITE` | 插件覆盖安装 | 每次重启容器测试 |
| `PI_REF=v1.11.0` vs `main` | entrypoint 参数检测、listen host patch、无 --host 参数启动 | v1.11.0 容器验证 |

## 4. 静态审查发现与修复

| 编号 | 级别 | 位置 | 问题 | 状态 |
| --- | --- | --- | --- | --- |
| F1 | 高（安全/隔离） | `plugins/roam-task/server.ts` `createTask`/`TaskStore.find` | 幂等查找未按 workspace 作用域，跨 workspace 相同 source+requestId 会返回其他租户任务 | 已修复；api-test 跨 workspace 幂等/隔离用例通过 |
| F2 | 高（可用性） | `plugins/roam-task/server.ts` `refreshTask` | 模型/agent 失败后任务停在 running/working 永不终态，占用并发槽位并阻塞后续任务 | 已修复（idle 超时 failed）；api-test 失败后释放槽位用例通过 |
| F3 | 高（状态机/竞态） | `plugins/roam-task/server.ts` dispatch/cancel | dispatch 过程中 cancel 被后续 submitted/running 覆盖，任务复活 | 已修复（in-flight 等待 + terminal sticky + 终态重读）；竞态 6/6 通过 |
| F4 | 中（竞态） | `plugins/roam-task/server.ts` `createTask` | 幂等查找原在 dispatch gate 外，并发同 requestId 可创建两行 | 已修复；10 并发同 requestId 仅 1 行 |
| F5 | 中（配置/安全） | `plugins/roam-task/server.ts` `readConfig`/`modelFrom`/`keyFrom` | model 的 provider/model/thinking 不校验；单 key 模式绕过 key 长度/name/workspace 校验；重复 key name/secret 导致调度/验签歧义；`MAX_ACTIVE=""` 被解析成 0（不限并发） | 已修复；重复 name/无效 thinking/短 key/MAX_ACTIVE 空值场景通过 |
| F6 | 中（数据） | `plugins/roam-task/server.ts` `resultFor` | result JSON 直接按 50k 字符截断可能产生非法 JSON，导致已解析的 result 变 null | 已修复（裁剪 changedFiles 保合法 JSON）；HUGE 用例通过 |
| F7 | 中（契约） | `plugins/roam-task/server.ts` `dispatchTaskNow` | 先 `setSession` 后 `setStatus submitted`，dispatch 窗口内 GET 可看到 `status=queued` 但 `session!=null`，与文档“queued 尚无会话”不符 | 已修复（markSubmitted 原子写 session+submitted）；8 轮探测 0 次部分状态 |
| F8 | 中（可用性） | `plugins/roam-task/server.ts` `refreshTask` catch | worker 不可用/answer 持续抛错时只回传 error，不终结任务（槽位泄漏） | 已修复（超过 idleFail 标记 failed）；worker kill 端到端恢复用例通过（runner 重启 worker 后任务完成/上限兜底） |
| F9 | 低（竞态） | `plugins/roam-task/server.ts` `setStatus`/`refreshTask` | 终态 sticky 拦截并发写入后，调用方仍返回旧推算行并写审计，可能出现重复/矛盾审计与 GET 状态短暂不一致 | 已修复（setStatus 返回前态；并发 GET+cancel 审计唯一） |
| F10 | 低（校验） | `plugins/roam-task/server.ts` `parseCreate` | 纯空白 title 未按缺省处理，产生空白会话名 | 已修复（trim 空回退 prompt 首行）；用例通过 |
| F11 | 低（UI） | `plugins/roam-task/web.tsx` `toggleDetails` | 快速切换详情时旧 events 响应覆盖新任务；events 请求失败无错误提示 | 已修复（请求序号守卫+错误显示）；plugin check/编译通过（无浏览器 E2E，见边界） |
| F12 | 低（配置一致性） | `plugins/roam-task/server.ts` `readConfig` | 单 key 模式非法 callback/model 仅忽略而数组模式跳过整个 key，行为不一致 | 已修复（单 key 非法项整体忽略并告警）；场景通过 |
| F13 | 低（文档） | `plugins/roam-task/README.md`、`README.md`、`docs/deploy.md`、`docker-compose.yml` | requires 漏 `pi.coding`、幂等键未写 workspace 作用域、v1.11.0 无 `login` 命令/入口参数的说明不一致 | 已修复并同步文档 |
| F14 | 低（API 边界） | `plugins/roam-task/server.ts` 路由 id 参数 | 超长/异常 id 直接传给 TaskStore schema，可能返回 500 而非 404/400 | 已修复（>100 字符直接 404）；用例通过 |
| F15 | 高（容器/权限） | `Dockerfile` runtime `VOLUME` | 未创建/chown `/home/pi/.config/pi`，Docker 初始化 named volume 为 root:root 0755，user `pi`（10001）不可写（agents 的 AGENTS.md/mcp.json/skills/prompts 目录） | 已修复（mkdir + chown pi:pi）；container-checks 双卷可写测试通过 |
| F16 | 中（配置） | `plugins/roam-task/server.ts` `countFrom`/单 key/array key | 纯空白字符串（如 `MAX_ACTIVE=" "`、`IDLE_FAIL_MS=" "`、空白 key）被解析成 0 或通过校验：导致无限并发 / idle 看门狗关闭；与 F5 同类但漏 trim | 已修复（trim 空白回退默认/拒绝空白 key）；config-maxactive/idlefailws/wskey 场景通过 |
| F17 | 低（文档） | `docs/api.md`/`README.md`/`plugins/roam-task/README.md` | 暂未提供列表仍写每 key 速率限制未实现；架构图/API 表/POST 字段仍写 `(source, requestId)` 而非 `(workspace, source, requestId)` | 已修复并全文核对 |

## 5. 测试执行结果

### 5.1 基线与修复后汇总（全部为真实容器 HTTP 调用，日志在 `docs/review-results/`）

| 套件/场景 | 修复前 | 最终结果与证据 |
| --- | --- | --- |
| `scripts/test/api-test.mjs` | 142 pass / 6 fail（空白 title、HUGE result、3 个超长 id 500、queued+session 部分状态） | 149 pass / 0 fail，连续两次：`review-results/api-A.log`、`api-B.log` |
| 单 key 配置 `config-test.mjs single` | 13 pass / 0 fail | 13 pass / 0 fail：`config-single.log` |
| 非法配置专项（`config-scenarios.mjs`） | 重复 name/secret、MAX_ACTIVE 空/空白、无效 thinking、短 key、无效 callback 均复现 | dup 6、maxactive 1、idlefailws 2、idlefail0 3、badmodel 3、short 3、wskey 3、singlebadcb 2、singlebadmodel 2（共 25 pass / 0 fail）；对应 `config-*.log` |
| 竞态/安全 `scripts/test/race-test.mjs` | 取消竞态 6/6 复活任务；已有隔离缺陷 | 9 pass / 0 fail，连续两次：`race-test1.log`、`race-test2.log`（Host 准入、并发 GET+cancel 唯一审计、worker kill 恢复、后续任务完成） |
| 持久化/重启 `scripts/test/restart-test.mjs` | 修复前曾因 socket hang up 测试脚本缺陷；复测通过 | 8 pass / 0 fail：`restart-persistence.log`（重启后 A 行/幂等/审计仍在，queued B 自动派发 done，回调只投递一次） |
| 兼容启动 `compat-test.mjs` | — | 10 pass / 0 fail：fixture main no-op、v1.11.0 补丁、live 容器 patch / bin / owner link：`compat-test.log` |
| 容器检查 `container-checks.mjs` | F15 复现：`/home/pi/.config/pi` root:root 0755，user pi 写入 Permission denied | 7 pass / 0 fail：`container-checks.log`（镜像目录属主 10001、named volume 可写、插件覆盖重启清除 marker、server.ts 内容一致、entrypoint 日志） |
| 插件静态检查 | — | `tsc -p . && biome check --error-on-warnings . && pi-roam plugin check .` 全通过：`plugin-check.log` |
| 容器静态检查 | — | `docker build --check .` 无警告；entrypoint/compat/test 脚本 `sh -n`/`node --check` 通过：`build-check.log` |

一键复跑：`REBUILD=1 scripts/test/run-review.sh`（默认读取 `/home/cyl/pi-1.11.0.tar.gz` 构建镜像，结果写入
`docs/review-results/`；runner 保留 `pi-roam-review:latest` 镜像供复查）。

### 5.2 覆盖结论

- 覆盖矩阵中的所有 HTTP 路由、认证方式、状态（queued/submitted/running/done/failed/cancelled）、幂等/并发、
  maxActive/maxPending、限流、回调签名/退避/超时/死信/重投、结构化结果变体、取消竞态、workspace 隔离、
  单 key/多 key、structured on/off、maxActive=0/空值、重启持久化均已实际执行。
- 已知缺陷 F1–F17 全部修复并有对应回归用例或静态/编译验证；无未关闭缺陷。

### 5.3 残余风险与边界

- 真实第三方模型供应商/登录未测试：使用可控 mock OpenAI-compatible provider 验证 agent 会话链路；真实模型
  行为、配额与外部网络另测。
- 浏览器 UI 像素级 E2E 不在范围内；owner Tasks 面板做契约/类型/编译校验与 `/` 页面 HTTP 200 冒烟。
- `GET /tasks` 先取最新 100 条再过滤/截断，owner 面板取最新 200 条后过滤（已文档化的容量限制）。
- 每 key 限流为单进程内存滑动窗口，插件重载/服务重启清零；并发上限为单 Pi 全局，不是每 key。
- 回调语义 at-least-once（5 次退避后死信，可 redeliver）；接收方需按 `X-Roam-Task-Id` 幂等。
- 环境变量在插件加载时读取，修改后需要重启容器；升级插件需 `PI_ROAM_TASK_PLUGIN_OVERWRITE=1`。
- `PI_REF=v1.11.0` 无 `login` 子命令，owner link 从启动日志获取；默认 `main` 仍支持 `pi-roam login`。
- 临时测试 helper 插件/测试脚本只存在测试卷或仓库 `scripts/test/`，不进入生产镜像；测试日志保留在 `docs/review-results/`。
- 宿主 bind mount 到 `/home/pi/.config/pi` 或 `/data` 时仍需按部署文档 `chown -R 10001:10001`；named volume 由镜像目录权限自动继承（已测）。

## 6. 2026-12-24 登录体验/运维开箱即用增量审查

> 注：本节是零配置入口改造前的阶段记录；`.env` 可选、自动 host/key/workspace 的最终行为见第 7 节。

在 F1–F17 静态与测试覆盖之后，为真实公网 IP 部署补齐了 owner 登录与默认 HTTPS 入口，并做了全仓增量审查：

| 项目 | 发现/变更 | 验证 |
| --- | --- | --- |
| owner 密码登录 | 新增 `plugins/owner-login`（scrypt 哈希文件 0600、持续会话 400 天、单客户端 15 分钟 5 次/全局 30 次限流、页面 no-store）；`/login` 由 Caddy 302 到登录页；未登录根路径自动跳转、已登录访问 `/login` 回首页 | Playwright 实测浏览器登录持久化、清除 token 后自动跳转、错误密码后仍停留登录页；`/login` 已登录跳 `/` 实测 |
| 临时配置脚本 | 新增 `scripts/set-owner-password.mjs`（交互输入 ≥12 位，默认 `$PI_DATA_DIR/owner-login.json`，使用 Node/OpenSSL 生成随机盐）| 脚本 `node --check`，实际容器内执行并登录验证 |
| 默认 TLS | 新增 `deploy/Caddyfile`（`caddy:2.11.9`，Let's Encrypt `profile shortlived` 支持裸 IP/域名，`default_sni` 适配 IP 无 SNI；80 跳转/续期；`/sw.js` no-cache 覆盖）| `curl` 无 `-k` 得 200；`curl http://<host>/` 308；ACME HTTP-01 成功由 Let's Encrypt 签发约 6 天 IP 证书 |
| 旧 SW 缓存 | 新增 `deploy/sw.js`（在 Caddy 挂载覆盖上游）避免升级后旧 service worker 缓存旧页面继续显示旧登录态；延迟页内刷新避免 activate 时重载中断旧页 | Playwright 验证 SW active、登录/登录态持久化、旧页面刷新；`curl /sw.js` 验证 `no-cache`/`attachment` |
| 开箱配置 | 重写 `.env.example`（必填 `PI_ROAM_TASK_HOST`、全部配置默认注释、API key/workspace 占位）；新增 `scripts/bootstrap.sh`（生成 `.env` 600、随机 key、公网 host 校验/检测、`work` 权限）；入口脚本自动派生 `PI_PUBLIC_HOST=<host>:<port>`；compose 固定 `caddy:2.11.9`、新增 `pi-roam` healthcheck 并 `depends_on: service_healthy` | `sh -n`、`docker compose config -q`、临时目录 fresh bootstrap + 幂等重跑（权限 600、`work` 775、随机 key 不重复），`docker compose up -d --build` 后 `docker compose ps` 均 healthy/running |
| 容器诊断路径 | `PI_DATA_DIR`/`PI_ROAM_OWNER_PASSWORD_FILE` 实际路径遵循度修复（`set-owner-password.mjs` 不再硬编码 `/data/pi`）；owner-login localStorage 增加 try/catch；健康检查与 Host 准入文档补充 | `node --check`，容器内设置密码到实际卷路径实测，`/health` 通过 Caddy 200 |
| 文档 | 重写 `README.md`；更新 `docs/deploy.md`（默认 Caddy、端口/证书/ACME、`PI_PUBLIC_HOST` 派生与反代示例、密码/owner link、升级/回滚/排障）；`docs/api.md` 改为 HTTPS Base URL 与示例；新增 `plugins/owner-login/README.md`；更新 nginx/test README | 全仓 grep 清理过时 `tasks.internal`/`127.0.0.1:8799`/示例旧 key 引用；`docker compose config` 校验 |

**本轮残余风险/说明**

- 公网 IP 短生命周期证书依赖 80/tcp 公网可达与 Let's Encrypt 频率限制；内网/私有 IP 需域名或自定义 CA（已写入部署文档）。
- `caddy:2.11.9` 若本地/构建环境无法拉取，可自行 docker tag 匹配的 2.11+ 镜像；compose 的 `/sw.js` 来自仓库 `deploy/sw.js`，升级 Pi 源码时需同步。
- 本轮 UI 验证覆盖登录/跳转/SW 激活与 API health，不等同于完整视觉回归；真实第三方模型/provider 仍需按部署环境验收。

## 7. 2026-12-24 `.env` 零配置开箱即用增量审查

目标：全新机器不创建 `.env`、不手填 host、key、workspace，直接 `docker compose up -d --build` 即可访问 `/login` 并调用任务 API；已有显式 `.env` 不得被覆盖。

### 7.1 实现与修复

| 编号 | 位置 | 变更 | 验证 |
| --- | --- | --- | --- |
| Z1 | `docker-compose.yml` | `.env` 改为可选 `env_file`（`required: false`）；新增一次性的 `work-init` 服务为 `./work` 准备 uid 10001 权限；`pi-roam` 依赖其成功完成，`caddy` 依赖健康检查 | 删除 `.env` 后 `docker compose config -q` 通过；临时栈 `work-init Exited 0`，`work` 为 `10001:10001 755/775` |
| Z2 | `scripts/entrypoint.sh` | 自动解析 `PI_ROAM_TASK_HOST`（显式值 > `PI_PUBLIC_HOST` 主机部分 > 公网 IPv4 检测：`api.ipify.org` → `ifconfig.me/ip` → `ipv4.icanhazip.com`）；自动派生 `PI_PUBLIC_HOST=<host>:<port>`；拒绝 `0.0.0.0`/`localhost`/带协议/带端口等非法 host | 无 `.env` 临时栈输出 `using public host 120.79.244.188`，健康检查经 Caddy 返回 200 |
| Z3 | `scripts/entrypoint.sh` | 自动 API key：无任何 key 配置且 `PI_ROAM_TASK_AUTO=1` 时生成 48 位 hex key，保存 `/data/pi/task-api-key`（0600）并注入 `PI_ROAM_TASK_KEYS=[{name:"default",workspace:"auto"}]`；`.env.example` 的 key/workspace 占位符也自动补全；已有显式 key 不覆盖 | 无 `.env` 临时栈首次日志输出 `auto-generated task API key` 一次；重启恢复 `using auto task API key from /data/pi/task-api-key`；自动 key 调 API 202，错误 key 401 |
| Z4 | `plugins/roam-task/server.ts` | `workspace: "auto"` 懒创建默认 Project **Tasks**（`/workspace`，owner 执行）；workspace id 持久化到 `$PI_DATA_DIR/roam-task-workspace`（0600），重启复用；并发创建用内存 Promise 合并；占位符密钥（`REPLACE_WITH_RANDOM_API_KEY`）永不接受 | 临时栈 POST 任务 202 并创建 Project `Tasks`；重复/重启后复用同一 workspace 不新建；`X-API-Key` 错误 401 |
| Z5 | `plugins/roam-task/server.ts` | 初版复用已有 workspace 时错误读取了 `things.workspaces`（`Things` facet 未暴露该属性）；改用 `things.archivedOf({workspaces:[id]})` 检查未归档 | 临时栈第二次启动日志 `auto workspace: using Project ...`；重启任务可继续派发 |
| Z6 | `deploy/caddy-entrypoint.sh` + `deploy/Caddyfile` | Caddy 独立解析同一 host（显式/`PI_PUBLIC_HOST`/公网检测），拒绝 `0.0.0.0`/`localhost` 等非法值后启用 ACME 短证书；挂载脚本替换原 entrypoint | `caddy-entrypoint.sh` 输出 `using PI_ROAM_TASK_HOST=120.79.244.188`；显式 `PI_ROAM_TASK_HOST=0.0.0.0` 返回错误退出码 1；HTTPS `/login` 302、`/` 200、health 200 |
| Z7 | `scripts/bootstrap.sh` | 仍支持显式 host 预生成 `.env`；补全公网 IP 检测 fallback（ipify/ifconfig/icanhaz），随机 key 从 32 位 hex 修正为 48 位 hex，与入口及文档一致 | 临时目录 `bootstrap.sh 120.79.244.188`：`.env` 权限 600、key 长度 48 全 hex、host 正确、`work` 10001:10001 775 |
| Z8 | `.env.example` / `README.md` / `docs/deploy.md` / `docs/api.md` / `plugins/roam-task/README.md` | 文档统一为“无 `.env` 可启动、自动 host/key/auto workspace、`task-api-key` 取回方式、`PI_ROAM_TASK_AUTO=0` 关闭自动配置” | 全仓 grep 过时必填/占位符/32 位 hex/旧部署步骤；文档声明的路径与权限和容器实测一致 |

### 7.2 零配置端到端实测（无 `.env`）

- 临时目录仅复制 compose 与部署脚本，不创建 `.env`：`docker compose up -d --no-build work-init pi-roam` 成功；`work-init` 退出 0；`/workspace` 对 uid 10001 可写。
- 入口生成 host `120.79.244.188`、`PI_PUBLIC_HOST=120.79.244.188:8799`、自动 key 文件（600，48 hex）；日志提示 `auto-generated task API key` 一次。
- `POST /x/roam.task/v1/tasks` 用 `Authorization: Bearer <auto key>` 返回 202；日志创建 Project `Tasks` 并写 `roam-task-workspace`（600）；相同 `requestId` 重放返回 200 `duplicate: true`；错误 key 401。
- 重启 `pi-roam` 后复用自动 key 和 Project，不重复建 workspace。
- 复制 `.env.example` 为 `.env`（host/key/workspace 仍为占位符）路径同样可启动：入口自动检测 host、生成/替换 key、workspace 归一为 `auto`，任务 API 202；`.env` 中显式配置时不触发自动覆盖。
- 临时栈、卷、临时目录已清理；生产栈已重建到新镜像（`pi-roam:latest` sha256 `07b35fab...`），HTTPS `/x/roam.task/v1/health` 200、`/login` 302、`/` 200，现有 `.env` API key 调 `GET /tasks` 200，Caddy 无新增错误。

### 7.3 本轮残余风险与边界

- 自动 host 依赖容器可访问公网 IP 检测端点；多网卡、NAT、IPv6 或检测服务不可用时需显式设置 `PI_ROAM_TASK_HOST` 或运行 `bootstrap.sh <host>`（文档已写）。
- 自动生成的 API key 打印在首次启动日志一次并保存在数据卷；生产环境需限制 `docker logs` 访问权限。
- 自动 workspace 名称固定 **Tasks**，目录为共享 `./work`（`/workspace`）；如需自定义 Project 或任务隔离，请在 `.env` 显式配置对应 workspace id。
- 无 `.env` 时默认 `PI_ROAM_TASK_AUTO=1` 自动配置；设为 `0` 且没有任何显式 key 时 API 全部 401（安全关闭自动配置，文档已写）。
- 真实第三方模型 provider 仍未在本轮自动化中调用；任务会进入 `failed`（idle 超时）直至在 UI 配置模型 key/provider。

## 8. 登录实现复核与精简（复核并取代第 5 节旧登录描述）

结论：密码登录保留，但原实现偏重且有两个实际边界问题；已精简为单文件小插件 + 71 行设置脚本。

| 发现 | 处理 |
| --- | --- |
| 单客户端限流取 `X-Forwarded-For` 第一段；Caddy 追加真实来源后第一段可被客户端伪造，绕过单 IP 限流 | 改取最后一跳（Caddy 追加的真实来源）或 `remoteAddress` |
| 全局 15 分钟 30 次失败锁 5 分钟：攻击者可从多 IP 故意打满，锁死 owner 密码登录（自伤 Dos） | 移除全局锁，保留单客户端 15 分钟 5 次失败锁 5 分钟；密码仍为 12+ 位 scrypt |
| 浏览器 UA 解析 25 行、Pi tokens CSS 大段手写、自定义凭据元数据/复杂参数边界检查 | 标签简化为 `Owner password · <浏览器>`；样式改极简系统字体并支持深色；凭据只保留 kdf/N/r/p/keylen/salt/hash 并做必要范围校验 |
| `set-owner-password.mjs` 支持 `--password`/`--stdin`/`--out` 等多种参数且有未使用的 `version/updatedAt/digest` | 改为 71 行：TTY 隐藏输入或 stdin 一行；固定 `$PI_DATA_DIR/owner-login.json`；去掉命令行密码（避免 shell history/进程列表泄露）与无用字段 |
| `PI_ROAM_OWNER_PASSWORD_FILE` 与 `PI_ROAM_OWNER_LOGIN_OVERWRITE` 额外开关；镜像升级后数据卷旧 owner-login 插件不会自动更新 | 固定 `$PI_DATA_DIR/owner-login.json`；入口每次启动从镜像同步 owner-login 插件；移除两个环境变量 |
| 读取凭据文件解析错误返回 `unconfigured`，UI 把 `unavailable`/`bad-request` 都显示为密码错误 | 读取解析失败返回 `unavailable`；页面区分限流/未配置/服务不可用/请求无效/密码错误 |
| 登录页依赖 `/fonts/...`、`/tokens.css`，离线内网缺静态资源时样式缺失 | 登录页只用自身 `login.css` 与系统字体 |

验证：`node --experimental-strip-types --check plugins/owner-login/server.ts`、`node --check scripts/set-owner-password.mjs`、`sh -n scripts/entrypoint.sh`、`docker compose config -q` 均通过；临时 `PI_DATA_DIR` 执行设置脚本得到 0600 哈希文件（字段 `kdf,N,r,p,keylen,salt,hash`，盐 16B、哈希 32B），短密码被拒绝；重建镜像并重启后入口自动同步 owner-login 插件，HTTPS `/login` 与登录页资源 200，健康检查 200。

后续补充：为部署方便，支持在 `.env` 设置 `PI_ROAM_OWNER_PASSWORD`（≥12 位，明文，优先级高于 `owner-login.json`，修改后需重建容器；会出现在容器 env/`docker inspect`）。未设置或为空时仍读取 `owner-login.json`；临时容器实测环境变量登录返回 token 并跳 `/`，错误密码返回 403 `bad-password`。

## 9. 零配置首次任务模型预检与默认 Project 模型继承（2026-12-24）

用户要求只优化“零配置首次任务”这一项，不增加冷启动预热（保留第一项，未做第二项）。

| 编号 | 位置 | 变更 | 验证 |
| --- | --- | --- | --- |
| P1 | `plugins/roam-task/server.ts` `createTask` | 新建任务行前、在 dispatch gate 内（幂等查询之后、`store.create` 之前）预检 `key.model ?? nearestDefaults(workspace).model`：先用 `SessionModels({ workspace, agents: "new" })` + `listOffers` 判断模型是否存在且当前提供 | 无模型：HTTP 409 `model not configured`；无效 provider/model：409 `model not offered`；`GET /tasks` 为空，不落任务行；已有幂等任务先返回 200 `duplicate: true` |
| P2 | `plugins/roam-task/server.ts` `createOrReadAutoWorkspace(root, model?)` | `workspace:"auto"` 首次创建默认 Project **Tasks** 时，若 key 配置了 `model` 则写入 `input.model`（成为 Session defaults），并在创建前校验模型在 Pi 根 workspace 可用；日志包含所用 model | 临时栈用 mock fixture 的真实 provider id 配置 key.model：创建 Project 日志带 model，POST 返回 202，任务完成 `status: "done"`；无效模型返回 409 且不创建 Project |
| P3 | `plugins/roam-task/server.ts` 预检错误映射 | 自动 Project 创建中的模型错误抛 `ModelPreflightError` 并映射为 JSON 409（`{error,message}`，不落任务）；其他预检失败返回 `{error,message,workspace}`；模型检查发生在任务落库前，修复配置后同一 `requestId` 可直接重试 | 临时栈无 model 首次调用：返回 409、无任务、日志含 `task rejected`；第二次用有效 model 重新请求成功（不同卷场景） |
| P4 | `README.md` / `docs/deploy.md` / `docs/api.md` / `plugins/roam-task/README.md` | 补充零配置首次任务流程：模型预检、409 两种错误、无任务行/不消耗幂等键、key.model 写入自动 Project、provider 为 Pi provider id、排障表 | 文档路径与插件 409 响应/日志含义一致 |

验证记录：
- `node --experimental-strip-types --check plugins/roam-task/server.ts` 通过。
- 临时栈（独立 network/volume，镜像 `pi-roam:latest` 挂载仓库插件 + `scripts/test/fixtures/models.json` + `scripts/test/mock-services.mjs`）：
  - 无 model 的 auto key：POST → `409 {"error":"model not configured",...}`，`GET /tasks` 为空，日志显示自动创建 Project Tasks 后任务被拒；
  - 不存在的 provider/model：POST → `409 {"error":"model not offered",...}`；
  - 用 setup-helper 取得真实 provider id（`bcdad3bb-3fe3-5a95-811a-84d5c7366101`）与 `mock-model`：auto Project 日志带 model，POST → 202，随后轮询为 `done`，`answer` 为 mock 响应。
- 测试临时容器/网络/卷已清理。
- 生产部署：`docker compose build pi-roam` 产出镜像 `sha256:cca18c34ff56750d2d2a13f90249972b849729458a6fa6836ec74f07df6c65e2`，`PI_ROAM_TASK_PLUGIN_OVERWRITE=1 docker compose up -d --force-recreate pi-roam` 后 `pi-roam` healthy、Caddy 未重启；HTTPS `/x/roam.task/v1/health` 200、`/login` 302；用生产 key 调 `GET /x/roam.task/v1/tasks?limit=1` 返回 200（既有任务正常返回）；容器内 `plugins/roam-task/server.ts` 已包含 `checkModelPreflight`（3 处），日志 `installed plugin into /data/pi/plugins/roam-task`。

### 9.1 本轮残余边界

- 模型 provider 仍必须在 Pi Roam 中真实配置（或由 UI 选择）；`provider` 字段是 Pi 内部 provider id，不是显示名。只优化“预检早报错 + 自动 Project 继承 key.model”，不自动创建/猜测 provider。
- 已持久化的旧自动 Project 不会被重写默认模型：若它未设模型，仍返回 409；需在 UI 为其设置 Session defaults，或删除 `/data/pi/roam-task-workspace` 后用带 `model` 的 key 重新创建（或显式配置 workspace id）。
- 显式 workspace 的 key.model 不写回该 Project 的 Session defaults，只用于本 key 派发的会话（模型仍须在 Project 可用）；其他 key 不受影响。
- 预检在任务行落库前执行，自动 Project 可能已先创建/持久化（尤其无 model 的首次调用）；这不影响任务重试。
- 冷启动预热（第一项之外的“预加载首屏/模型”）按用户要求未做。
