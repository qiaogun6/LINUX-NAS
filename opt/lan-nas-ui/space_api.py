"""Authenticated NAS dashboard API for quotas, previews, downloads, sessions and backup control."""
import base64
import json
import os
import secrets
import sqlite3
import socket
import subprocess
from collections import deque
from http.client import HTTPConnection, HTTPException
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import BoundedSemaphore, Lock, Thread
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import parse_qs, quote, urlencode, urlsplit
from urllib.request import Request, urlopen
from preview_support import PreviewSupport

DB = "file:/var/lib/lan-sftpgo/nas.db?mode=ro"
AUDIT_DB = "file:/var/lib/nas-audit/events.sqlite?mode=ro"
RECYCLE_META = "/var/lib/nas-backup-dashboard/recycle.json"
ROOT_LIST = "http://127.0.0.1:9080/api/v2/user/dirs?path=%2F"
SIZE_SCANS = BoundedSemaphore(4)
DIRECTORY_MODE = 0x80000000
SPACES = ("/public", "/private", "/backup/current", "/backup/versions")
traffic_sample = None
SESSION_TTL = 90
session_lock = Lock()
sessions = {}
download_ticket_lock = Lock()
download_tickets = {}
DOWNLOAD_TICKET_TTL = 300
# This deployment maps each space to a user directly or through their primary group.
USAGE = """
WITH mappings AS (
  SELECT u.username, m.folder_id, m.virtual_path, m.quota_size
    FROM users u JOIN users_folders_mapping m ON m.user_id = u.id
  UNION ALL
  SELECT u.username, m.folder_id, m.virtual_path, m.quota_size
    FROM users u JOIN users_groups_mapping g ON g.user_id = u.id AND g.group_type = 1
    JOIN groups_folders_mapping m ON m.group_id = g.group_id
)
SELECT m.virtual_path, f.used_quota_size, m.quota_size FROM mappings m
JOIN folders f ON f.id = m.folder_id WHERE m.username = ?
"""


class DirectoryError(Exception):
    def __init__(self, status):
        self.status = status


def token_identity(token, remote_address="127.0.0.1", admin=False):
    if not token.startswith("Bearer "):
        raise HTTPError(None, 401, "missing token", {}, None)
    endpoint = "http://127.0.0.1:9080/api/v2/admin/profile" if admin else ROOT_LIST
    headers = {"Authorization": token, "X-Real-IP": remote_address}
    with urlopen(Request(endpoint, headers=headers), timeout=4) as response:
        response.read()
    encoded = token.split(".")[1]
    claims = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
    return claims["username"]


def clean_sessions(now=None):
    now = monotonic() if now is None else now
    with session_lock:
        for name, state in list(sessions.items()):
            if now - state["last_seen"] > SESSION_TTL:
                del sessions[name]


def clean_download_tickets(now=None):
    now = monotonic() if now is None else now
    with download_ticket_lock:
        for ticket, state in list(download_tickets.items()):
            if state["expires"] <= now:
                del download_tickets[ticket]


def session_snapshot():
    clean_sessions()
    now = monotonic()
    with session_lock:
        return [dict(state, last_seen_seconds=round(now - state["last_seen"], 1)) for state in sessions.values()]


def read_directory(connection, path, headers):
    connection.request("GET", "/api/v2/user/dirs?" + urlencode({"path": path}), headers=headers)
    with connection.getresponse() as response:
        body = response.read()
        if response.status != 200:
            raise DirectoryError(response.status)
        return json.loads(body)


def child_path(parent, name):
    if not name or name in (".", "..") or "/" in name or "\x00" in name:
        raise ValueError("Invalid listing entry")
    return parent + "/" + name


def directory_bytes(connection, path, headers, deadline):
    total = 0
    pending = [path]
    while pending:
        if monotonic() >= deadline:
            raise TimeoutError("Directory scan exceeded its time limit")
        current = pending.pop()
        for entry in read_directory(connection, current, headers):
            if entry["mode"] & DIRECTORY_MODE:
                pending.append(child_path(current, entry["name"]))
            else:
                total += entry["size"]
    return total


def sample_traffic():
    global traffic_sample
    samples = deque(maxlen=3)
    while True:
        try:
            output = subprocess.check_output(
                ["/usr/bin/systemctl", "show", "lan-sftpgo.service",
                 "-p", "InvocationID", "-p", "IPIngressBytes", "-p", "IPEgressBytes"],
                text=True, timeout=1.5, stderr=subprocess.DEVNULL,
            )
            fields = dict(line.split("=", 1) for line in output.splitlines())
            invocation = fields["InvocationID"]
            up = int(fields["IPIngressBytes"])
            down = int(fields["IPEgressBytes"])
            now = monotonic()
            if samples and (invocation != samples[-1][1] or up < samples[-1][2] or down < samples[-1][3]):
                samples.clear()
                traffic_sample = None
            samples.append((now, invocation, up, down))
            if len(samples) > 1:
                start, _, previous_up, previous_down = samples[0]
                elapsed = now - start
                traffic_sample = (now, {
                    "upload": round((up - previous_up) / elapsed),
                    "download": round((down - previous_down) / elapsed),
                })
        except (OSError, subprocess.SubprocessError, ValueError, KeyError):
            samples.clear()
            traffic_sample = None
        sleep(1)


class SpaceHandler(PreviewSupport, BaseHTTPRequestHandler):
    def reply(self, status, data, headers=None):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Length", str(len(body)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        try:
            self.end_headers()
            self.wfile.write(body)
        except ConnectionError:
            pass

    def do_GET(self):
        try:
            url = urlsplit(self.path)
        except ValueError:
            return self.reply(400, {})
        if url.path == "/nas-preview-auth":
            return self.preview_authorize()
        if url.path == "/nas-hardware-auth":
            try:
                token = self.headers.get("Authorization", "")
                token_identity(token, self.headers.get("X-Real-IP", "127.0.0.1"))
                return self.reply(200, {})
            except HTTPError as exc:
                return self.reply(exc.code if exc.code in (401, 403) else 503, {})
            except (OSError, ValueError, IndexError, KeyError):
                return self.reply(503, {})
        if url.path == "/nas-session":
            return self.online_status() if parse_qs(url.query).get("view") == ["1"] else self.reply(400, {})
        if url.path == "/nas-download":
            return self.download_from_ticket(parse_qs(url.query))
        if url.path in ("/nas-backup/status", "/nas-backup/usage"):
            return self.backup_request(url.path.rsplit("/", 1)[-1])
        if url.path == "/nas-backup/recycle-meta":
            return self.recycle_metadata()
        if url.path != "/nas-space":
            return self.reply(404, {})
        if url.query:
            query = parse_qs(url.query, keep_blank_values=True)
            if query == {"traffic": ["1"]}:
                return self.transfer_rates()
            if query.get("audit") == ["1"]:
                return self.audit_records(query)
            if list(query) != ["directory"] or len(query["directory"]) != 1:
                return self.reply(400, {})
            return self.folder_sizes(query["directory"][0])
        token = self.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return self.reply(401, {})
        try:
            headers = {"Authorization": token, "X-Real-IP": self.headers.get("X-Real-IP", "127.0.0.1")}
            with urlopen(Request(ROOT_LIST, headers=headers), timeout=5) as response:
                visible = {"/"+entry["name"] for entry in json.load(response)}
            # The upstream has just validated this same bearer token and returned its mounts.
            encoded = token.split(".")[1]
            identity = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))["username"]
            if not os.path.ismount("/nas"):
                return self.reply(503, {})
            stat = os.statvfs("/nas")
            physical_free = stat.f_bavail * stat.f_frsize
            result = {}
            with closing(sqlite3.connect(DB, uri=True, timeout=3)) as db:
                for mount, used, limit in db.execute(USAGE, (identity,)):
                    if mount in visible and mount in ("/public", "/private") and limit > 0:
                        result[mount] = {"used": used, "total": limit, "free": min(max(0, limit-used), physical_free)}
            return self.reply(200, result)
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401,403) else 503, {})
        except (OSError, sqlite3.Error, ValueError, IndexError, KeyError):
            return self.reply(503, {})

    def download_from_ticket(self, query):
        values = query.get("ticket", [])
        if len(values) != 1 or not values[0] or len(values[0]) > 256:
            return self.reply(404, {})
        clean_download_tickets()
        with download_ticket_lock:
            state = download_tickets.get(values[0])
        if not state:
            return self.reply(404, {})
        path, token, remote = state["path"], state["token"], state["remote"]
        upstream = "http://127.0.0.1:9080/api/v2/user/files?" + urlencode({"path": path})
        headers = {"Authorization": token, "X-Real-IP": remote}
        for name in ("Range", "If-Range"):
            value = self.headers.get(name)
            if value:
                headers[name] = value
        try:
            with urlopen(Request(upstream, headers=headers), timeout=15) as response:
                self.send_response(response.status)
                copied = {"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"}
                for name in copied:
                    value = response.headers.get(name)
                    if value:
                        self.send_header(name, value)
                filename = path.rsplit("/", 1)[-1] or "download"
                fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in '\\"\\\\' else "_" for ch in filename) or "download"
                self.send_header(
                    "Content-Disposition",
                    'attachment; filename="' + fallback + '"; filename*=UTF-8\'\'' + quote(filename, safe=""),
                )
                self.send_header("Cache-Control", "private, no-store")
                self.end_headers()
                while True:
                    chunk = response.read(1024 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403, 404, 416) else 503, {})
        except (ConnectionError, OSError):
            return

    def online_status(self):
        try:
            status = self.admin_status()
            if status != 200:
                return self.reply(status, {})
            active = {}
            for state in session_snapshot():
                active[state["username"]] = {
                    "username": state["username"],
                    "last_seen": state["last_seen_wall"],
                    "activity": state.get("activity", "空闲"),
                    "remote_address": state.get("remote_address", ""),
                    "transfers": ([{
                        "operation": state["operation"],
                        "path": state.get("path", ""),
                        "bytes": state.get("bytes", 0),
                        "total": state.get("total", 0),
                        "speed": state.get("speed", 0),
                    }] if state.get("operation") else []),
                    "source": "网页",
                }
            # Native SFTP, FTP and WebDAV listeners are disabled for this NAS.
            # The browser session heartbeat above is the authoritative online
            # state, so querying the upstream connections endpoint here only
            # adds a request every five seconds and produces a predictable 403.
            return self.reply(200, {"online": list(active.values()), "ttl": SESSION_TTL})
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403) else 503, {})
        except (OSError, ValueError, IndexError, KeyError, TypeError):
            return self.reply(503, {})

    def transfer_rates(self):
        token = self.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return self.reply(401, {})
        headers = {"Authorization": token, "X-Real-IP": self.headers.get("X-Real-IP", "127.0.0.1")}
        try:
            with urlopen(Request(ROOT_LIST, headers=headers), timeout=4) as response:
                response.read()
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403) else 503, {})
        except OSError:
            return self.reply(503, {})
        sample = traffic_sample
        if sample is None or monotonic() - sample[0] > 4:
            return self.reply(503, {})
        return self.reply(200, sample[1])

    def folder_sizes(self, path):
        if len(path) > 4096 or any(part in ("", ".", "..") or "\x00" in part for part in path.split("/")[1:]):
            return self.reply(400, {})
        if not any(path == space or path.startswith(space + "/") for space in SPACES):
            return self.reply(403, {})
        token = self.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return self.reply(401, {})
        if not SIZE_SCANS.acquire(timeout=1):
            return self.reply(503, {})
        headers = {"Authorization": token, "X-Real-IP": self.headers.get("X-Real-IP", "127.0.0.1")}
        try:
            with closing(HTTPConnection("127.0.0.1", 9080, timeout=4)) as connection:
                listing = read_directory(connection, path, headers)
                sizes = {}
                deadline = monotonic() + 12
                for entry in listing:
                    if not entry["mode"] & DIRECTORY_MODE:
                        continue
                    name = entry["name"]
                    try:
                        sizes[name] = directory_bytes(connection, child_path(path, name), headers, deadline)
                    except (DirectoryError, TimeoutError):
                        sizes[name] = None
            return self.reply(200, sizes)
        except DirectoryError as exc:
            return self.reply(exc.status if exc.status in (401, 403, 404) else 503, {})
        except (OSError, HTTPException, ValueError, KeyError):
            return self.reply(503, {})
        finally:
            SIZE_SCANS.release()

    def admin_status(self):
        token = self.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return 401
        headers = {"Authorization": token, "X-Real-IP": self.headers.get("X-Real-IP", "127.0.0.1")}
        with urlopen(Request("http://127.0.0.1:9080/api/v2/admin/profile", headers=headers), timeout=4) as response:
            response.read()
        encoded = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(encoded+"="*(-len(encoded)%4)))
        return 200 if claims["username"]=="nas0" else 403

    def audit_records(self, query):
        try:
            status = self.admin_status()
            if status != 200:
                return self.reply(status, {})
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401,403) else 503, {})
        except (OSError, ValueError, IndexError, KeyError):
            return self.reply(503, {})
        if set(query)-{"audit","account","kind","before"} or any(len(values)!=1 for values in query.values()):
            return self.reply(400, {})
        account = query.get("account",[""])[0]
        kind = query.get("kind",[""])[0]
        before = query.get("before",[""])[0]
        if len(account)>255 or kind not in ("","login","upload","download") or (before and (len(before)>18 or not before.isascii() or not before.isdecimal())):
            return self.reply(400, {})
        conditions = []
        params = []
        for field,value in (("account",account),("kind",kind)):
            if value:
                conditions.append(field+"=?")
                params.append(value)
        if before:
            conditions.append("id<?")
            params.append(int(before))
        where = " WHERE "+" AND ".join(conditions) if conditions else ""
        try:
            with closing(sqlite3.connect(AUDIT_DB,uri=True,timeout=2)) as db:
                db.row_factory = sqlite3.Row
                rows = db.execute(
                    "SELECT id,at,account,kind,path,bytes,seconds,interactive FROM events"
                    +where+" ORDER BY id DESC LIMIT 51", params,
                ).fetchall()
                accounts = [row[0] for row in db.execute("SELECT DISTINCT account FROM events ORDER BY account")]
            return self.reply(200, {
                "records":[dict(row) for row in rows[:50]], "accounts":accounts,
                "next":rows[49]["id"] if len(rows)>50 else None,
            })
        except sqlite3.Error:
            return self.reply(503, {})

    def do_POST(self):
        if self.path == "/nas-space?preview=1":
            return self.preview_request()
        if self.path == "/nas-download-ticket":
            return self.issue_download_ticket()
        if self.path == "/nas-session":
            return self.session_request()
        actions = {"/nas-backup/run":"run", "/nas-backup/schedule":"schedule", "/nas-backup/cleanup":"cleanup", "/nas-backup/delete":"delete"}
        if self.path not in actions:
            return self.reply(404, {})
        return self.backup_request(actions[self.path])

    def issue_download_ticket(self):
        token = self.headers.get("Authorization", "")
        try:
            token_identity(token, self.headers.get("X-Real-IP", "127.0.0.1"))
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 8192:
                return self.reply(400, {})
            body = json.loads(self.rfile.read(size))
            path = body.get("path", "")
            if (not isinstance(path, str) or len(path) > 4096 or
                    not (path == "/public" or path == "/private" or path.startswith("/public/") or path.startswith("/private/")) or
                    any(part in ("", ".", "..") or "\x00" in part for part in path.split("/")[1:])):
                return self.reply(400, {})
            clean_download_tickets()
            ticket = secrets.token_urlsafe(32)
            with download_ticket_lock:
                if len(download_tickets) >= 256:
                    oldest = min(download_tickets, key=lambda key: download_tickets[key]["expires"])
                    del download_tickets[oldest]
                download_tickets[ticket] = {
                    "path": path,
                    "token": token,
                    "remote": self.headers.get("X-Real-IP", "127.0.0.1"),
                    "expires": monotonic() + DOWNLOAD_TICKET_TTL,
                }
            return self.reply(200, {"url": "/nas-download?ticket=" + ticket, "expires_in": DOWNLOAD_TICKET_TTL})
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403) else 503, {})
        except (ValueError, TypeError, KeyError, IndexError, OSError):
            return self.reply(400, {})

    def recycle_metadata(self):
        try:
            status = self.admin_status()
            if status != 200:
                return self.reply(status, {})
            try:
                with open(RECYCLE_META, encoding="utf-8") as stream:
                    data = json.load(stream)
            except (OSError, ValueError):
                data = {}
            return self.reply(200, data)
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401,403) else 503, {})
        except (OSError, ValueError, IndexError, KeyError):
            return self.reply(503, {})

    def session_request(self):
        token = self.headers.get("Authorization", "")
        try:
            remote = self.headers.get("X-Real-IP", "127.0.0.1")
            name = token_identity(token, remote)
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 8192:
                return self.reply(400, {})
            body = json.loads(self.rfile.read(size))
            action = body.get("action")
            sid = body.get("session", "")
            now = monotonic()
            wall = __import__("time").time()
            if action == "acquire":
                with session_lock:
                    current = sessions.get(name)
                    if current and now - current["last_seen"] <= SESSION_TTL and current.get("session") != sid:
                        return self.reply(409, {
                            "error": "账号已被登录",
                            "last_seen": current["last_seen_wall"],
                        })
                    sid = sid if current and current.get("session") == sid else secrets.token_urlsafe(24)
                    sessions[name] = {
                        "username": name,
                        "session": sid,
                        "last_seen": now,
                        "last_seen_wall": wall,
                        "remote_address": remote,
                        "activity": "空闲",
                        "operation": "",
                        "path": "",
                        "bytes": 0,
                        "total": 0,
                        "speed": 0,
                    }
                return self.reply(200, {"session": sid, "ttl": SESSION_TTL})
            with session_lock:
                current = sessions.get(name)
                if not current or current.get("session") != sid:
                    return self.reply(409, {"error": "登录状态已失效，请重新登录。"})
                if action == "heartbeat":
                    current["last_seen"] = now
                    current["last_seen_wall"] = wall
                    current["remote_address"] = remote
                    current["activity"] = str(body.get("activity", "空闲"))[:32]
                    operation = body.get("operation", "")
                    current["operation"] = operation if operation in ("upload", "download") else ""
                    current["path"] = str(body.get("path", ""))[:512]
                    current["bytes"] = max(0, int(body.get("bytes", 0) or 0))
                    current["total"] = max(0, int(body.get("total", 0) or 0))
                    current["speed"] = max(0, int(body.get("speed", 0) or 0))
                    return self.reply(200, {"ok": True, "ttl": SESSION_TTL})
                if action == "release":
                    del sessions[name]
                    return self.reply(200, {"ok": True})
            return self.reply(400, {})
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403) else 503, {})
        except (ValueError, TypeError, KeyError, IndexError, OSError):
            return self.reply(400, {})

    def backup_request(self, operation):
        try:
            status = self.admin_status()
            if status != 200:
                return self.reply(status,{})
            command = {"op":operation}
            if operation in ("schedule", "cleanup", "delete"):
                size = int(self.headers.get("Content-Length","0"))
                limit = 256 if operation == "schedule" else 4096
                if not 0 < size <= limit:
                    return self.reply(400,{})
                fields = json.loads(self.rfile.read(size))
                if operation == "schedule":
                    command.update(enabled=fields["enabled"],time=fields["time"])
                else:
                    command["path"] = fields["path"]
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as channel:
                channel.settimeout(30)
                channel.connect("/run/nas-backup-control.sock")
                channel.sendall(json.dumps(command).encode()+b"\n")
                with channel.makefile("rb") as stream:
                    result=json.loads(stream.readline(32768))
            return self.reply(200 if result["ok"] else 409,result.get("data",result))
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401,403) else 503,{})
        except (ValueError, KeyError, IndexError, TypeError):
            return self.reply(400,{})
        except OSError:
            return self.reply(503,{})

    def log_message(self, fmt, *args):
        pass

if __name__ == "__main__":
    Thread(target=sample_traffic, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", 9081), SpaceHandler).serve_forever()

