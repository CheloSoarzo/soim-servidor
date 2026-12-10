import subprocess,os,time,json,tempfile,shutil
from playwright.sync_api import sync_playwright
PORT=3966; D=tempfile.mkdtemp()
env=dict(os.environ,PORT=str(PORT),DATA_DIR=D,ADMIN_RUT='12.345.678-5',ADMIN_PASSWORD='ClaveAdmin#2026',NODE_ENV='test')
srv=subprocess.Popen(['node','/home/claude/soim-servidor/server.js'],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT); time.sleep(1.5)
B='http://127.0.0.1:%d'%PORT; res=[]
def ck(c,m): res.append(bool(c)); print(('OK   ' if c else 'FALLA ')+m)
STUB="window.jspdf={jsPDF:function(){}};"
try:
  with sync_playwright() as p:
    br=p.chromium.launch()
    ca=br.new_context(); ra=ca.request
    ra.post(B+'/api/login',data={'rut':'12345678-5','password':'ClaveAdmin#2026'}); ra.post(B+'/api/password',data={'current':'ClaveAdmin#2026','password':'NuevaAdmin#2026'})
    ra.post(B+'/api/users',data={'rut':'11111111-1','name':'Ana Técnica','role':'tecnico','password':'ClaveTec#2026'})
    cid=ra.post(B+'/api/clients',data={'nombre':'Hospital Base San Jose Osorno'}).json()['id']
    e=ra.post(B+'/api/equipment',data={'client_id':cid,'tipo':'Ecógrafo','fabricante':'GE','modelo':'LOGIQ P9','serie':'SN-777'}).json()
    pid=ra.get(B+'/api/equipment/%d'%e['id']).json()['equipo']['public_id']
    ct=br.new_context(viewport={'width':390,'height':844}); ct.route('**/cdnjs.cloudflare.com/**',lambda r:r.fulfill(status=200,content_type='application/javascript',body=STUB))
    ct.request.post(B+'/api/login',data={'rut':'11111111-1','password':'ClaveTec#2026'}); ct.request.post(B+'/api/password',data={'current':'ClaveTec#2026','password':'ClaveAna#2026'})
    pg=ct.new_page(); errs=[]; pg.on('pageerror',lambda x:errs.append(str(x)))
    pg.goto(B+'/index.html'); pg.wait_for_selector('#ubar:not([hidden])'); time.sleep(1); pg.click('#chnew'); time.sleep(.3)
    ck(not pg.is_visible('#eqregw'),'sin cliente elegido, no se ofrece equipo registrado')
    pg.select_option('#cliente',label='Hospital Base San Jose Osorno'); time.sleep(.8)
    ck(pg.is_visible('#eqregw'),'al elegir cliente aparece "Equipo registrado"')
    opts=pg.locator('#eqreg option').all_inner_texts(); print(opts)
    ck(any('LOGIQ P9' in o and 'SN-777' in o for o in opts) and any('Equipo nuevo' in o for o in opts),'lista el equipo registrado y la opción de equipo nuevo')
    pg.select_option('#eqreg',index=1); time.sleep(.4)
    ck(pg.input_value('#eq')=='Ecógrafo','el tipo de equipo se completa solo')
    vals=pg.eval_on_selector_all('#eqbox input','els=>els.map(e=>e.value)'); print(vals)
    ck('GE LOGIQ P9' in vals and 'SN-777' in vals,'marca/modelo y serie se completan solos')
    ck('se agregará al historial' in pg.inner_text('#eqreginfo'),'aviso de historial: '+pg.inner_text('#eqreginfo'))
    pg.check('#tagbox input[data-t=repuestos]'); pg.check('#tagbox input[data-t=software]')
    pg.fill('#prob','Prueba'); pg.click('#save'); time.sleep(.5)
    d=pg.evaluate("JSON.parse(localStorage.getItem('informes-servicio-v1'))[0].d")
    ck(str(d.get('eqid'))==str(e['id']) and d.get('tags')==['repuestos','software'],'el borrador guarda equipo y etiquetas: %s %s'%(d.get('eqid'),d.get('tags')))
    # equipo nuevo desde terreno
    pg.select_option('#eq','Ecógrafo'); pg.select_option('#eqreg',value='__new'); time.sleep(.2)
    ck(pg.is_visible('#eqmake'),'opción de equipo nuevo muestra el botón de crear')
    ins=pg.locator('#eqbox input'); ins.nth(0).fill('Mindray DC-70'); ins.nth(1).fill('NEW-1')
    pg.click('#eqmake'); time.sleep(1.2)
    lst=ra.get(B+'/api/equipment?revisar=1').json()
    ck(len(lst['items'])==1 and lst['items'][0]['serie']=='NEW-1' and lst['items'][0]['modelo']=='Mindray DC-70','equipo nuevo creado por el técnico, por revisar')
    ck(str(pg.input_value('#eqreg'))==str(lst['items'][0]['id']),'queda seleccionado el equipo recién creado')
    # abrir desde el QR
    pg2=ct.new_page(); pg2.goto(B+'/e/'+pid); time.sleep(1.5)
    ck('SOIM-' in pg2.inner_text('#code') and pg2.is_visible('#full'),'página del QR (técnico con sesión) muestra la ficha completa')
    ck('Armando' in pg2.inner_text('#cts') and 'Marcelo' in pg2.inner_text('#cts'),'contactos visibles')
    pg2.screenshot(path='/tmp/qr_tec.png',full_page=True)
    pg2.click('#acts a.wa'); time.sleep(2.2)
    ck(pg2.is_visible('#eqregw') and str(pg2.input_value('#eqreg'))==str(e['id']) and pg2.input_value('#cliente')=='Hospital Base San Jose Osorno','"Elaborar informe de este equipo" abre el informe con el equipo precargado')
    # visita anónima
    ca2=br.new_context(viewport={'width':390,'height':844}); pg3=ca2.new_page(); pg3.goto(B+'/e/'+pid); time.sleep(1.2)
    ck(pg3.is_visible('#pub') and pg3.is_visible('#lgn') and not pg3.is_visible('#full'),'visita sin sesión: datos mínimos y formulario de ingreso')
    txt=pg3.inner_text('body'); ck('SN-777' not in txt and 'Osorno' not in txt,'visita sin sesión no ve serie ni cliente')
    pg3.screenshot(path='/tmp/qr_pub.png',full_page=True)
    pg4=ca2.new_page(); pg4.goto(B+'/e/ZZZZZZZZZZ'); time.sleep(.8); ck(pg4.is_visible('#nf'),'código inexistente muestra aviso')
    ck(not errs,'sin errores de JavaScript %s'%errs)
    br.close()
finally:
  srv.terminate(); shutil.rmtree(D,ignore_errors=True)
print('TODO OK' if all(res) else 'HAY FALLOS %d'%res.count(False))
