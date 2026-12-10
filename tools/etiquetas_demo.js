const L=require('../lib/etiquetas.js'), fs=require('fs');
const it={codigo:'SOIM-000123',public_id:'K7M2QX9HTP',modelo:'LOGIQ P9 R3',serie:'SN-00123456',tipo:'Ecógrafo'};
for(const f of ['70x50','50x50']){fs.writeFileSync('/tmp/'+f+'.pdf',L.labelsPdf([it],f));fs.writeFileSync('/tmp/'+f+'.svg',L.labelSvg(it,f));}
const many=[];for(let i=0;i<17;i++)many.push({...it,codigo:'SOIM-'+String(i+1).padStart(6,'0'),public_id:'K7M2QX9H'+String(10+i)});
fs.writeFileSync('/tmp/a4-70.pdf',L.labelsPdf(many,'a4-70x50'));fs.writeFileSync('/tmp/a4-50.pdf',L.labelsPdf(many,'a4-50x50'));
