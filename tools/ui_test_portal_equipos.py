import subprocess,os,time,json,tempfile,shutil,base64
from playwright.sync_api import sync_playwright
PORT=3955; D=tempfile.mkdtemp()
env=dict(os.environ,PORT=str(PORT),DATA_DIR=D,ADMIN_RUT='12.345.678-5',ADMIN_PASSWORD='ClaveAdmin#2026',NODE_ENV='test')
srv=subprocess.Popen(['node','/home/claude/soim-servidor/server.js'],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT); time.sleep(1.5)
B='http://127.0.0.1:%d'%PORT; res=[]
def ck(c,m): res.append(bool(c)); print(('OK   ' if c else 'FALLA ')+m)
pdf=base64.b64encode(b'%PDF-1.4\n'+b'x'*300+b'\n%%EOF').decode()
try:
  with sync_playwright() as p:
    br=p.chromium.launch(); ca=br.new_context(); ra=ca.request
    ra.post(B+'/api/login',data={'rut':'12345678-5','password':'ClaveAdmin#2026'}); ra.post(B+'/api/password',data={'current':'ClaveAdmin#2026','password':'NuevaAdmin#2026'})
    ra.post(B+'/api/users',data={'rut':'11111111-1','name':'Ana','role':'tecnico','password':'ClaveTec#2026'})
    ra.post(B+'/api/users',data={'rut':'22222222-2','name':'Hospital','role':'cliente','cliente':'Hospital Base Osorno','password':'ClaveCli#2026'})
    ct=br.new_context(); ct.request.post(B+'/api/login',data={'rut':'11111111-1','password':'ClaveTec#2026'}); ct.request.post(B+'/api/password',data={'current':'ClaveTec#2026','password':'ClaveAna#2026'})
    for i,eq,ser,ti,f in [('a','Ecógrafo','S1','Mantenimiento preventivo','2026-05-01'),('b','Ecógrafo','S1','Mantenimiento correctivo','2026-06-01'),('c','Tomógrafo','T1','Inspección','2026-07-01')]:
        ct.request.post(B+'/api/reports',data={'id':i,'name':i+'.pdf','fecha':f,'cliente':'Hospital Base Osorno','tecnico':'Ana','equipo':eq,'tipo':ti,'modelo':'M','serie':ser,'pdf':pdf})
    ra.post(B+'/api/equipment/import')
    eid=[e for e in ra.get(B+'/api/equipment').json()['items'] if e['tipo']=='Ecógrafo'][0]['id']
    ra.patch(B+'/api/equipment/%d'%eid,data={'frecuencia_meses':6,'servicio':'Imagenología','observaciones':'SECRETO'})
    cc=br.new_context(viewport={'width':390,'height':844}); cc.request.post(B+'/api/login',data={'rut':'22222222-2','password':'ClaveCli#2026'}); cc.request.post(B+'/api/password',data={'current':'ClaveCli#2026','password':'ClaveCli#2027'})
    pg=cc.new_page(); pg.goto(B+'/portal.html'); pg.wait_for_selector('#rlist .rep'); pg.click('#tb-eq'); time.sleep(1)
    ck(pg.locator('#elist .rep').count()==2,'cliente ve sus 2 equipos registrados')
    t=pg.inner_text('#elist'); ck('Próximo mantenimiento preventivo' in t and 'SECRETO' not in t,'ve el próximo preventivo y no las observaciones internas')
    pg.screenshot(path='/tmp/portal_eq.png',full_page=True)
    pg.locator('#elist .rep').first.locator('button').click(); time.sleep(1)
    n=pg.locator('#rlist .rep').count(); ck(n in (1,2) and pg.is_visible('#eqchip'),'ver historial filtra por equipo (%d informes)'%n)
    br.close()
finally:
  srv.terminate(); shutil.rmtree(D,ignore_errors=True)
print('TODO OK' if all(res) else 'HAY FALLOS')
