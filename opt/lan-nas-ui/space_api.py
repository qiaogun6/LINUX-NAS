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
from repair_api import RepairAPI, record_batch_safely
import time

DB = "file:/var/lib/lan-sftpgo/nas.db?mode=ro"
USER_PROFILE = "http://127.0.0.1:9080/api/v2/user/profile"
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
active_download_lock = Lock()
active_downloads = {}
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
    endpoint = "http://127.0.0.1:9080/api/v2/admin/profile" if admin else USER_PROFILE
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


def track_download(task_id,state,path,sent=0):
    now=monotonic()
    with active_download_lock:
        old=active_downloads.get(task_id)
        if old and now-old['sample_at']<1:
            return
        speed=round((sent-old['bytes'])/max(.01,now-old['sample_at'])) if old else 0
        active_downloads[task_id]={'username':state['account'],'path':path,'operation':'download',
          'bytes':sent,'total':0,'speed':max(0,speed),'remote_address':state['remote'],
          'last_seen':time.time(),'sample_at':now}

def finish_download(task_id):
    with active_download_lock:active_downloads.pop(task_id,None)

def download_snapshot():
    now=monotonic()
    with active_download_lock:
        return [dict(item,speed=item['speed'] if now-item['sample_at']<3 else 0) for item in active_downloads.values()]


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


class SpaceHandler(RepairAPI, PreviewSupport, BaseHTTPRequestHandler):
    def user_identity(self):
        return token_identity(self.headers.get("Authorization",""),self.headers.get("X-Real-IP","127.0.0.1"))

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
                    if mount in visible and mount in ("/public", "/private"):
                        result[mount] = {"used":used,"total":limit if limit>0 else stat.f_blocks*stat.f_frsize,"free":min(max(0,limit-used),physical_free) if limit>0 else physical_free,"limited":limit>0}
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
        if state["remote"] != self.headers.get("X-Real-IP","127.0.0.1"):
            return self.reply(403,{})
        if state.get("paths") is not None:
            with download_ticket_lock:
                if download_tickets.pop(values[0],None) is None: return self.reply(404,{})
            return self.archive_from_ticket(state)
        path, token, remote = state["path"], state["token"], state["remote"]
        upstream = "http://127.0.0.1:9080/api/v2/user/files?" + urlencode({"path": path})
        headers = {"Authorization": token, "X-Real-IP": remote}
        for name in ("Range", "If-Range"):
            value = self.headers.get(name)
            if value:
                headers[name] = value
        tid='ticket_'+values[0];started=time.monotonic();sent=0;result_state='已中断'
        track_download(tid,state,path)
        try:
            record_batch_safely(state['account'],{'action':'start','task_id':tid,'kind':'download','name':path.rsplit('/',1)[-1]})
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
                    self.wfile.write(chunk);sent+=len(chunk)
                    track_download(tid,state,state['name']+'.zip' if state.get('paths') is not None else path,sent)
                result_state='已完成'
        except HTTPError as exc:
            return self.reply(exc.code if exc.code in (401, 403, 404, 416) else 503, {})
        except (ConnectionError, OSError, sqlite3.Error):
            return

        finally:
            finish_download(tid)
            try:record_batch_safely(state['account'],{'task_id':tid,'bytes':sent,'seconds':time.monotonic()-started,'items':1,'state':result_state})
            except (OSError,sqlite3.Error):pass

    def archive_from_ticket(self,state):
        started=time.monotonic();tid="zip_"+secrets.token_urlsafe(20);sent=0;status='已中断';response_started=False
        track_download(tid,state,state['name']+'.zip')
        try:
            payload=json.dumps(state['paths']).encode()
            request=Request('http://127.0.0.1:9080/api/v2/user/streamzip',method='POST',data=payload,headers={'Authorization':state['token'],'X-Real-IP':state['remote'],'Content-Type':'application/json'})
            record_batch_safely(state['account'],{'action':'start','task_id':tid,'kind':'download','name':state['name']+'.zip'})
            with urlopen(request,timeout=120) as response:
                self.send_response(200)
                self.send_header('Content-Type','application/zip')
                self.send_header('Content-Disposition',"attachment; filename=download.zip; filename*=UTF-8''"+quote(state['name']+'.zip',safe=''))
                self.send_header('Cache-Control','private, no-store')
                self.end_headers();response_started=True
                while True:
                    chunk=response.read(1024*1024)
                    if not chunk:break
                    self.wfile.write(chunk);sent+=len(chunk)
                    track_download(tid,state,state['name']+'.zip' if state.get('paths') is not None else path,sent)
                status='已完成'
        except HTTPError as exc:
            if not response_started:self.reply(exc.code if exc.code in (400,401,403,404) else 503,{})
        except (OSError,sqlite3.Error):
            if not response_started:self.reply(503,{})
        finally:
            finish_download(tid)
            try:record_batch_safely(state['account'],{'task_id':tid,'bytes':sent,'seconds':time.monotonic()-started,'items':len(state['paths']),'state':status})
            except (OSError,sqlite3.Error):pass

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
            # 网页关闭不代表浏览器下载结束；下载流与页面心跳共同组成在线状态。
            for transfer in download_snapshot():
                name=transfer['username']
                entry=active.setdefault(name,{'username':name,'last_seen':transfer['last_seen'],
                  'activity':'下载中','remote_address':transfer['remote_address'],'transfers':[],'source':'浏览器下载'})
                entry['activity']='下载中';entry['last_seen']=max(entry['last_seen'],transfer['last_seen'])
                if entry['source']=='网页':entry['source']='网页 / 浏览器下载'
                entry['transfers'].append({k:transfer[k] for k in ('operation','path','bytes','total','speed')})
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
            with urlopen(Request(USER_PROFILE, headers=headers), timeout=4) as response:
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

    def admin_status(self, purpose="read"):
        token = self.headers.get("Authorization", "")
        if not token.startswith("Bearer "):
            return 401
        headers = {"Authorization": token, "X-Real-IP": self.headers.get("X-Real-IP", "127.0.0.1")}
        with urlopen(Request("http://127.0.0.1:9080/api/v2/admin/profile", headers=headers), timeout=4) as response:
            profile=json.load(response)
        encoded=token.split(".")[1]
        claims=json.loads(base64.urlsafe_b64decode(encoded+"="*(-len(encoded)%4)))
        permissions=claims.get("permissions",[])
        if "*" in permissions:
            return 200
        if purpose=="read" and "view_users" in permissions:
            return 200
        if purpose=="backup" and claims.get("username")=="admin" and "view_users" in permissions:
            return 200
        return 403

    def do_POST(self):
        if self.path == "/nas-space?password=1":
            return self.password_change()
        if self.path == "/nas-space?transfer=1":
            return self.transfer_record()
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
            if not 0 < size <= 65536:
                return self.reply(400, {})
            body = self.repair_body(65536)
            paths = body.get("paths")
            if paths is not None and (not isinstance(paths,list) or not 1<=len(paths)<=200 or any(not isinstance(p,str) for p in paths)):
                return self.reply(400,{})
            path = body.get("path", "") if paths is None else paths[0]
            if (not isinstance(path, str) or len(path) > 4096 or
                    not any(path == root or path.startswith(root + "/") for root in SPACES) or
                    any(part in ("", ".", "..") or "\x00" in part for part in path.split("/")[1:])):
                return self.reply(400, {})
            if paths is not None:
                for value in paths:
                    if len(value)>4096 or not any(value==r or value.startswith(r+"/") for r in SPACES) or any(p in ("", ".", "..") or "\x00" in p for p in value.split("/")[1:]):
                        return self.reply(400,{})
            clean_download_tickets()
            ticket = secrets.token_urlsafe(32)
            with download_ticket_lock:
                if len(download_tickets) >= 256:
                    oldest = min(download_tickets, key=lambda key: download_tickets[key]["expires"])
                    del download_tickets[oldest]
                download_tickets[ticket] = {
                    "paths": paths,
                    "name": str(body.get("name","选中文件"))[:200],
                    "account": token_identity(token,self.headers.get("X-Real-IP","127.0.0.1")),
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
        # root 私有目录内的元数据由受限的本地控制服务读取。
        return self.backup_request('recycle-meta')

    def session_request(self):
        token = self.headers.get("Authorization", "")
        try:
            remote = self.headers.get("X-Real-IP", "127.0.0.1")
            name = token_identity(token, remote)
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 65536:
                return self.reply(400, {})
            body = self.repair_body(65536)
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
                if current and now-current["last_seen"]>SESSION_TTL:
                    current=None
                if not current and action=="heartbeat" and isinstance(sid,str) and 24<=len(sid)<=128:
                    current={"username":name,"session":sid,"last_seen":now,"last_seen_wall":wall,
                             "remote_address":remote,"activity":"空闲","operation":"","path":"",
                             "bytes":0,"total":0,"speed":0}
                    sessions[name]=current
                if not current or current.get("session") != sid:
                    return self.reply(409, {"error": "登录状态已失效或账号已在其他页面登录，请重新登录。"})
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
        except (ValueError, TypeError, KeyError, IndexError, OverflowError, OSError):
            return self.reply(400, {})

    def backup_request(self, operation):
        try:
            status = self.admin_status("backup")
            if status != 200:
                return self.reply(status,{})
            command = {"op":operation}
            if operation=='recycle-meta':
                query=parse_qs(urlsplit(self.path).query)
                paths=query.get('path',['/backup/versions'])
                if len(paths)!=1:return self.reply(400,{})
                command['path']=paths[0]
            if operation in ("schedule", "cleanup", "delete"):
                size = int(self.headers.get("Content-Length","0"))
                limit = 256 if operation == "schedule" else 4096
                if not 0 < size <= limit:
                    return self.reply(400,{})
                fields = self.repair_body(limit)
                if operation == "schedule":
                    command.update(enabled=fields["enabled"],time=fields["time"])
                else:
                    command["path"] = fields["path"]
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as channel:
                channel.settimeout(600)
                channel.connect("/run/nas-backup-control.sock")
                channel.sendall(json.dumps(command).encode()+b"\n")
                with channel.makefile("rb") as stream:
                    result=json.loads(stream.readline(2*1024*1024))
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

