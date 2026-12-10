import json
import os
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

telemetry_lock=__import__('threading').Lock()
telemetry_cache=None
telemetry_at=0

last_cpu = None
cpu_lock = __import__('threading').Lock()
disk_cache = None
disk_cache_at = 0
disk_io = {}

def cpu_ticks():
    with open('/proc/stat', encoding='ascii') as stream:
        fields = stream.readline().split()[1:]
    values = [int(value) for value in fields]
    return sum(values), values[3] + values[4]

def cpu_usage():
    global last_cpu
    current = cpu_ticks()
    with cpu_lock:
        previous = last_cpu
        last_cpu = current
    if not previous:
        return 0
    total = current[0] - previous[0]
    idle = current[1] - previous[1]
    return round(max(0, min(100, (total - idle) * 100 / max(1, total))), 1)

def memory_usage():
    values = {}
    with open('/proc/meminfo', encoding='ascii') as stream:
        for line in stream:
            key, value = line.split(':', 1)
            values[key] = int(value.split()[0]) * 1024
    total = values.get('MemTotal', 0)
    available = values.get('MemAvailable', values.get('MemFree', 0))
    dirty = values.get('Dirty', 0)
    writeback = values.get('Writeback', 0)
    return {'used': max(0, total - available), 'total': total, 'available': available,
            'dirty': dirty, 'writeback': writeback, 'pending_write': dirty + writeback}

def sensors():
    try:
        raw = subprocess.check_output(['/usr/bin/sensors', '-j'], text=True, timeout=3, stderr=subprocess.DEVNULL)
        result = {}
        for chip, readings in json.loads(raw).items():
            if not isinstance(readings, dict):
                continue
            values = []
            for name, fields in readings.items():
                if isinstance(fields, dict):
                    for key, value in fields.items():
                        if key.endswith('_input') and isinstance(value, (int, float)) and 'temp' in key.lower():
                            values.append({'name': name, 'value': round(value, 1)})
            if values:
                result[chip] = values
        return result
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
        return {}

def disks():
    global disk_cache, disk_cache_at, disk_io
    if disk_cache is not None and time.monotonic() - disk_cache_at < 3:
        return disk_cache
    result = []
    try:
        raw = subprocess.check_output(['/usr/bin/lsblk', '-b', '-J', '-o', 'NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS,MODEL'], text=True, timeout=3)
        for item in json.loads(raw).get('blockdevices', []):
            if item.get('type') != 'disk':
                continue
            row = {key: item.get(key) for key in ('name', 'size', 'model')}
            row['unallocated'] = 0 if item.get('fstype') else max(0, int(item.get('size') or 0) - sum(int(child.get('size') or 0) for child in item.get('children') or []))
            row['mounts'] = []
            if item.get('mountpoints'):
                row['mounts'].extend(item['mountpoints'])
            for child in item.get('children') or []:
                row['mounts'].extend(child.get('mountpoints') or [])
            try:
                stat = open('/sys/block/'+item['name']+'/stat', encoding='ascii').read().split()
                now = time.monotonic(); reads=int(stat[2])*512; writes=int(stat[6])*512
                previous=disk_io.get(item['name']);row['read_speed']=0;row['write_speed']=0
                if previous:
                    elapsed=max(0.1,now-previous[0]);row['read_speed']=round(max(0,reads-previous[1])/elapsed);row['write_speed']=round(max(0,writes-previous[2])/elapsed)
                disk_io[item['name']]=(now,reads,writes)
            except (OSError,ValueError,IndexError):
                row['read_speed']=0;row['write_speed']=0
            try:
                smart = json.loads(subprocess.check_output(['/usr/sbin/smartctl', '-A', '-j', '/dev/'+item['name']], text=True, timeout=5, stderr=subprocess.DEVNULL))
                temps = smart.get('temperature', {})
                row['temperature'] = temps.get('current')
                if row['temperature'] is None:
                    for attr in smart.get('ata_smart_attributes', {}).get('table', []):
                        if attr.get('name', '').lower() in ('temperature_celsius', 'airflow_temperature_cel'):
                            row['temperature'] = attr.get('raw', {}).get('value')
                            break
            except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
                row['temperature'] = None
            result.append(row)
    except (OSError, subprocess.SubprocessError, ValueError, json.JSONDecodeError):
        pass
    disk_cache, disk_cache_at = result, time.monotonic()
    return result

def filesystems():
    result = []
    for path, label in (('/', '系统盘'), ('/nas', '公共盘'), ('/mnt/backup', '备份盘')):
        try:
            stat = os.statvfs(path)
            total = stat.f_blocks * stat.f_frsize
            free = stat.f_bavail * stat.f_frsize
            result.append({'path': path, 'label': label, 'total': total, 'free': free, 'used': total-free})
        except OSError:
            pass
    return result

def telemetry():
    global telemetry_cache,telemetry_at
    with telemetry_lock:
        if telemetry_cache is None or time.monotonic()-telemetry_at>=1:
            telemetry_cache={'cpu':cpu_usage(),'memory':memory_usage(),'temperatures':sensors(),'disks':disks(),'filesystems':filesystems()}
            telemetry_at=time.monotonic()
        return telemetry_cache

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != '/nas-hardware':
            self.send_error(404)
            return
        body = json.dumps(telemetry(), ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *_):
        pass

if __name__=='__main__':
    ThreadingHTTPServer(('127.0.0.1', 9082), Handler).serve_forever()
