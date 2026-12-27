# monitor

文档：[monitor-document.pages.dev](https://monitor-document.pages.dev)，安装、配置、反向代理与主题开发都在这里。

主题站：[monitor-themes.pages.dev](https://monitor-themes.pages.dev)，在线预览各个公开页主题，复制地址即可在面板安装。

## 特性

- 实时监控：秒级实时数据展示
- 轻量高效：Rust 语言构建，低资源占用，极简高效
- 自托管：完全掌控数据隐私，部署简单
- 通知：节点掉线、流量、到期与登录，推送到 Telegram 或自定义 Webhook

## 组成

| 仓库 | 说明 |
|---|---|
| [monitor](https://github.com/1331244/monitor) | hub：后台、API、公开页宿主 |
| [agent](https://github.com/1331244/agent) | Linux agent |
| [monitor-theme-default](https://github.com/monitor-probe/monitor-theme-default) | 内置默认主题 |
| [themes](https://github.com/monitor-probe/themes) | 主题站：收录第三方主题，提供在线预览 |

```
agent (Linux)  ──WebSocket / JSON-RPC 2.0──▶  hub (axum + SQLite)  ──▶  后台 + 状态页
```

## 内置主题

Hub 自带默认主题和 Horizon Neo，可在后台「主题」页选择。手动安装的同名版本会优先显示，删除后会恢复同名内置版本。

Horizon Neo 的安装包及许可文件位于 `vendor/horizon-neo/`，构建 Hub 时会嵌入二进制。 [原主题](https://github.com/imrelax/Komari-Theme-Horizon-Neo)

## Docker Compose 部署

在部署目录下载 `compose.yaml`，然后拉取镜像并启动。配置默认使用 `ghcr.io/1331244/monitor:latest`，Hub 的数据库和主题存放在 Docker 数据卷中。

```sh
curl -fsSL https://raw.githubusercontent.com/1331244/monitor/main/compose.yaml -o compose.yaml
docker compose pull hub
docker compose up -d hub
```

Hub 默认监听宿主机的 `127.0.0.1:28080`，可以通过 HTTPS 反向代理对外提供服务。已有部署可保留原 Compose 文件和数据挂载，把 `hub` 的 `image` 改为 `ghcr.io/1331244/monitor:latest`。手动升级时执行上述两条 `docker compose` 命令即可。

### 在后台更新 Hub

使用 systemd 的 Linux Docker Compose 宿主机可以启用在线更新。将 Release 中的 `compose.override.yaml` 和 `hub-update.sh` 下载到部署目录。部署目录、父目录和 Compose 配置须由 root 管理。首次安装宿主机服务后，拉取镜像并启动 Hub。

```sh
sudo bash ./hub-update.sh --install "$PWD"
sudo docker compose pull hub
sudo docker compose up -d hub
```

以后可在「后台 → 更新 → 在线更新」检查并更新。宿主机核对正式版与 `latest` 镜像，重建 Hub 容器并检查服务是否恢复。服务启动失败时会尝试恢复更新前的镜像。排查失败可运行 `journalctl -u monitor-hub-update.service`。

## 发布 Agent

面板复制的命令从 Hub 取安装脚本，再由 Hub 从 `1331244/agent` 的最新正式 Release 下载并验签。
Release 需包含 `monitor-agent-x86_64-unknown-linux-musl`、`monitor-agent-aarch64-unknown-linux-musl` 和各自的 `.sig`。

- 自行构建时，在两个仓库的 Actions Variables 中将 `AGENT_SIGNING_PUBLIC_KEY` 设为同一个 Ed25519 公钥（32 字节，64 个小写十六进制字符）。在 Agent 仓库的 Actions Secrets 中将 `AGENT_SIGNING_KEY` 设为对应的 PEM 私钥。手动构建 Hub 时，通过同名环境变量传入公钥。
- 先发布并部署带新公钥的 Hub，再发布使用该密钥签名的 Agent。配置新公钥的 Hub 也能下载当前镜像的 v1.3.1 原版文件，按文件哈希和上游签名校验。
- 推送和各自 `Cargo.toml` 版本一致的 `v*` 标签会触发正式发布。手动运行 `release` 工作流可先验证构建，Agent 工作流还会验证签名。
