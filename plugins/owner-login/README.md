# owner-login 插件

给单 owner 的 Pi Roam 部署加一个固定入口的密码登录页，避免每台新设备都要回终端复制一次性 owner link。

## 功能

- 登录页：`https://<host>:8799/login`（Caddy 302 到 `/_pi-roam/sign-in/owner-password/`）。
- 密码来源：优先 `PI_ROAM_OWNER_PASSWORD` 环境变量（可直接写在 `.env`，≥12 位明文，修改后需重建容器）；未设置时读取 `$PI_DATA_DIR/owner-login.json`（默认 `/data/pi/owner-login.json`），由 `scripts/set-owner-password.mjs` 用 scrypt 哈希生成，权限 0600，不保存明文。
- 登录成功复用 Pi 正常 browser 会话（默认 400 天），页面把 token 写入 localStorage 的 `pi.sign-in` 并跳 `/`。未登录访问 `/` 自动跳 `/login`；已登录访问 `/login` 自动回 `/`。
- 限流（内存态）：同一客户端 15 分钟内连续失败 5 次锁定 5 分钟，成功登录清除计数。客户端地址取 `X-Forwarded-For` **最后一跳**（Caddy 追加的真实来源）或 `remoteAddress`。
- 保留 Pi 原生 owner link 作应急：`docker compose exec pi-roam pi-roam login --link --dir /data/pi`。

## 设置/重置密码

```sh
docker compose exec pi-roam node /opt/pi-roam/scripts/set-owner-password.mjs
```

交互输入密码（≥ 12 位，不回显）；无 TTY 时从 stdin 读一行（方便脚本；不要把密码放在命令行参数里）。脚本只写哈希文件，立即生效；已有浏览器会话不受影响，需要时在 **Settings → Sign-ins and security** 撤销设备。

## 部署

- 镜像构建时复制到 `/opt/pi-roam/plugins/owner-login`，入口脚本每次启动都会同步到 `$PI_DATA_DIR/plugins/owner-login`；重建镜像并 `docker compose up -d` 即可升级，无需额外开关。
- Caddy 负责 `/login` 302 与 TLS；必须配置 `PI_ROAM_TASK_HOST`。自有 nginx 反代需自行复制 `/login` 跳转，并保证 `/chord` WebSocket 与 Host 头转发（见 `deploy/nginx.conf.example`）。
- 生产必须 HTTPS；remote origin 的 cookie 带 Secure，明文 HTTP 无法登录。
- 浏览器需允许 localStorage；被禁用时登录页会显示错误提示。

## 验证

```sh
curl -sSI https://<host>:8799/login | head
curl -sS  https://<host>:8799/x/roam.task/v1/health
```

设置密码后打开 `https://<host>:8799/login`，登录应跳回首页；清除 localStorage 后访问 `/` 应自动回 `/login`。
