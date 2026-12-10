import subprocess,os,time,tempfile,shutil
from playwright.sync_api import sync_playwright
PORT=3933; D=tempfile.mkdtemp()
env=dict(os.environ,PORT=str(PORT),DATA_DIR=D,ADMIN_RUT='12.345.678-5',ADMIN_PASSWORD='ClaveAdmin#2026',NODE_ENV='test')
srv=subprocess.Popen(['node','/home/claude/soim-servidor/server.js'],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT); time.sleep(1.5)
B='http://127.0.0.1:%d'%PORT; res=[]
def ck(c,m): res.append(bool(c)); print(('OK   ' if c else 'FALLA ')+m)
try:
  with sync_playwright() as p:
    br=p.chromium.launch(); ca=br.new_context(); ra=ca.request
    ra.post(B+'/api/login',data={'rut':'12345678-5','password':'ClaveAdmin#2026'}); ra.post(B+'/api/password',data={'current':'ClaveAdmin#2026','password':'NuevaAdmin#2026'})
    pg=ca.new_page(); pg.goto(B+'/equipos.html'); pg.wait_for_selector('#app:not([hidden])'); time.sleep(.8)
    pg.click('#tb-cli'); pg.fill('#c_new','Hospital Base San José de Osorno'); pg.click('#cf button.p'); time.sleep(.8)
    ck('Cliente creado' in pg.inner_text('#cmsg'),'se crea el cliente')
    pg.click('#cbody tr:first-child button.p2'); time.sleep(.4)
    ck(pg.is_visible('#sec-new') and 'Osorno' in pg.eval_on_selector('#n_client','e=>e.options[e.selectedIndex].text'),'«Agregar equipo» abre el alta con el cliente ya elegido')
    pg.select_option('#n_tipo',label='Tomógrafo (TAC)'); pg.fill('#n_mod','Revolution'); pg.fill('#n_ser','TC-1'); pg.click('#nf button.p'); time.sleep(1)
    ck('SOIM-000001' in pg.inner_text('#dtitle'),'equipo creado: '+pg.inner_text('#dtitle'))
    pg.click('#dback'); time.sleep(.5); pg.click('#tb-cli'); time.sleep(.5)
    ck('1' == pg.inner_text('#cbody tr:first-child td:nth-child(2)').strip(),'el cliente muestra 1 equipo')
    pg.click('#cbody tr:first-child button:has-text("Ver equipos")'); time.sleep(.8)
    ck(pg.is_visible('#sec-list') and pg.locator('#lbody tr').count()==1,'«Ver equipos» lista solo los de ese cliente')
    pg.click('#fnew'); ck(pg.eval_on_selector('#n_client','e=>e.options[e.selectedIndex].text')!='Elija el cliente…','«Nuevo equipo» desde la lista conserva el cliente filtrado')
    pg.goto(B+'/equipos.html'); time.sleep(.5)
    br.close()
finally:
  srv.terminate(); shutil.rmtree(D,ignore_errors=True)
print('TODO OK' if all(res) else 'HAY FALLOS')
