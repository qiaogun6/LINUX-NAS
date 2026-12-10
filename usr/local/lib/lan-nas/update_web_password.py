"""Root-only maintenance bridge for the deployed SFTPGo account stores."""
import base64,json,sys,urllib.request
def request(route,token=None,body=None,method=None):
    r=urllib.request.Request('http://127.0.0.1:9080/api/v2/'+route,method=method,
      data=json.dumps(body).encode() if body is not None else None,
      headers={'Authorization':token or '', 'Content-Type':'application/json'})
    with urllib.request.urlopen(r,timeout=10) as response:
        raw=response.read()
        return json.loads(raw) if raw else {}
def recovery():
    env={}
    for line in open('/etc/lan-sftpgo/bootstrap'):
        if '=' in line:
            k,v=line.strip().split('=',1);env[k]=v.strip('\"\'')
    basic='Basic '+base64.b64encode((env['SFTPGO_DEFAULT_ADMIN_USERNAME']+':'+env['SFTPGO_DEFAULT_ADMIN_PASSWORD']).encode()).decode()
    return 'Bearer '+request('token',basic)['access_token']
def update(name,password):
    token=recovery()
    profile=request('users/'+name,token);profile['password']=password
    request('users/'+name,token,profile,'PUT')
    if name=='admin':
        profile=request('admins/'+name,token);profile['password']=password
        request('admins/'+name,token,profile,'PUT')
if __name__=='__main__':update(sys.argv[1],sys.stdin.readline().rstrip('\n'))
