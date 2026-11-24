"""Issue file-specific media grants and convert permitted office documents."""
import base64
from http.cookies import CookieError, SimpleCookie
import json
import posixpath
import re
import secrets
import socket
from threading import BoundedSemaphore, Lock
from time import monotonic, time
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

API = "http://127.0.0.1:9080/api/v2"
MEDIA_TYPES = {
    ".mp4":"video/mp4", ".m4v":"video/mp4", ".webm":"video/webm", ".ogv":"video/ogg",
    ".mp3":"audio/mpeg", ".wav":"audio/wav", ".m4a":"audio/mp4", ".ogg":"audio/ogg",
    ".flac":"audio/flac", ".aac":"audio/aac",
    ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".gif":"image/gif",
    ".webp":"image/webp", ".avif":"image/avif", ".bmp":"image/bmp", ".pdf":"application/pdf",
}
OFFICE_EXT = {".doc",".docx",".xls",".xlsx",".ppt",".pptx",".odt",".ods",".odp"}
VISIBLE_ROOTS = ("/public/","/private/","/backup/current/","/backup/versions/")
OFFICE_LIMIT = 16*1024*1024
PDF_LIMIT = 32*1024*1024
GRANT_LIFETIME = 600
ID = re.compile(r"[a-f0-9]{32}")
GRANTS = {}
GRANT_LOCK = Lock()
OFFICE_SLOT = BoundedSemaphore(1)


def file_path(value):
    if not isinstance(value,str) or len(value)>4096 or not value.startswith(VISIBLE_ROOTS):
        raise ValueError("Invalid file path")
    if any(part in ("",".","..") or "\\" in part or any(ord(c)<32 for c in part)
           for part in value[1:].split("/")):
        raise ValueError("Invalid file path")
    return value


class PreviewSupport:
    def preview_request(self):
        try:
            size = int(self.headers.get("Content-Length","0"))
            if not 0<size<=16384:
                raise ValueError("Invalid request length")
            payload = json.loads(self.rfile.read(size))
            path = file_path(payload["path"])
            extension = posixpath.splitext(path)[1].lower()
            grant_id = payload.get("id","")
            if not isinstance(grant_id,str) or (grant_id and not ID.fullmatch(grant_id)):
                raise ValueError("Invalid preview")
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.reply(400,{"error":"文件路径无效。"})
        token = self.headers.get("Authorization","")
        if not token.startswith("Bearer "):
            return self.reply(401,{})
        ip = self.headers.get("X-Real-IP","127.0.0.1")
        headers = {"Authorization":token,"X-Real-IP":ip}
        try:
            if extension in MEDIA_TYPES:
                return self.issue_preview(path,extension,grant_id,headers)
            if extension in OFFICE_EXT:
                return self.convert_preview(path,extension,headers)
            return self.reply(415,{"error":"这种格式暂不支持在线预览。"})
        except HTTPError as error:
            status = error.code if error.code in (401,403,404) else 502
            return self.reply(status,{"error":"无法读取该文件。"})
        except (OSError, ValueError, KeyError, IndexError):
            return self.reply(503,{"error":"当前无法预览该文件。"})


    def issue_preview(self,path,extension,grant_id,headers):
        directory, name = posixpath.split(path)
        with urlopen(Request(API+"/user/dirs?"+urlencode({"path":directory}),headers=headers),timeout=5) as res:
            entries = json.load(res)
        if not any(e.get("name")==name and not (e.get("mode",0)&0x80000000) for e in entries):
            return self.reply(404,{"error":"找不到文件。"})
        token = headers["Authorization"]
        encoded = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(encoded+"="*(-len(encoded)%4)))
        ttl = min(GRANT_LIFETIME,int(claims["exp"]-time()))
        if ttl<=0:
            return self.reply(401,{})
        now = monotonic()
        ip = headers["X-Real-IP"]
        owner = claims["username"]
        with GRANT_LOCK:
            for key in [key for key,grant in GRANTS.items() if grant[0]<=now]:
                del GRANTS[key]
            previous = GRANTS.get(grant_id)
            if previous and (previous[1],previous[2],previous[3])==(owner,ip,path):
                secret = previous[4]
            else:
                if len(GRANTS)>=256:
                    return self.reply(503,{"error":"预览人数较多，请稍后重试。"})
                grant_id = secrets.token_hex(16)
                secret = secrets.token_urlsafe(24)
            GRANTS[grant_id] = (now+ttl,owner,ip,path,secret,token,MEDIA_TYPES[extension])
        url = "/nas-preview/"+grant_id
        cookie = f"nas_preview={secret}; Secure; HttpOnly; SameSite=Strict; Path={url}; Max-Age={ttl}"
        return self.reply(200,{"url":url,"id":grant_id},headers={"Set-Cookie":cookie})


    def preview_authorize(self):
        try:
            request = urlsplit(self.headers.get("X-Forwarded-Uri","")).path
        except ValueError:
            return self.reply(400,{})
        prefix = "/nas-preview/"
        if not request.startswith(prefix) or not ID.fullmatch(request[len(prefix):]):
            return self.reply(404,{})
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie",""))
        except CookieError:
            return self.reply(403,{})
        credential = cookies.get("nas_preview")
        with GRANT_LOCK:
            grant = GRANTS.get(request[len(prefix):])
        if not grant or not credential:
            return self.reply(403,{})
        expires, _, ip, path, secret, token, mime = grant
        try:
            matches = secrets.compare_digest(credential.value,secret)
        except TypeError:
            matches = False
        if expires<=monotonic() or ip!=self.headers.get("X-Real-IP","") or not matches:
            return self.reply(403,{})
        return self.reply(200,{},headers={
            "Authorization":token,
            # BaseHTTPRequestHandler encodes headers as Latin-1. Preserve UTF-8
            # bytes for Caddy, which escapes the path as a query value.
            "X-NAS-Preview-File":path.encode("utf-8").decode("latin-1"),
            "X-NAS-Preview-Type":mime,
        })


    def convert_preview(self,path,extension,headers):
        if not OFFICE_SLOT.acquire(blocking=False):
            return self.reply(503,{"error":"正在转换其他文档，请稍后重试。"})
        try:
            with urlopen(Request(API+"/user/files?"+urlencode({"path":path}),headers=headers),timeout=8) as res:
                advertised = res.headers.get("Content-Length")
                if advertised and int(advertised)>OFFICE_LIMIT:
                    return self.reply(413,{"error":"Office 文件预览上限为 16 MiB。"})
                document = res.read(OFFICE_LIMIT+1)
            if len(document)>OFFICE_LIMIT:
                return self.reply(413,{"error":"Office 文件预览上限为 16 MiB。"})
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as converter:
                converter.settimeout(50)
                converter.connect("/run/nas-office-preview.sock")
                converter.sendall(f"{extension} {len(document)}\n".encode())
                converter.sendall(document)
                with converter.makefile("rb") as stream:
                    line = stream.readline(80).split()
                    if len(line)!=2 or line[0]!=b"OK":
                        return self.reply(422,{"error":"文档无法转换，请下载后打开。"})
                    length = int(line[1])
                    if not 0<length<=PDF_LIMIT:
                        return self.reply(422,{"error":"预览转换结果过大，请下载后打开。"})
                    pdf = stream.read(length)
            if len(pdf)!=length or not pdf.startswith(b"%PDF-"):
                return self.reply(422,{"error":"文档预览生成失败。"})
            self.send_response(200)
            self.send_header("Content-Type","application/pdf")
            self.send_header("Content-Length",str(length))
            self.send_header("Cache-Control","private, no-store")
            self.end_headers()
            try:
                self.wfile.write(pdf)
            except ConnectionError:
                pass
        finally:
            OFFICE_SLOT.release()

