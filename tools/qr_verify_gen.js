const Q=require('../public/qr.js');
const out=[];
const pid='ABCDEFGHJK';
const cases=[];
for(const e of ['L','M','Q','H']){
  cases.push(['https://informes.soim.cl/e/'+pid,e]);
  for(const n of [1,5,14,17,26,40,60,90,120,150,200]){ cases.push(['x'.repeat(n).replace(/x/g,(c,i)=>'abcXYZ019/:.-_'[i*7%15]),e]); }
}
cases.push(['Equipo ecógrafo ñandú €','M']);
for(const [t,e] of cases){ try{const q=Q.encode(t,e); out.push({t,e,v:q.version,size:q.size,m:q.modules.map(r=>r.map(x=>x?1:0).join(''))});}catch(err){} }
console.log(JSON.stringify(out));
