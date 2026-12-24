# BSP 九周冲刺计划 · 带登录与云同步的私有部署版

`bsp-linux-plan.html` 原本把勾选、学习记录、主题只存在浏览器 `localStorage` 里。现在增加了一个零第三方依赖的 Node.js 服务端，并自带 Docker Compose 部署方案：

- **登录保护**：登录后才能访问学习计划页面；账号密码只有一份，只有你知道密码。
- **云端保存**：进度保存在服务器的 `/data/state.json`（Docker 命名卷），任何设备登录同一账号都能看到。
- **多设备同步**：修改后约 0.2 秒自动上传；其他设备通过 SSE 实时推送（断线时每 20 秒轮询兜底），并做了三方合并 + 乐观锁，两台设备同时改不同任务不会互相覆盖。
- **离线可用**：断网时修改先存本机缓存，恢复连接后自动补传。
- **一键 HTTPS**：`docker compose up -d --build` 同时启动应用和 Caddy，自动申请/续期 Let's Encrypt 证书。
- 原有的「导出进度 JSON / 导入进度 / 重置进度」全部保留。

## 文件结构

```
bsp-linux-plan.html        学习计划页面（已接入服务器同步）
public/login.html          登录页
server.js                  服务端（HTTP + 登录 + 进度 API + SSE，零第三方依赖）
scripts/setup.mjs          初始化脚本：设置用户名/密码/域名，生成 .env
Dockerfile                 应用镜像（node:22-alpine，非 root 用户运行）
docker-compose.yml         编排：app + caddy + 一次性 setup 工具
Caddyfile                  Caddy 配置（自动 HTTPS + SSE）
.dockerignore              构建镜像时排除 .env、data 等
.env                       初始化后生成（密钥，不要提交/外传）
package.json
deploy/study-plan.service  不用 Docker 时的 systemd 服务示例
```

---

## 一、Docker Compose 部署（推荐）

下面以 Ubuntu 22.04/24.04、项目放在 `/opt/study-plan`、域名 `study.example.com` 为例。

### 0. 准备工作

1. **服务器已安装 Docker Engine 和 Compose 插件**（Compose v2，命令是 `docker compose`）：

   ```bash
   docker --version            # 需要 20.10+
   docker compose version      # 需要 v2
   ```

   没装的话用 Docker 官方脚本安装：

   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker "$USER"   # 重新登录后生效，之后可省略 sudo
   ```

2. **域名解析**：在 DNS 服务商处添加 A 记录（有 IPv6 再加 AAAA），把 `study.example.com` 指向服务器公网 IP。
3. **防火墙 / 云安全组**：放行 TCP **80** 和 **443**（Caddy 申请证书和跳转 HTTPS 需要 80；443/UDP 可选，用于 HTTP/3）。**不需要**放行 3000 端口。
4. **上传项目文件**到服务器（不要上传本机的 `data/`，`.env` 在服务器上生成）：

   ```bash
   # 在本机执行示例
   ssh user@你的服务器 'sudo mkdir -p /opt/study-plan && sudo chown $USER /opt/study-plan'
   scp -r bsp-linux-plan.html server.js package.json public scripts \
          Dockerfile docker-compose.yml Caddyfile .dockerignore README.md \
          user@你的服务器:/opt/study-plan/
   ```

### 1. 生成 `.env`（设置登录账号、密码、域名）

```bash
cd /opt/study-plan
docker compose --profile setup run --rm --build setup
```

按提示依次输入：

1. **登录用户名**（默认 `admin`，可以改成只有你知道的名字）
2. **登录密码**（至少 8 位，输入时不显示；需要输入两次确认）
3. **访问域名**：填 `study.example.com`（只填主机名，不带 `http://` 和路径）；仅本机试用可以直接回车留空

脚本会在当前目录生成 `.env`：密码只保存为 scrypt 哈希，同时生成随机 `SESSION_SECRET`。`setup` 服务是一次性的，运行完容器自动删除。

> **关于文件权限**：如果当前用户能直接运行 `docker`（在 `docker` 组里），建议这样运行，让生成的 `.env` 归你本人所有、方便以后编辑：
>
> ```bash
> HOST_UID=$(id -u) HOST_GID=$(id -g) docker compose --profile setup run --rm --build setup
> ```
>
> 如果前面要加 `sudo`，写成 `sudo HOST_UID=$(id -u) HOST_GID=$(id -g) docker compose ...`。忘了加也没关系，之后执行一次 `sudo chown "$USER:$USER" .env` 即可。

### 2. 启动

```bash
docker compose up -d --build
docker compose ps
```

- 首次启动会构建镜像、拉取 `caddy:2-alpine`，等 `app` 健康检查通过后启动 `caddy`。
- 查看日志：`docker compose logs -f app` / `docker compose logs -f caddy`。
- Caddy 日志出现 `certificate obtained successfully` 表示 HTTPS 证书已签发；刚启动时通常几秒到几十秒。只要域名已解析到本机、80/443 已放行，签发失败 Caddy 会自己重试。

### 3. 访问

浏览器打开 `https://study.example.com`：未登录会跳转到 `/login`，登录后进入学习计划。右上角显示「已同步」，换一台设备/浏览器登录同一账号即可看到相同进度。

验证服务状态：

```bash
curl -fsS https://study.example.com/healthz     # 应返回 {"ok":true}
docker compose ps                              # app 为 healthy，caddy 为 running
```

### Caddy 是怎么配置的

`docker-compose.yml` 里的 `caddy` 服务直接挂载项目目录下的 `Caddyfile`：

```caddyfile
{$DOMAIN:localhost} {
	reverse_proxy app:3000 {
		# 关闭响应缓冲，保证 /api/events 的 SSE 实时推送立即到达浏览器
		flush_interval -1
	}
}
```

- **`{$DOMAIN:localhost}`**：站点地址取自 `.env` 里的 `DOMAIN`（由 compose 传进容器）；Caddy 会自动向 Let's Encrypt 申请并续期证书，并把 HTTP 自动 301 跳转到 HTTPS。
- **`reverse_proxy app:3000`**：通过 compose 内部网络把请求转发给 `app` 容器，不需要把 3000 暴露到公网。
- **`flush_interval -1`**：关闭响应缓冲，否则 Caddy 可能攒一批数据才发给浏览器，导致其他设备的勾选更新延迟。
- 证书和账户信息保存在命名卷 `caddy_data` 里，重启/重建容器不会重新申请（注意 Let's Encrypt 有频率限制，不要频繁删这个卷）。

**修改域名**：编辑 `.env` 里的 `DOMAIN=...`，然后执行 `docker compose up -d`（会重建 `caddy` 使其读到新域名；不需要加 `--build`）。

**没有域名、只想本机试试**：`DOMAIN` 留空，Caddy 会以 `localhost` 运行并使用自签证书；只能在服务器本机执行 `curl -k https://localhost/healthz`，或在本机 Docker Desktop 上访问 `https://localhost`（浏览器会提示证书不受信任，继续访问即可）。通过公网 IP 访问会报证书错误，属于正常现象。

### 如果服务器上已经有 Caddy / Nginx

只想用宿主机上现成的反向代理（比如已经占了 80/443），**不要启动自带的 `caddy` 服务**，只启动 `app`：

```bash
docker compose up -d --build app
```

`app` 只绑定在宿主机 `127.0.0.1:3000`（不是 `0.0.0.0`），公网无法直接访问，只有本机上的反向代理能连进来。

**宿主机 Caddy**：

```caddyfile
study.example.com {
	reverse_proxy 127.0.0.1:3000 {
		flush_interval -1
	}
}
```

改完执行 `sudo systemctl reload caddy`（或 `caddy reload`）。

**宿主机 Nginx**：

```nginx
server {
    listen 443 ssl http2;
    server_name study.example.com;
    # ssl_certificate / ssl_certificate_key 略（可用 certbot 申请）

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;          # 让 SSE 实时推送立即生效
        proxy_read_timeout 75s;
    }
}
```

> 之后再执行 `docker compose up -d`（不带服务名）会把自带的 `caddy` 也拉起来，可能因为 80/443 被占用而报错；请始终用 `docker compose up -d app`，或者先把 `docker-compose.yml` 里的 `caddy` 服务删掉/注释掉。
>
> 如果宿主机 3000 端口已被占用，把 `docker-compose.yml` 中 `127.0.0.1:3000:3000` 左侧改成其他端口（如 `127.0.0.1:3001:3000`），并同步修改反向代理的上游地址。

### 常用运维命令

```bash
# 查看状态 / 日志
docker compose ps
docker compose logs -f app
docker compose logs -f caddy

# 更新代码（替换文件后重新构建并启动，.env 和数据卷不受影响）
docker compose up -d --build

# 重置密码 / 修改用户名 / 修改域名（会自动保留原 .env 里的其它配置）
docker compose --profile setup run --rm --build setup
docker compose up -d          # 让 app/caddy 重新读取 .env；所有设备需重新登录

# 备份进度（state.json 是当前数据，state.json.bak 是上一版）
mkdir -p backup
docker compose exec -T app cat /data/state.json     > backup/state-$(date +%F).json
docker compose exec -T app cat /data/state.json.bak > backup/state-$(date +%F).bak.json

# 恢复进度（把备份文件灌回容器，然后重启应用）
docker compose exec -T app sh -c 'cat > /data/state.json' < backup/state-2026-01-01.json
docker compose restart app

# 停止（保留数据和 .env）
docker compose down

# 彻底删除（包括进度数据和 Caddy 证书卷，谨慎！）
docker compose down -v
```

每次运行 `setup` 都会重新生成 `SESSION_SECRET`，因此重置密码后所有已登录设备都会被登出，需要重新登录。数据在命名卷里（默认项目名 `study-plan` 对应 `study-plan_study_data`），只要不执行 `down -v` 就不会丢。

### Docker 部署常见问题

| 现象 | 排查 |
| --- | --- |
| `docker compose up` 报 `port is already allocated` / `address already in use` | 80 或 443 被占用：停掉占用服务，或改用「宿主机已有反向代理」方式只启动 `app` |
| Caddy 日志反复出现证书申请失败 | 确认域名 A/AAAA 已解析到本机（`dig +short study.example.com`）、安全组/防火墙放行 80 和 443、`.env` 里 `DOMAIN` 拼写正确且已执行 `docker compose up -d` |
| `app` 一直重启，日志提示 `AUTH_PASSWORD_HASH 格式不正确` 或 `缺少 SESSION_SECRET` | 没有生成 `.env`，或 `.env` 不在 `docker-compose.yml` 同目录；重新执行第一步的 `setup` |
| `setup` 报 `permission denied` 写 `.env` | 项目目录归 root 所有；用 `sudo docker compose ...` 运行，或先 `sudo chown -R "$USER:$USER" /opt/study-plan` |
| 登录页能打开但登录后立刻退回登录页 | 确认从 `https://域名` 访问而不是 `http://IP:3000`；清掉 `.env` 里被手工改坏的 `COOKIE_SECURE` 之类配置（compose 中固定使用 `auto`） |
| 改了 `.env` 不生效 | `docker compose up -d` 让容器用新环境变量重建（仅 `docker compose restart` 不会重新读取 `.env`） |

---

## 二、不用 Docker：Node.js + systemd（备选）

如果服务器不想装 Docker，可以直接用 Node.js 18+（推荐 20/22 LTS）运行，不需要 `npm install`，没有任何第三方依赖；用 Bun 也可以（`bun server.js`）。

```bash
# 1. 安装 Node.js 22（Ubuntu/Debian，NodeSource 官方源）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v   # 确认 >= 18

# 2. 上传文件到 /opt/study-plan 后，初始化并试运行
cd /opt/study-plan
npm run setup       # 设置用户名/密码；域名可以留空
npm start           # 确认能启动；Ctrl+C 停止

# 3. 用 systemd 常驻
sudo useradd --system --home /opt/study-plan --shell /usr/sbin/nologin studyplan
sudo chown -R studyplan:studyplan /opt/study-plan
sudo cp /opt/study-plan/deploy/study-plan.service /etc/systemd/system/study-plan.service
# 如果启用了独立用户，取消 service 文件里 User=/Group= 两行的注释
sudo systemctl daemon-reload
sudo systemctl enable --now study-plan
sudo systemctl status study-plan
sudo journalctl -u study-plan -f

# 4. 重置密码后重启
sudo systemctl restart study-plan
```

然后在宿主机上装 Caddy（`sudo apt install caddy` 或官方源），`/etc/caddy/Caddyfile` 写：

```caddyfile
study.example.com {
	reverse_proxy 127.0.0.1:3000 {
		flush_interval -1
	}
}
```

并把 `.env` 改成：

```ini
HOST=127.0.0.1      # 只监听本机，由反向代理对外提供服务
TRUST_PROXY=1       # 按 X-Forwarded-For 的真实 IP 做登录限流
COOKIE_SECURE=auto  # 检测到 HTTPS 时自动给 Cookie 加 Secure，保持 auto 即可
```

改完执行 `sudo systemctl restart study-plan` 和 `sudo systemctl reload caddy`。Nginx 配置同上文「宿主机 Nginx」一节。

直接 `npm start` 时的数据保存在项目目录的 `data/state.json`（自动保留上一版到 `state.json.bak`），备份/迁移直接复制 `data/` 即可。

---

## 配置项（`.env`）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AUTH_USERNAME` | `admin` | 登录用户名 |
| `AUTH_PASSWORD_HASH` | 无（必填） | `setup` 生成的 scrypt 哈希（`scrypt:N:r:p:salt:hash`） |
| `SESSION_SECRET` | 无（必填） | 会话签名密钥（≥32 字符）；每次运行 `setup` 都会随机重新生成，旧登录全部失效 |
| `DOMAIN` | 空 | Docker Compose 中 Caddy 使用的域名；留空回退 `localhost`（自签证书） |
| `PORT` | `3000` | 监听端口（非 Docker 模式） |
| `HOST` | `0.0.0.0` | 监听地址（非 Docker 模式；套反向代理时建议 `127.0.0.1`） |
| `DATA_DIR` | `./data` | 进度数据目录（非 Docker 模式） |
| `SESSION_TTL_DAYS` | `30` | 登录状态保持天数（Docker / 非 Docker 都生效） |
| `COOKIE_SECURE` | `auto` | `auto` / `true` / `false`，HTTPS 下 Cookie 的 Secure 属性（非 Docker 模式） |
| `TRUST_PROXY` | `0` | 置 `1` 时信任 `X-Forwarded-For` 的最后一项（仅在反向代理后面开启；非 Docker 模式） |

> Docker Compose 中，`app` 容器的 `HOST=0.0.0.0`、`PORT=3000`、`DATA_DIR=/data`、`TRUST_PROXY=1`、`COOKIE_SECURE=auto` 由 `docker-compose.yml` 固定传入（它前面始终有 Caddy/Nginx 反向代理），`.env` 里的同名项只影响非 Docker 模式。`.dockerignore` 已排除 `.env` 和 `data/`，密钥不会被打进镜像。

## 安全说明

- 未登录访问 `/` 会 302 到 `/login`，学习计划 HTML、进度接口、SSE 都要求有效会话；`/healthz` 仅返回 `{"ok":true}`。
- 密码用 scrypt（N=16384, r=8, p=1）加盐哈希保存，校验用常量时间比较；Cookie 为 `HttpOnly + SameSite=Lax + 签名`，默认 30 天有效；退出登录会立即注销当前会话并断开其 SSE 连接。
- 同一 IP 连续输错 5 次密码会锁定 15 分钟（内存计数，重启清零）。开启 `TRUST_PROXY` 时只取 `X-Forwarded-For` 的最后一项（由最近一层反向代理追加），客户端伪造前面的内容无法绕过限流。
- 状态变更接口要求 `Content-Type: application/json` 并使用同源 Cookie，配合 `SameSite=Lax` 防 CSRF；页面带 CSP、`X-Frame-Options: DENY`、`nosniff` 等响应头。
- Docker 部署时 `app` 只绑定宿主机 `127.0.0.1:3000`，公网只暴露 Caddy 的 80/443（自动 HTTPS）；容器内以非 root 用户 `node` 运行。
- 公网访问务必通过 HTTPS；`.env` 与 `data/` 不要提交到 Git 或分享给别人。

## 同步细节（便于排查）

- `GET /api/state` 返回 `{rev, updatedAt, state}`；`PUT /api/state` 提交 `{baseRev, state}`，`baseRev` 不等于服务器当前 `rev` 时返回 `409` 和服务器最新状态，客户端重新合并后重试；`GET /api/events` 是 SSE 推送。
- 客户端在本机 `localStorage` 中保留三份缓存：当前状态 `bsp9w.v1`、上次同步快照 `bsp9w.base.v1`、版本号 `bsp9w.rev.v1`。旧版本页面留下的本地进度会在首次登录时自动合并上传到服务器。
- 页面右上角「已同步 / 同步中… / 未连接」显示同步状态；断线时「总览」下方会出现提示条和「立即重试」按钮。
