# BSP 春招学习计划（云端持久化版）

基于 **FastAPI + SQLite + Docker Compose** 改造的单容器部署方案，仅监听宿主机本地端口（默认 `127.0.0.1:8080`），可直接接入宿主机已安装的 **Caddy**。

## 目录结构

```text
study-plan/
├── bsp-spring-recruitment-plan.html   # 前端页面（兼容云端 API 与本地 file:// 打开）
├── backend/
│   ├── app.py                         # FastAPI 后端（静态页面 + REST API + SQLite）
│   └── requirements.txt
├── Dockerfile
├── docker-compose.yml                 # 绑定 127.0.0.1:${HOST_PORT:-8080}:8000，挂载 ./data
├── .env.example                       # 环境变量配置模板
└── data/                              # 运行后自动生成，存放 study.db 与 .session_secret
```

## 云服务器部署步骤

1. 将整个项目目录上传到服务器（例如 `/opt/study-plan`）。
2. 复制并修改环境变量文件：
   ```bash
   cp .env.example .env
   vim .env   # 务必修改 ADMIN_PASSWORD（按需修改 HOST_PORT）
   ```
3. 构建并后台启动容器：
   ```bash
   docker compose up -d --build
   ```
4. 验证本机服务健康状态：
   ```bash
   curl http://127.0.0.1:8080/healthz
   # 预期输出：{"status":"ok"}
   ```

## Caddy 配置参考

在宿主机的 `Caddyfile` 中增加反向代理即可（Caddy 会自动申请 HTTPS 并透传 `X-Forwarded-Proto`）：

```caddyfile
study.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

修改后重载 Caddy：

```bash
sudo systemctl reload caddy
```

## 使用说明

- **只读查看**：未解锁状态下可随时打开页面查看选课单与当前云端进度。
- **解锁打卡**：点击侧边栏「解锁云端打卡」（或直接点击任意复选框），输入 `.env` 中设置的 `ADMIN_PASSWORD`，验证通过后写入 `HttpOnly` Cookie，默认 30 天内免重复输入。
- **旧进度迁移**：若你之前在本地浏览器已打过卡，首次在云端解锁且云端为空时，侧边栏会自动出现「同步上云」按钮，一键导入本地缓存进度。
- **修改口令**：修改 `.env` 中的 `ADMIN_PASSWORD` 后执行 `docker compose up -d` 即可生效，旧登录 Cookie 会自动失效。

## 数据库备份建议

所有持久化数据都在 `./data/study.db`，建议添加一条 `crontab` 定时热备份（使用 SQLite `.backup` 避免 WAL 模式下直接 `cp` 出现不一致）：

```bash
0 4 * * * sqlite3 /opt/study-plan/data/study.db ".backup '/opt/backups/study-$(date +\%F).db'"
```
