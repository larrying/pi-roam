# pi-roam 全量 review 覆盖矩阵

> 目标：逐文件 review 自有代码与文档，并通过真实容器 HTTP 调用验证全部 API、状态/配置分支。
> 本文件随 review / 测试 / 修复结果更新。

## 1. 代码文件审查清单

| 路径 | 内容 | 审查结论 |
| --- | --- | --- |
| `plugin/server.ts` | HTTP 路由、鉴权、存储、队列、后台循环、回调、审计、配置读取 | 详见第 4 节缺陷与修复 |
| `plugin/contract.ts` | TaskView / AuditView schema、TaskBoard remote 契约 | 通过：schema 边界与 server 输出一致；TaskBoard 仅 admitOwner |
| `plugin/web.tsx` | 所有者 Tasks 面板 | 发现：展开详情的异步 events 响应存在过期覆盖/失败无提示（F11） |
| `plugin/messages.ts` | 面板英文文案 | 通过：所有引用 key 均有英文文案 |
| `plugin/plugin.ts` / `plugin/plugin.json` / `plugin/package.json` | 插件标识、版本、依赖与检查脚本 | 通过：名称/版本/scripts 一致（`npm run check` 已通过） |
| `plugin/README.md` | 插件说明 | 发现：requires 漏写 `pi.coding`、幂等键未写 workspace 作用域（F13） |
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
| F1 | 高（安全/隔离） | `plugin/server.ts` `createTask`/`TaskStore.find` | 幂等查找未按 workspace 作用域，跨 workspace 相同 source+requestId 会返回其他租户任务 | 已修复；api-test 跨 workspace 幂等/隔离用例通过 |
| F2 | 高（可用性） | `plugin/server.ts` `refreshTask` | 模型/agent 失败后任务停在 running/working 永不终态，占用并发槽位并阻塞后续任务 | 已修复（idle 超时 failed）；api-test 失败后释放槽位用例通过 |
| F3 | 高（状态机/竞态） | `plugin/server.ts` dispatch/cancel | dispatch 过程中 cancel 被后续 submitted/running 覆盖，任务复活 | 已修复（in-flight 等待 + terminal sticky + 终态重读）；竞态 6/6 通过 |
| F4 | 中（竞态） | `plugin/server.ts` `createTask` | 幂等查找原在 dispatch gate 外，并发同 requestId 可创建两行 | 已修复；10 并发同 requestId 仅 1 行 |
| F5 | 中（配置/安全） | `plugin/server.ts` `readConfig`/`modelFrom`/`keyFrom` | model 的 provider/model/thinking 不校验；单 key 模式绕过 key 长度/name/workspace 校验；重复 key name/secret 导致调度/验签歧义；`MAX_ACTIVE=""` 被解析成 0（不限并发） | 已修复；重复 name/无效 thinking/短 key/MAX_ACTIVE 空值场景通过 |
| F6 | 中（数据） | `plugin/server.ts` `resultFor` | result JSON 直接按 50k 字符截断可能产生非法 JSON，导致已解析的 result 变 null | 已修复（裁剪 changedFiles 保合法 JSON）；HUGE 用例通过 |
| F7 | 中（契约） | `plugin/server.ts` `dispatchTaskNow` | 先 `setSession` 后 `setStatus submitted`，dispatch 窗口内 GET 可看到 `status=queued` 但 `session!=null`，与文档“queued 尚无会话”不符 | 已修复（markSubmitted 原子写 session+submitted）；8 轮探测 0 次部分状态 |
| F8 | 中（可用性） | `plugin/server.ts` `refreshTask` catch | worker 不可用/answer 持续抛错时只回传 error，不终结任务（槽位泄漏） | 已修复（超过 idleFail 标记 failed）；worker kill 端到端恢复用例通过（runner 重启 worker 后任务完成/上限兜底） |
| F9 | 低（竞态） | `plugin/server.ts` `setStatus`/`refreshTask` | 终态 sticky 拦截并发写入后，调用方仍返回旧推算行并写审计，可能出现重复/矛盾审计与 GET 状态短暂不一致 | 已修复（setStatus 返回前态；并发 GET+cancel 审计唯一） |
| F10 | 低（校验） | `plugin/server.ts` `parseCreate` | 纯空白 title 未按缺省处理，产生空白会话名 | 已修复（trim 空回退 prompt 首行）；用例通过 |
| F11 | 低（UI） | `plugin/web.tsx` `toggleDetails` | 快速切换详情时旧 events 响应覆盖新任务；events 请求失败无错误提示 | 已修复（请求序号守卫+错误显示）；plugin check/编译通过（无浏览器 E2E，见边界） |
| F12 | 低（配置一致性） | `plugin/server.ts` `readConfig` | 单 key 模式非法 callback/model 仅忽略而数组模式跳过整个 key，行为不一致 | 已修复（单 key 非法项整体忽略并告警）；场景通过 |
| F13 | 低（文档） | `plugin/README.md`、`README.md`、`docs/deploy.md`、`docker-compose.yml` | requires 漏 `pi.coding`、幂等键未写 workspace 作用域、v1.11.0 无 `login` 命令/入口参数的说明不一致 | 已修复并同步文档 |
| F14 | 低（API 边界） | `plugin/server.ts` 路由 id 参数 | 超长/异常 id 直接传给 TaskStore schema，可能返回 500 而非 404/400 | 已修复（>100 字符直接 404）；用例通过 |
| F15 | 高（容器/权限） | `Dockerfile` runtime `VOLUME` | 未创建/chown `/home/pi/.config/pi`，Docker 初始化 named volume 为 root:root 0755，user `pi`（10001）不可写（agents 的 AGENTS.md/mcp.json/skills/prompts 目录） | 已修复（mkdir + chown pi:pi）；container-checks 双卷可写测试通过 |
| F16 | 中（配置） | `plugin/server.ts` `countFrom`/单 key/array key | 纯空白字符串（如 `MAX_ACTIVE=" "`、`IDLE_FAIL_MS=" "`、空白 key）被解析成 0 或通过校验：导致无限并发 / idle 看门狗关闭；与 F5 同类但漏 trim | 已修复（trim 空白回退默认/拒绝空白 key）；config-maxactive/idlefailws/wskey 场景通过 |
| F17 | 低（文档） | `docs/api.md`/`README.md`/`plugin/README.md` | 暂未提供列表仍写每 key 速率限制未实现；架构图/API 表/POST 字段仍写 `(source, requestId)` 而非 `(workspace, source, requestId)` | 已修复并全文核对 |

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
