#!/usr/bin/env python3
"""NAS 管理适配层 — 系统状态 + 账号管理辅助。

仅监听 127.0.0.1:8084，由 Caddy 反向代理。
不处理文件数据流，只处理小型 JSON。
"""

import json
import os
import re
import subprocess
import sqlite3
from http.server import HTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse

LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 8084

FBQ_DB = "/opt/fbq/filebrowser.db"
FBQ_CONFIG = "/opt/fbq/config.yaml"
FBQ_BIN = "/opt/fbq/filebrowser"

# 用户状态文件（记录停用状态）
USER_STATUS_FILE = "/opt/nas-tools/user_status.json"

# 允许的用户名：字母数字下划线，3-20 位
USERNAME_RE = re.compile(r'^[a-zA-Z0-9_]{3,20}$')

# 最短密码长度（按任务书第 5 节）
MIN_PASSWORD_LEN = 12


def load_user_status() -> dict:
    """加载用户状态（停用/启用）。"""
    try:
        if os.path.exists(USER_STATUS_FILE):
            with open(USER_STATUS_FILE, 'r') as f:
                return json.load(f)
    except Exception:
        pass
    return {}


def save_user_status(status: dict):
    """保存用户状态。"""
    try:
        with open(USER_STATUS_FILE, 'w') as f:
            json.dump(status, f, indent=2)
        os.chmod(USER_STATUS_FILE, 0o600)
    except Exception:
        pass


def get_system_status() -> dict:
    """收集系统状态信息。"""
    status = {}

    # 磁盘空间
    for mount, label in [("/nas/public", "diskPublic"), ("/nas/private", "diskPrivate"), ("/", "diskSystem")]:
        try:
            result = subprocess.run(
                ["df", "-h", mount],
                capture_output=True, text=True, timeout=5
            )
            lines = result.stdout.strip().split("\n")
            if len(lines) >= 2:
                parts = lines[1].split()
                status[label] = {
                    "total": parts[1],
                    "used": parts[2],
                    "avail": parts[3],
                    "percent": parts[4],
                }
        except Exception:
            status[label] = None

    # 服务状态
    services = []
    for svc in ["fbq", "nas-adapter", "caddy"]:
        try:
            result = subprocess.run(
                ["systemctl", "is-active", svc],
                capture_output=True, text=True, timeout=5
            )
            active = result.stdout.strip() == "active"
            services.append({
                "name": svc,
                "status": result.stdout.strip() or "unknown",
                "active": active,
            })
        except Exception:
            services.append({"name": svc, "status": "unknown", "active": False})
    status["services"] = services

    # 最近备份
    try:
        backup_dir = "/var/backups/fbq/"
        if os.path.isdir(backup_dir):
            files = sorted(
                [f for f in os.listdir(backup_dir) if f.endswith(".db.gz")],
                reverse=True
            )
            if files:
                status["lastBackup"] = files[0].replace("fbq-", "").replace(".db.gz", "")
            else:
                status["lastBackup"] = None
        else:
            status["lastBackup"] = None
    except Exception:
        status["lastBackup"] = None

    return status


def get_users_with_status() -> list:
    """获取用户列表（含停用状态）。"""
    users = []
    disabled_map = load_user_status()

    try:
        conn = sqlite3.connect(FBQ_DB)
        cursor = conn.cursor()
        # 查询用户表
        cursor.execute("SELECT username FROM users")
        rows = cursor.fetchall()
        conn.close()

        for row in rows:
            username = row[0]
            users.append({
                "username": username,
                "admin": username == "admin",  # admin 是管理员
                "disabled": disabled_map.get(username, {}).get("disabled", False),
                "scope": "/",
                "permissions": {
                    "view": True,
                    "download": True,
                    "create": True,
                    "modify": username == "admin",
                    "delete": username == "admin",
                    "admin": username == "admin",
                    "api": False,
                    "share": False,
                    "realtime": False,
                },
            })
    except Exception as e:
        print(f"Error reading users: {e}")

    return users


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/internal/system/status":
            self.send_json(get_system_status())
        elif path == "/internal/users":
            self.send_json(get_users_with_status())
        elif path == "/internal/users/status":
            self.send_json(load_user_status())
        else:
            self.send_error(404, "Not Found")

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/internal/users/disable":
            self.handle_disable_user()
        elif path == "/internal/users/enable":
            self.handle_enable_user()
        else:
            self.send_error(404, "Not Found")

    def handle_disable_user(self):
        """停用用户（记录状态）。"""
        try:
            body = self.read_body()
            username = body.get("username", "")
            if not username:
                self.send_json({"ok": False, "error": "缺少用户名"}, 400)
                return

            status = load_user_status()
            status[username] = {"disabled": True, "disabled_at": str(__import__('datetime').datetime.now())}
            save_user_status(status)

            self.send_json({"ok": True, "message": f"已停用 {username}"})
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 500)

    def handle_enable_user(self):
        """启用用户（记录状态）。"""
        try:
            body = self.read_body()
            username = body.get("username", "")
            if not username:
                self.send_json({"ok": False, "error": "缺少用户名"}, 400)
                return

            status = load_user_status()
            status[username] = {"disabled": False, "enabled_at": str(__import__('datetime').datetime.now())}
            save_user_status(status)

            self.send_json({"ok": True, "message": f"已启用 {username}"})
        except Exception as e:
            self.send_json({"ok": False, "error": str(e)}, 500)

    def read_body(self) -> dict:
        length = int(self.headers.get("Content-Length", 0))
        if length > 10240:  # 10KB 限制
            raise ValueError("Body too large")
        raw = self.rfile.read(length)
        return json.loads(raw)

    def send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


def main():
    server = HTTPServer((LISTEN_HOST, LISTEN_PORT), Handler)
    print(f"NAS adapter listening on {LISTEN_HOST}:{LISTEN_PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()
