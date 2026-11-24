# LINUX NAS程序

局域网 NAS 文件站系统：网页文件管理 + 多用户 + 自动备份 + 操作审计。面向家庭/实验室内网使用，自托管、无第三方云依赖。

## 功能

- **文件站网页端**：浏览 / 上传 / 下载，支持拖拽上传、文件夹上传、断点续传（同名同大小自动跳过、不完整自动续传）
- **目录整理**（管理员）：移动到任意目录或根目录、重命名（文件与文件夹均支持）
- **浏览器受限文件兜底**：`.dll / .sys / .lnk` 等被浏览器安全策略拦截写入的文件，自动打包为 tar.gz 并提示解压位置，解压后自动归位
- **备份面板**：`/nas → /mnt/backup` 每日备份（rsync，含 7 天回收站），备份回收站 / 当前副本支持删除清理
- **操作审计**：登录 / 上传 / 下载逐条记录（账号、路径、字节、耗时、来源 IP），按账号查询
- **传输记录**：每用户传输记录（速度、时间、文件清单、来源→去向），存储上限 5 GB，自动淘汰最旧记录
- **多用户**：账号管理、单会话互斥、在线状态、空间配额显示

## 架构与目录

| 组件 | 路径 | 作用 |
|---|---|---|
| `opt/lan-nas-ui/` | `/opt/lan-nas-ui` | 文件站前端（HTML/JS/CSS）+ 附属 API（空间用量、硬件状态、审计、备份控制） |
| `usr/local/lib/lan-nas/` | `/usr/local/lib/lan-nas` | 审计采集、备份控制、回收站元数据等 Python 模块 |
| `usr/local/sbin/nas-backup.sh` | 同名 | 每日备份脚本（rsync + 版本轮转 + 进度写入） |
| `usr/local/bin/nas-passwd` | 同名 | 一键同步修改账号密码（系统 / SMB / 网页） |
| `usr/local/bin/fbq-backup.sh` | 同名 | filebrowser 数据库备份 |
| `etc/caddy/Caddyfile` | 同名 | 反向代理与 TLS 配置 |
| `etc/systemd/system/` | 同名 | 全部服务单元（nas-* / lan-* / fbq-*） |

**外部依赖（需自行安装，不随本仓库分发）**

- [SFTPGo](https://github.com/drakkan/sftpgo) ≥ 2.7（文件服务后端，API 与账号体系）
- [filebrowser](https://github.com/filebrowser/filebrowser)（可选，`/opt/fbq`，提供额外网页文件管理）
- Caddy 2.x、Python 3（仅标准库）、rsync、Samba（可选）
- 操作系统：Ubuntu Server（开发环境为 26.04 LTS）

## 占位符对照（部署前替换）

本仓库已脱敏，以下均为示例值：

| 占位符 | 出现位置 | 替换为 |
|---|---|---|
| `192.168.1.100` | Caddyfile 站点地址 | 你的 NAS 内网 IP |
| `192.168.0.0/16` | Caddyfile 访问白名单 | 你的内网网段 |
| `nas.example.lan` | Caddyfile 站点地址 | 你的内网域名 |
| `admin` | space_api.py、各 JS、nas-passwd | 你的管理员账号名 |
| `user1 ~ user10` | nas-passwd | 你的普通用户命名规则 |

> 若修改管理员账号名，请全局搜索 `admin` 字符串按需调整（前端与后端的管理员判断均以该字符串为准）。

## 部署

1. 安装依赖（SFTPGo、Caddy、filebrowser 等），按上表替换占位符
2. 将目录按上表还原到系统路径（`opt/… → /opt/…`、`usr/… → /usr/…`、`etc/… → /etc/…`）
3. 生成 TLS 证书（**私钥请自行保管，切勿提交到仓库**）：

   ```bash
   sudo openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 \
     -keyout /etc/caddy/nas-key.pem -out /etc/caddy/nas-cert.pem -nodes \
     -subj "/CN=NAS File Station" \
     -addext "subjectAltName=IP:<你的NAS-IP>,DNS:<你的内网域名>"
   sudo chown root:caddy /etc/caddy/nas-key.pem && sudo chmod 640 /etc/caddy/nas-key.pem
   ```

4. 创建运行用户与数据目录（服务以 `naswebsvc` 用户运行）：

   ```bash
   sudo useradd -r -s /usr/sbin/nologin naswebsvc
   sudo mkdir -p /var/lib/nas-transfers /var/lib/nas-backup-dashboard /var/lib/nas-audit
   sudo chown -R naswebsvc:naswebsvc /var/lib/nas-transfers
   ```

5. 启用服务：

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now caddy lan-sftpgo nas-audit nas-space nas-backup.timer
   ```

## 数据与安全说明

- 传输记录 / 审计记录均为 SQLite，存储上限 5 GB，超出自动淘汰最旧记录
- 删除备份等文件系统操作经由 `nas-backup-control` 本地 socket 以 root 执行，网页服务沙箱不直接触碰备份盘
- 客户端写入受限扩展名（`.dll / .sys / .lnk`）会被浏览器 File System Access API 拒绝，本程序自动改为压缩包下载 + 解压提示
- **请务必生成自己的证书与密码；本仓库不含任何私钥、证书、真实 IP 与账号口令**
