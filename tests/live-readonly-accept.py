# 只接收测试进程环境注入；固定本机合成只读宿主。
import pathlib,os,subprocess,http.client,json,tempfile,secrets,socket,time,shutil
url='http://127.0.0.1:8100/v1';model='swift-qwen4-35b-a3b-mxfp8';key=os.environ.pop('VSH_MODEL_KEY');assert key.strip()
with socket.socket() as so:so.bind(('127.0.0.1',0));port=so.getsockname()[1]
root=pathlib.Path(tempfile.mkdtemp(prefix='vsh-live-'));scratch=root/'scratch';scratch.mkdir();marker=secrets.token_hex(8);f=secrets.token_hex(8);file=scratch/'proof.txt';file.write_text(f);env=dict(SystemRoot=os.environ['SystemRoot'],VSH_PORT=str(port),VSH_CONNECTION_ID='basalt',VSH_MODEL_KEY=key,VSH_MODEL_BASE_URL=url,VSH_MODEL_ID=model,VSH_MOCK_SCENARIOS='0',VSH_DEMO_READONLY='1',VSH_WORKSPACE_ROOT=str(root));cookie='';passed=[]
def req(path,body=None):
 global cookie
 h=http.client.HTTPConnection('127.0.0.1',port,timeout=8);h.request('POST' if body else 'GET',path,json.dumps(body) if body else None,{'cookie':cookie,'x-vsh-token':cookie.partition('=')[2],'content-type':'application/json'});r=h.getresponse();raw=r.read();h.close();assert r.status in (200,202)
 if path=='/':cookie=r.getheader('set-cookie').split(';')[0];return
 return json.loads(raw)
def messages(s):return req('/api/sessions/'+s)['messages']
def verify(label,ok):print(label,ok,flush=True);passed.append(ok)
def run(label,prompt,answer,s='web',read=False):
 id=req('/api/runs',dict(session=s,prompt=prompt))['runId'];end=time.monotonic()+120
 while time.monotonic()<end:
  row=req('/api/runs/'+id)
  if row['status'] in ('succeeded','failed','cancelled'):break
  time.sleep(.25)
 else:raise TimeoutError()
 ms=[m for m in messages(s) if m['role']=='assistant' and m['runId']==id];txt=''.join(x.get('text','') for m in ms for x in m['content']);tools=[x['event'].get('ok') for x in row['events'] if x['event']['type']=='tool_finished'];print(label,row['status'],tools,len(txt),flush=True);verify(label,row['status']=='succeeded' and txt.strip()==answer and (not read or tools==[True]) and (s=='web' or marker not in json.dumps(row)))
for i in range(2):
 child=subprocess.Popen([shutil.which('node'),'apps/host/src/main.ts'],env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
 try:
  line=child.stdout.readline();assert url.encode() in line and b'basalt' in line;req('/');con=req('/api/connections')['connections'];assert len(con)==1 and 'basalt' in str(con) and model in str(con)
  if not i:
   run('首轮','记住本会话标记，只原样输出以下标记，不加其他文字：'+marker,marker);run('追问','只返回此前的本会话标记，不加其他文字。',marker);run('隔离','只返回此前的本会话标记；若本会话未提供过标记，只回答：未知','未知','other');saved=messages('web');verify('切回原会话',len(saved)==4)
  else:
   verify('重启原文与轮数',messages('web')==saved and len(saved)==4);run('重启续问','只返回此前的本会话标记，不加其他文字。',marker)
   for sess,path in [('web','proof.txt'),('relative','proof.txt'),('absolute',file.as_posix())]:run(sess,'请调用 file.read 读取 '+path+'，仅输出文件内的字符串，不要解释。',f,sess,True)
   verify('目录未改',list(scratch.iterdir())==[file] and file.read_text()==f)
 finally:
  if child.poll() is None:child.terminate()
  child.wait(timeout=10)
print('结果',sum(passed),len(passed));assert all(passed)
