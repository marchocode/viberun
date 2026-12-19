# VibeRun

VibeRun 是一个自托管的 AI 应用部署平台。管理员在浏览器里描述需求，pi Agent 在独立工作区编写代码和 Dockerfile，控制面在同一台服务器上构建并启动容器。健康检查通过后，对话中会出现应用链接和日志入口。

适合单管理员管理可信项目。控制面和网关能访问宿主机 Docker API，业务容器共享网络。部署前请阅读[安全边界](#架构与安全边界)。

[一键安装](#一键安装) · [部署第一个应用](#部署第一个应用) · [日常运维](#日常运维) · [故障排查](#故障排查) · [本地开发](#本地开发) · [API 与 SSE](docs/api.md)

## 一键安装

在 Linux amd64 的 Debian 或 Ubuntu 服务器上，将 `@` 和 `*` 两条 A 记录指向服务器公网 IPv4，放行 TCP 80 和 443。在 **Bash** 终端执行以下命令（需已安装 `curl`）。

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/marchocode/viberun/main/install.sh)
```

单个 [install.sh](install.sh) 即可完成全部部署：创建 `/opt/viberun` 并保存脚本，检查并安装系统依赖、Docker Engine 与 Compose，下载 [docker-compose.yaml](docker-compose.yaml)，提示填写域名、预生成 16 位管理员密码，随后从 Docker Hub 拉取预构建镜像 `marchocode/viberun:latest` 和 Traefik 启动服务。无需安装 Git、拉取源码或安装 Buildx。可使用 root 或具备 sudo 权限的账号。安装完成后访问 `https://你的域名`。

此命令会以管理员权限运行仓库代码，执行前请确认来源可信。若 `/opt/viberun` 已存在，脚本会停止。已有安装请参阅[日常运维](#日常运维)。

## 安装说明

准备一台运行 systemd、支持非特权用户命名空间的 Linux 服务器。推荐 Debian 13。安装脚本支持在 Debian 和 Ubuntu 上自动补齐宿主机依赖。在线安装需要访问系统软件源、GitHub Raw 和 Docker Hub。提前准备好下方两个文件后即可跳过 GitHub 下载。

### 1. 配置域名和端口

以下示例使用 `example.com`，请替换为自己的域名。

| 主机记录 | 类型 | 目标 | 用途 |
| --- | --- | --- | --- |
| `@` | A | 服务器公网 IPv4 | 控制台 `example.com` |
| `*` | A | 同一公网 IPv4 | 应用 `hello.example.com` 等 |

在云安全组和主机防火墙放行 TCP 80、443，并确保没有其他服务占用这两个端口。若设置了 AAAA 记录，请确认 IPv6 也能到达同一网关。

### 2. 运行安装脚本

将 `install.sh` 和 `docker-compose.yaml` 放在同一个长期保留目录（例如 `/opt/viberun`），进入该目录执行

```bash
sudo bash install.sh
```

若目录中已有 `docker-compose.yaml`，安装器会保留该文件。缺失时会自动从 GitHub 下载。旧版安装升级时，请保留原有 `state/`，将新版文件放到同一目录。安装器显式指定 `docker-compose.yaml`，不会使用旧的 `docker-compose.yml`。

默认命令先检查依赖，缺少时通过 APT 安装，再继续部署。脚本会检查系统工具（含 `flock`、`getent`、`curl` 和 OpenSSL）、CA 证书、Docker CLI、Engine、支持 `--wait-timeout` 的 Compose 插件。Node.js、npm 与 bubblewrap 由镜像提供。主机需要已运行 systemd，且能使用 Bash 和 APT。

已有发行版 Docker 的机器优先使用对应的软件包。全新安装使用 Docker CE，必要时添加 Docker 官方 APT 仓库。如果安装需要卸载已有软件包，脚本会停止，请先检查 APT 报告的冲突。

需要单独检查或安装依赖时，可使用以下选项。正常安装无需额外执行。

| 命令 | 行为 |
| --- | --- |
| `sudo bash install.sh --check` | 只读检查，缺少依赖或 Docker 不可用时返回非零退出码 |
| `sudo bash install.sh --deps-only` | 补齐依赖，启用并启动 Docker，验证本机连接。跳过域名配置、镜像拉取和平台部署 |

首次安装按提示输入裸域名（不含协议或路径）。安装器从随机 UUID v4 中取 16 个十六进制字符作为管理员密码，只在交互终端显示一次。重复安装会保留原密码。若输出已重定向或忘记密码，可在安装目录执行 `sudo grep "^ADMIN_PASSWORD=" state/server.env` 查看，请勿分享输出。

脚本生成独立的 `MASTER_KEY` 和 `JWT_SECRET`，创建 `paas-net` 网络，拉取镜像，验证 Agent 沙箱并启动服务。工作区应用仍由控制面通过 Docker API 在本机构建。

安装完成后打开 `https://example.com`，使用自动生成的密码登录。也可从另一台机器检查控制面，预期返回 `{"ok":true}`。

```bash
curl -fsS https://example.com/health
```

Traefik v3 使用 Let's Encrypt HTTP-01 为每个主机名分别申请证书，无需 DNS API Token。请保持 80 端口开放以便续签。

## 部署第一个应用

1. 打开「模型配置」，填写名称、Provider、Model、Base URL 和 API Key，测试连通性并设为默认。测试会发送一次短请求，可能计费。
2. 新建 Workspace。默认跟随全局模型，也可以在顶部切换到指定模型。
3. 在对话框中发送一条需求，例如

   > 创建一个显示当前 UTC 时间的网页，应用名为 hello。让服务监听 0.0.0.0:8080，确保根路径返回 200，写好 Dockerfile 并部署。

4. 展开工具卡片查看写文件和构建过程。部署成功后打开 `https://hello.example.com`。部署卡片可查看实时日志、停止、启动、重启或销毁容器。

支持 Anthropic、OpenAI、DeepSeek、vLLM 和 OpenAI 兼容接口。vLLM 可省略密钥。Base URL 需要从控制面容器内可达，容器中的 `127.0.0.1` 指向容器自身。更换 Provider 或地址时请重新填写密钥。

### 部署规则

- 应用名长度为 1 至 63 个字符，允许小写字母、数字和连字符，首尾必须为字母或数字。不同工作区不能共用同一个应用名。
- 每个业务容器限制为 1 CPU、512 MiB 内存和 100 个进程。构建上下文遵循 `.dockerignore`，并排除 `.env`、`.env.*`、`.git`、`.pi` 和 `node_modules`。
- 镜像构建成功后会替换同名旧容器。控制面等待 3 秒，再通过内网请求应用根路径，超时 5 秒，HTTP 2xx 或 3xx 视为成功。健康检查失败会把日志交给 Agent 修复，旧容器不会自动回滚。
- 点击停止生成会终止该工作区的 Agent 进程组。已提交给 Docker 的任务可能继续运行。
- 销毁应用会移除容器及匿名卷。删除工作区前须先销毁其应用。删除工作区会删除数据库里的对话记录，磁盘上的源码、pi 会话和构建镜像仍保留。

## 日常运维

以下命令在安装目录执行。Compose 管理控制面和网关，工作区应用由控制面通过 Docker API 单独管理。

```bash
# 查看服务状态与最近日志
sudo docker compose -f docker-compose.yaml --env-file state/compose.env ps
sudo docker compose -f docker-compose.yaml --env-file state/compose.env logs --tail 100 -f platform traefik

# 备份后，重新拉取 latest 并启动
sudo bash install.sh
```

重复执行安装脚本会复用原有配置。服务采用 `unless-stopped` 重启策略。手动停止的容器需要手动启动。

### 备份和恢复

| 路径 | 内容 |
| --- | --- |
| `state/server.env` | 域名、管理员密码、加密主密钥、JWT 签名密钥 |
| `state/compose.env` | 域名和宿主机 Docker 套接字组 ID，由脚本生成 |
| `state/data/control.sqlite` | 工作区、模型配置和对话历史 |
| `state/data/sessions/` | pi 原生会话 |
| `state/workspaces/` | 按工作区 UUID 存放的项目源码 |
| `state/certs/acme.json` | ACME 账户、证书和私钥 |

**请将数据库与原始 `state/server.env` 一起备份。** 丢失或替换 `MASTER_KEY` 会导致已有模型密钥和对话无法解密。

1. 选择维护窗口，等待构建结束，使用 `sudo docker compose -f docker-compose.yaml --env-file state/compose.env stop` 停止控制面和网关。此时公网访问会中断。
2. 以 root 身份备份整个 `state/`，保留属主和权限。加密并离线保存备份。使用 `sudo docker compose -f docker-compose.yaml --env-file state/compose.env start` 恢复服务。
3. 在新主机恢复时，先还原 `install.sh`、`docker-compose.yaml` 和完整的 `state/`，更新 DNS，再执行安装脚本。业务镜像、容器和卷位于宿主机 Docker 中，需要另行备份或重新部署。

## 故障排查

| 现象 | 优先检查 |
| --- | --- |
| 安装时域名解析失败 | 在服务器运行 `getent ahostsv4 example.com` 和 `getent ahostsv4 probe.example.com`，确认两者均指向服务器 |
| 应用运行中但 HTTPS 不可用 | 首次签发证书需要时间。检查 Traefik 日志、域名解析、端口占用及公网 80/443 连通性 |
| Agent 启动失败 | 查看 platform 日志，检查宿主机是否允许非特权用户命名空间及 bubblewrap 挂载 |
| 构建成功但健康检查失败 | 展开部署日志，确认进程监听 `0.0.0.0`、端口与部署参数一致、根路径能及时响应 |
| 登录返回 429 | 等待一分钟再试。网关后的登录请求可能共享同一来源地址的限额 |

## 架构与安全边界

| 组件 | 职责 |
| --- | --- |
| [Web](web/src/App.vue) | Vue 3、Vite、Tailwind CSS，通过 SSE 展示对话、工具执行和日志 |
| [控制面](server/src/app.ts) | Fastify 托管静态页面与 API，使用 Drizzle 和 SQLite 持久化数据 |
| [Agent 进程池](server/src/services/pi-manager.ts) | 按工作区启动 pi CLI，通过 stdio JSONL 通信，空闲 15 分钟回收 |
| [部署服务](server/src/services/docker.ts) | 通过 Dockerode 构建镜像、管理容器、注入路由标签并检查健康状态 |
| [网关](docker-compose.yaml) | Traefik v3 监听 80/443，将请求转发到 `paas-net` 内的控制面或应用 |

- 模型密钥和数据库中的聊天历史采用 AES-256-GCM 加密。管理员密码、pi 会话、源码与证书文件仍需单独保护。不要将密钥写入提示词、命令或构建日志。
- pi 在 bubblewrap 沙箱中运行，可访问当前工作区、会话、选定的模型密钥和临时部署凭据。它与控制面共享网络，不能直接访问 Docker 套接字或控制面的密钥文件。
- 控制面以 UID 1000 运行，根文件系统只读，移除全部 Linux capabilities。控制面与网关均可访问高权限 Docker API。套接字的只读挂载无法阻止 API 写操作。
- 为启动嵌套沙箱，控制面放宽了 Docker 默认的 AppArmor 和 systempaths 限制。安装器从 `docker-compose.yaml` 的 `x-seccomp` 字段生成 `state/seccomp.json`，无需单独下载沙箱规则。[原始规则](seccomp.json) 基于 Moby v26.1.5 的 `profiles/seccomp/default.json`，增加了对 `clone`、`unshare`、`mount`、`umount2`、`pivot_root` 和 `sethostname` 的许可。见 [Moby 许可证](LICENSE.moby)。

## 用 Git 标签发布 Docker 镜像

[GitHub Actions 工作流](.github/workflows/docker.yml) 在推送 Git 标签时运行。普通分支推送和删除标签不会触发镜像发布。

首次发布前，在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 添加两个 Repository secrets。

| 名称 | 内容 |
| --- | --- |
| `DOCKERHUB_USERNAME` | 对 `marchocode/viberun` 有推送权限的 Docker Hub 用户名 |
| `DOCKERHUB_TOKEN` | 该账号具备仓库读写权限的 Docker Hub 访问令牌 |

例如，在需要发布的提交上创建并推送标签。

```bash
git tag v1.0.1
git push origin v1.0.1
```

工作流会运行安装脚本测试，用根目录的 Dockerfile 构建 Linux amd64 控制面镜像，将同一次构建的镜像先推送为 `marchocode/viberun:v1.0.1`，再推送为 `marchocode/viberun:latest`。发布成功后可执行 `docker pull marchocode/viberun:latest`。

符合 Docker 标签格式的 Git 标签会原样保留。包含斜杠等特殊字符或过长的标签会转换为带哈希后缀的名称，具体值见工作流摘要。每次标签发布都会更新 `latest`，包括预发布标签。已运行的实例不会自动升级。默认配置下，重新执行 `sudo bash install.sh` 即可拉取并部署最新镜像。已有安装若固定了版本，请先将 `docker-compose.yaml` 中的 `services.platform.image` 改为 `marchocode/viberun:latest`。

## 本地开发

使用 Node.js 24 和 npm workspaces。在仓库根目录安装依赖。首次初始化会生成权限为 0600 的 `server/.env`，已有文件时请跳过初始化。

```bash
npm ci
npm run init -w server
npm run build
npm test
npm run dev:server
```

后端默认监听 `http://127.0.0.1:8080` 并托管 `web/dist`。在另一终端运行 `npm run dev` 启动 Vite 热更新。开发代理默认转发 `/api` 到本机后端，可通过 `VIBERUN_API` 修改目标。登录密码见本地 `server/.env`。

默认开发配置可验证登录、模型和工作区 CRUD。未设置 `DOMAIN` 时，聊天生成与应用管理路由不会注册，工作台请求应用列表会返回 404。完整体验请使用 Linux 上的 Compose 安装。

若直接在 Linux 宿主机运行后端，需要安装 `/usr/bin/bwrap`，确保后端能访问 Docker 套接字，创建 `paas-net`，并在 `server/.env` 中设置以下变量。公网访问还需单独配置网关。

```dotenv
DOMAIN=example.com
WORKSPACES_DIR=/absolute/path/to/workspaces
DOCKER_HOST_MODE=1
PORT=8080
```

### 集成测试

使用 Bash 4 或更高版本执行 `bash tests/install.sh` 可在临时目录模拟依赖安装，无需 root 权限或 Docker。

在已构建并启动的开发实例上，从仓库根目录运行 HTTP 检查。

```bash
(cd server && node --env-file=.env smoke.mjs)
```

以下测试仅适用于配置完整的 Linux 宿主机开发实例。它们会实际构建和运行临时应用，清理测试容器及数据库记录后仍会保留镜像和工作目录。pi 测试使用临时本地模型端点。

```bash
(cd server && node --env-file=.env docker-smoke.mjs)
(cd server && node --env-file=.env pi-smoke.mjs)
```
