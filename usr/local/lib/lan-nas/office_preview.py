"""Convert one bounded document to PDF inside the office-preview sandbox."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

EXTENSIONS = {".doc",".docx",".xls",".xlsx",".ppt",".pptx",".odt",".ods",".odp"}
LIMIT = 16*1024*1024
RESULT_LIMIT = 32*1024*1024
SECURITY = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
 <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
  <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
 </item>
</oor:items>"""


def convert():
    source = sys.stdin.buffer
    extension,length = source.readline(80).decode("ascii").split()
    length = int(length)
    if extension not in EXTENSIONS or not 0<length<=LIMIT:
        raise ValueError("Unsupported document")
    with tempfile.TemporaryDirectory(prefix="office-") as dirname:
        work = Path(dirname)
        infile = work/("document"+extension)
        with infile.open("wb") as out:
            remaining = length
            while remaining:
                chunk = source.read(min(65536,remaining))
                if not chunk:
                    raise ValueError("Incomplete document")
                out.write(chunk)
                remaining -= len(chunk)
        profile = work/"profile"
        user = profile/"user"
        user.mkdir(parents=True)
        (user/"registrymodifications.xcu").write_text(SECURITY,encoding="utf-8")
        subprocess.run(
            ["/usr/bin/libreoffice","-env:UserInstallation="+profile.as_uri(),"--headless",
             "--norestore","--convert-to","pdf","--outdir",str(work),str(infile)],
            env={**os.environ,"HOME":str(work),"SAL_USE_VCLPLUGIN":"svp"},
            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
            check=True,timeout=35,
        )
        pdf = work/"document.pdf"
        size = pdf.stat().st_size
        if not 0<size<=RESULT_LIMIT:
            raise ValueError("PDF preview too large")
        out = sys.stdout.buffer
        out.write(f"OK {size}\n".encode())
        with pdf.open("rb") as document:
            shutil.copyfileobj(document,out,65536)
        out.flush()


try:
    convert()
except (OSError,ValueError,subprocess.SubprocessError):
    try:
        sys.stdout.buffer.write(b"ERROR\n")
        sys.stdout.buffer.flush()
    except OSError:
        pass

