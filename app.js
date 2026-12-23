(function(){
var $=function(i){return document.getElementById(i)};
var PDFJS_L='vendor/pdf.min.js',PDFW_L='vendor/pdf.worker.min.js',pdfSrc=null;
var IMG=/\.(jpe?g|png|webp|gif|avif|bmp)$/i;
var relinked=null,openCol=null,books=[],cur=null,mode='auto',rtl=false,fitW=false,em='single',spreads=[],sp=0,urls={},io=null,view='all',DB=null,mem={},memF={},wake=null,saveT=0;

function store(k,v){try{if(v===undefined)return localStorage.getItem(k);localStorage.setItem(k,v)}catch(e){return null}}
var prefs={};try{prefs=JSON.parse(store('kr:prefs')||'{}')||{}}catch(e){}
if(prefs.mode)mode=prefs.mode;if(prefs.rtl)rtl=true;if(prefs.fitW)fitW=true;
if(prefs.theme)document.documentElement.dataset.theme=prefs.theme;
function savePrefs(){store('kr:prefs',JSON.stringify({mode:mode,rtl:rtl,fitW:fitW,auto:!!($('auto')&&$('auto').checked),tapsc:!!($('tapsc')&&$('tapsc').checked),link:!!($('link')&&$('link').checked),theme:document.documentElement.dataset.theme||''}))}
function msg(t){$('msg').textContent=t||''}

/* ---------- IndexedDB ---------- */
function rq(r){return new Promise(function(res,rej){r.onsuccess=function(){res(r.result)};r.onerror=function(){rej(r.error)}})}
function dbOpen(){return new Promise(function(res){
  try{var r=indexedDB.open('kuro-web',3);
    r.onupgradeneeded=function(){var d=r.result;if(!d.objectStoreNames.contains('meta'))d.createObjectStore('meta',{keyPath:'id'});if(!d.objectStoreNames.contains('files'))d.createObjectStore('files');if(!d.objectStoreNames.contains('dirs'))d.createObjectStore('dirs');if(!d.objectStoreNames.contains('thumbs'))d.createObjectStore('thumbs')};
    r.onsuccess=function(){DB=r.result;res()};r.onerror=function(){res()};r.onblocked=function(){res()};
  }catch(e){res()}})}
function st(n,m){return DB.transaction(n,m||'readonly').objectStore(n)}
function metaAll(){return DB?rq(st('meta').getAll()):Promise.resolve(Object.keys(mem).map(function(k){return mem[k]}))}
function metaPut(b){if(b._col)return metaPut(b._col);var o={};for(var k in b)if(k.charAt(0)!=='_')o[k]=b[k];
  if(o.subs)o.subs=o.subs.map(function(s){var t={};for(var k in s)if(k.charAt(0)!=='_')t[k]=s[k];return t});
  if(!DB){mem[o.id]=o;return Promise.resolve()}return rq(st('meta','readwrite').put(o))}
function filePut(id,f){if(!DB){memF[id]=f;return Promise.resolve()}return rq(st('files','readwrite').put(f,id))}
async function fileGet(id){
  var v=DB?await rq(st('files').get(id)):memF[id];
  if(v&&typeof v.getFile==='function'&&v.kind==='file'){   /* 保存的是文件句柄:直接读原文件 */
    try{
      var pm=await v.queryPermission({mode:'read'});
      if(pm!=='granted')pm=await v.requestPermission({mode:'read'});
      if(pm!=='granted')throw new Error('没有读取权限');
      return await v.getFile();
    }catch(e){throw new Error('无法读取原文件(可能被移动、删除或没有授权):'+(e.message||e.name))}
  }
  return v;
}
/* 导入时:勾选了"不复制"且有句柄就只存句柄,否则复制一份进浏览器 */
async function fileKeep(id,f){
  var lk=$('link'),h=f&&f.__h;
  if(h&&lk&&lk.checked&&DB){try{await filePut(id,h);return true}catch(e){}}
  await filePut(id,f);return false;
}
function bookDel(id){if(!DB){delete mem[id];delete memF[id];return Promise.resolve()}return rq(st('meta','readwrite').delete(id)).then(function(){return rq(st('files','readwrite').delete(id))})}

/* ---------- RAR / 7z / TAR(libarchive,内嵌) ---------- */
function shim(code){
  var fs={onmessage:null,postMessage:function(m){setTimeout(function(){if(w.onmessage)w.onmessage({data:m})})},addEventListener:function(){}};
  var w={onmessage:null,onerror:null,terminate:function(){},postMessage:function(m){setTimeout(function(){if(fs.onmessage)fs.onmessage({data:m})})}};
  window.__ks=fs;
  var s=document.createElement('script');
  s.src=URL.createObjectURL(new Blob(['(function(self,importScripts){'+code+'\n}).call(window.__ks,window.__ks,undefined);'],{type:'text/javascript'}));
  var ready=new Promise(function(r){s.onload=r});
  w.postMessage=function(m){ready.then(function(){if(fs.onmessage)fs.onmessage({data:m})})};
  document.head.appendChild(s);
  return w;
}
var wUrl=null;
function real(code){if(!wUrl)wUrl=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));return new Worker(wUrl)}
function ask(w,m,fn){return new Promise(function(res,rej){
  w.onmessage=function(e){var d=e.data;if(d&&d.type==='BUSY')return;fn(d,res,rej)};
  w.onerror=function(){rej(new Error('worker'))};
  w.postMessage(m);
})}
function timeout(p,ms){return new Promise(function(res,rej){var t=setTimeout(function(){rej(new Error('timeout'))},ms);p.then(function(v){clearTimeout(t);res(v)},function(e){clearTimeout(t);rej(e)})})}
/* RAR/7z 逐页提取:串行排队;解压器报错或这一页没有数据时立刻失败;
   超过 ms 没回应就当作卡死,重启解压器并重新打开压缩包,避免这一本后面所有页都跟着卡住 */
/* 备用解压器(官方 UnRAR):libarchive 解不了某些 RAR(如带 filter 的页面)时才加载。
   按“第几个文件”取,避免两个解压器对中文文件名的写法不同 */
var unrarCode=null;
function unrarFallback(file,list){
  var opening=null,w=null,chain=Promise.resolve(),closed=false;
  function start(){
    return opening||(opening=(async function(){
      var sig=new Uint8Array(await file.slice(0,4).arrayBuffer());
      if(String.fromCharCode.apply(null,sig)!=='Rar!')throw new Error('not rar');
      if(!unrarCode){var r=await fetch('vendor/unrar-worker.js');if(!r.ok)throw new Error('load');unrarCode=await r.text()}
      var u=URL.createObjectURL(new Blob([unrarCode],{type:'text/javascript'}));
      var c=new Worker(u);URL.revokeObjectURL(u);w=c;
      await timeout(ask(c,{type:'HELLO'},function(d,res){if(d.type==='READY')res()}),10000);
      await timeout(ask(c,{type:'OPEN',file:file},function(d,res,rej){if(d.type==='OPENED')res();else if(d.type==='ERROR')rej(new Error('open'))}),ARC_MS);
    })().catch(function(e){stop();throw e}));
  }
  function stop(){if(w){w.terminate();w=null}opening=null}
  return {
    get:function(p){
      var r=chain.then(async function(){
        if(closed)throw new Error('closed');
        await start();
        return timeout(ask(w,{type:'EXTRACT_AT',index:list.indexOf(p)},function(d,res,rej){
          if(d.type==='FILE')res(new Blob([d.entry.fileData]));else if(d.type==='NOFILE'||d.type==='ERROR')rej(new Error('解压失败'));
        }),ARC_MS).catch(function(e){if(e&&e.message==='timeout')stop();throw e});
      });
      chain=r.catch(function(){});return r;
    },
    close:function(){closed=true;stop()}
  };
}
function arcGetter(h){
  var chain=Promise.resolve();
  return function(p){
    var r=chain.then(function(){
      return timeout(ask(h.w,{type:'EXTRACT_SINGLE_FILE',target:p},function(d,res,rej){
        if(d.type==='FILE')res(new Blob([d.entry.fileData]));
        else if(d.type==='NOFILE')rej(new Error('这一页没有数据'));
        else if(d.type==='ERROR')rej(new Error('解压失败'));
      }),h.ms).catch(function(e){
        if(e&&e.message==='timeout'&&h.revive)return h.revive().then(function(){throw e},function(){throw e});
        throw e;
      });
    });
    chain=r.catch(function(){});return r;
  };
}
var arcShim=false,wCode=null;
/* 解压器(含 wasm)单独放在 vendor/archive-worker.js,第一次用到 RAR/7z 时才加载 */
async function workerCode(){
  if(!wCode){var r=await fetch('vendor/archive-worker.js');if(!r.ok)throw new Error('解压器文件加载失败');wCode=await r.text()}
  return wCode;
}
var ARC_MAX=1503238554,ZIP_MAX=1073741824,PDF_MAX=314572800,QUICK_MIN=50331648,PAGE_MS=120000,ARC_MS=90000;
function bigMsg(f,what,lim){return '“'+f.name+'”有 '+Math.round(f.size/1048576)+' MB,超过网页版能处理的上限('+what+' '+lim+')。网页版读取压缩包要把整个文件装进内存,会让页面崩溃。请用 WinRAR / 7-Zip 按卷拆成小文件,或转成 ZIP(CBZ,压缩方式选“存储”)。'}
function tooBig(f){var k=pkKind(f.name);return k==='arc'?f.size>ARC_MAX:k==='pdf'?f.size>PDF_MAX:false}
var pkJobs={},pkBad={};
try{pkBad=JSON.parse(store('kr:bad')||'{}')||{}}catch(e){pkBad={}}
function jobsSave(){store('kr:job',JSON.stringify(Object.keys(pkJobs).map(function(k){return {k:k,n:pkJobs[k]}})))}
function badSave(){store('kr:bad',JSON.stringify(pkBad))}
/* 上次生成封面时页面被系统杀掉:把当时正在处理的文件记为“跳过” */
(function(){
  var last=[];try{last=JSON.parse(store('kr:job')||'[]')||[]}catch(e){}
  if(last.length){
    last.forEach(function(j){pkBad[j.k]=j.n});badSave();store('kr:job','[]');
    setTimeout(function(){msg('上次生成封面时页面中断了。已跳过这些文件的封面(仍可导入):'+last.map(function(j){return j.n}).join('、'))},0);
  }
})();
addEventListener('pagehide',function(){store('kr:job','[]')});
var sharedW=null,sharedN=0,sharedT=0,sharedB=0;
function sharedDrop(){if(sharedW){try{sharedW.terminate()}catch(e){}sharedW=null;sharedN=0;sharedB=0}}
function sharedIdle(){clearTimeout(sharedT);sharedT=setTimeout(function(){if(!pkRun.arc&&!pkQ.arc.length)sharedDrop();else sharedIdle()},10000)}
async function arcOpen(file,shared){
  if(file.size>ARC_MAX)throw new Error(bigMsg(file,'RAR/7z','1.4 GB'));
  var code=await workerCode(),w=null;
  if(shared&&arcShim)shared=false;
  if(shared&&sharedW&&sharedN<12&&sharedB<268435456){w=sharedW;sharedN++;sharedB+=file.size}
  else if(shared)sharedDrop();
  for(var a=0;a<2&&!w;a++){
    var c=null;
    try{c=a?shim(code):real(code);await timeout(ask(c,{type:'HELLO'},function(d,res){if(d.type==='READY')res()}),6000);w=c;if(a)arcShim=true}
    catch(e){try{c&&c.terminate()}catch(_){}}
  }
  if(!w)throw new Error('解压器无法启动');
  if(shared&&!sharedW&&!arcShim){sharedW=w;sharedN=1;sharedB=file.size}
  var list=[];
  try{
    await ask(w,{type:'OPEN',file:file},function(d,res,rej){if(d.type==='OPENED')res();else if(d.type==='ERROR')rej(new Error('open'))});
    await ask(w,{type:'LIST_FILES'},function(d,res){if(d.type==='ENTRY'){if(d.entry.type==='FILE')list.push(d.entry.path)}else if(d.type==='END')res()});
  }catch(e){if(shared)sharedDrop();else try{w.terminate()}catch(_){}throw e}
  var h={w:w,ms:ARC_MS,revive:shared?null:async function(){
    try{h.w.terminate()}catch(_){}
    var c=arcShim?shim(code):real(code);
    await timeout(ask(c,{type:'HELLO'},function(d,res){if(d.type==='READY')res()}),6000);
    h.w=c;
    await ask(c,{type:'OPEN',file:file},function(d,res,rej){if(d.type==='OPENED')res();else if(d.type==='ERROR')rej(new Error('open'))});
  }};
  var main=arcGetter(h),alt=unrarFallback(file,list);
  return {list:list,close:function(){alt.close();if(shared&&h.w===sharedW){sharedIdle();return}try{h.w.terminate()}catch(e){}},
    get:function(p){return main(p).catch(function(e){return alt.get(p).catch(function(){throw e})})}};
}

/* ---------- PDF ---------- */
var scriptP={};
function loadScript(u){return scriptP[u]||(scriptP[u]=new Promise(function(res,rej){var s=document.createElement('script');s.src=u;s.onload=res;s.onerror=function(){rej(new Error('脚本加载失败'))};document.head.appendChild(s)}))}
async function pdfOpen(blob){
  if(blob.size>PDF_MAX)throw new Error(bigMsg(blob.name?blob:{name:'PDF',size:blob.size},'PDF','300 MB'));
  if(!pdfSrc){
    await loadScript(PDFJS_L);if(!window.pdfjsLib)throw new Error('PDF 组件加载失败');pdfSrc=PDFW_L;
  }
  pdfjsLib.GlobalWorkerOptions.workerSrc=pdfSrc;
  return pdfjsLib.getDocument({data:await blob.arrayBuffer(),isEvalSupported:false}).promise;
}
async function pdfPage(doc,i){
  var pg=await doc.getPage(i+1),sc=Math.min(3,Math.max(1.5,(window.devicePixelRatio||1)*1.2));
  var vp=pg.getViewport({scale:sc}),c=document.createElement('canvas');
  c.width=vp.width;c.height=vp.height;
  await pg.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
  return new Promise(function(r){c.toBlob(r,'image/jpeg',.9)});
}

/* ---------- 损坏 ZIP 修复 ---------- */
var repN=0;
async function zipRepair(file){
  var buf=await file.arrayBuffer(),dv=new DataView(buf),n=buf.byteLength,e=-1,ent={},td=new TextDecoder();
  for(var i=n-22;i>=Math.max(0,n-65557);i--){if(dv.getUint32(i,true)===0x06054b50){e=i;break}}
  if(e<0)throw new Error('找不到压缩包目录');
  var cnt=dv.getUint16(e+10,true),p=dv.getUint32(e+16,true);
  for(var k=0;k<cnt&&p+46<=n;k++){
    if(dv.getUint32(p,true)!==0x02014b50)break;
    var nl=dv.getUint16(p+28,true),el=dv.getUint16(p+30,true),cl=dv.getUint16(p+32,true),off=dv.getUint32(p+42,true);
    if(off+4>n||dv.getUint32(off,true)!==0x04034b50){
      for(var d=1;d<=4096&&off+d+4<=n;d++){if(dv.getUint32(off+d,true)===0x04034b50){off+=d;dv.setUint32(p+42,off,true);break}}
    }
    if(off+30<=n&&dv.getUint32(off,true)===0x04034b50)
      ent[td.decode(new Uint8Array(buf,p+46,nl))]={m:dv.getUint16(p+10,true),c:dv.getUint32(p+20,true),s:off+30+dv.getUint16(off+26,true)+dv.getUint16(off+28,true)};
    p+=46+nl+el+cl;
  }
  return {buf:buf,ent:ent};
}
async function zipLoad(f){
  if(f.size>=QUICK_MIN){
    try{
      var q=await zipQuick(f),files={},ok=q.names.length>0;
      var need=function(n){return IMG.test(n)||NEST.test(n)||/(^|\/)ComicInfo\.xml$/i.test(n)};   /* 只看会被读取的文件;无关文件(如 Thumbs.db)用了特殊压缩也不影响 */
      q.names.forEach(function(n){var t=q.ent[n];if(need(n)&&(t.enc||(t.m!==0&&t.m!==8)||(t.m===8&&!window.DecompressionStream)))ok=false;files[n]={dir:false}});
      if(ok)return {z:{files:files,file:function(n){
        var mk=function(t,k){return {name:k,async:function(type){return type==='string'?zipEntryBlob(f,t).then(function(b){return b.text()}):zipEntryBlob(f,t)}}};
        if(n instanceof RegExp){return q.names.filter(function(k){return n.test(k)}).map(function(k){return mk(q.ent[k],k)})}
        var t=q.ent[n];return t?mk(t,n):null}}};
    }catch(e){}
  }
  if(f.size>ZIP_MAX)throw new Error(bigMsg(f,'ZIP','1 GB'));
  try{return {z:await JSZip.loadAsync(f)}}catch(e){}
  var r=await zipRepair(f);repN++;
  return {z:await JSZip.loadAsync(r.buf),ent:r.ent,buf:r.buf};
}
async function zipPage(o,name){
  try{return await o.z.file(name).async('blob')}
  catch(e){var t=o.ent&&o.ent[name];if(!t||t.m!==8||!window.DecompressionStream)throw e;
    return new Response(new Blob([o.buf.slice(t.s,t.s+t.c)]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob()}
}

/* ---------- 导入 ---------- */
async function kindOf(f){
  var h=new Uint8Array(await f.slice(0,5).arrayBuffer());
  if(h[0]===0x50&&h[1]===0x4B)return 'zip';
  if(h[0]===0x25&&h[1]===0x50&&h[2]===0x44&&h[3]===0x46)return 'pdf';
  return 'arc';
}
async function thumb(blob){
  try{var bm;try{bm=await createImageBitmap(blob,{resizeWidth:320,resizeQuality:'medium'})}catch(e0){bm=await createImageBitmap(blob)}
    var w=320,h=Math.round(bm.height*w/bm.width),c=document.createElement('canvas');
    c.width=w;c.height=h;c.getContext('2d').drawImage(bm,0,0,w,h);bm.close&&bm.close();
    return await new Promise(function(r){c.toBlob(r,'image/jpeg',.8)});
  }catch(e){return blob}
}
function sortPages(a){a.sort(function(x,y){return x.localeCompare(y,undefined,{numeric:true,sensitivity:'base'})});return a}
function imgOnly(names){return names.filter(function(n){return IMG.test(n)&&n.indexOf('__MACOSX')<0&&n.split('/').pop().charAt(0)!=='.'})}
/* RAR / 7z 里个别页解不出来时,换后面的页做封面,不让整本导入失败 */
var skipNotes=[];
async function coverPage(get,pages,name){
  for(var i=0;i<pages.length&&i<10;i++){
    try{var b=await get(pages[i]);if(i)skipNotes.push('“'+name+'”有页面读不出来:'+pages.slice(0,i).map(baseName).join('、'));return b}
    catch(e){if(e&&e.message==='timeout')throw e}
  }
  throw new Error('里面的图片解不出来(文件损坏或压缩方式不支持),请用 7-Zip 转成 CBZ 再导入');
}
async function importFile(f){
  var id=f.name+':'+f.size+':'+f.lastModified;
  var ex=books.filter(function(b){return b.id.indexOf(f.name+':'+f.size+':')===0})[0];
  if(ex){if(!ex.cleared)return 'dup';ex.linked=await fileKeep(ex.id,f);ex.cleared=false;await metaPut(ex);relinked=ex;return 'back'}
  var kind=await kindOf(f),title=f.name.replace(/\.[^.]+$/,''),pages=[],n=0,cover;
  if(kind==='pdf'){
    var d=await pdfOpen(f);n=d.numPages;cover=await pdfPage(d,0);
  }else if(kind==='zip'){
    var zo=await zipLoad(f),z=zo.z;
    var allf=Object.keys(z.files).filter(function(k){return !z.files[k].dir}),plan=planUnits(allf);
    if(isCol(plan))return importCol(f,'zip',{list:allf,get:function(nm){return zipPage(zo,nm)}},plan,title);
    pages=sortPages(imgOnly(allf));
    if(!pages.length)throw new Error('没有找到图片');
    n=pages.length;
    var ci=z.file(/(^|\/)ComicInfo\.xml$/i)[0];
    if(ci){try{var x=new DOMParser().parseFromString(await ci.async('string'),'text/xml');
      var g=function(t){var e=x.getElementsByTagName(t)[0];return e?e.textContent.trim():''};
      title=[g('Series'),g('Number')&&('#'+g('Number')),g('Title')].filter(Boolean).join(' ')||title}catch(e){}}
    cover=await zipPage(zo,pages[0]);
  }else{
    var a=await arcOpen(f),plan2=planUnits(a.list);
    if(isCol(plan2))return importCol(f,'arc',a,plan2,title);
    pages=sortPages(imgOnly(a.list));
    if(!pages.length)throw new Error('没有找到图片');
    n=pages.length;cover=await coverPage(a.get,pages,f.name);
  }
  var b={id:id,size:f.size,name:f.name,kind:kind,title:title,pages:pages,n:n,cover:await thumb(cover),page:0,fav:false,tags:[],added:Date.now()};
  b.linked=await fileKeep(id,f);await metaPut(b);books.push(b);
  return 'ok';
}
/* ---------- 一个压缩包里有多本书 ---------- */
var NEST=/\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar|pdf)$/i;
function okName(n){return n.indexOf('__MACOSX')<0&&n.split('/').pop().charAt(0)!=='.'}
function baseName(n){return n.split('/').pop()}
function gather(nd){var o=nd.i.slice();Object.keys(nd.d).forEach(function(k){o=o.concat(gather(nd.d[k]))});return o}
/* 返回压缩包里的"书":内嵌的压缩包各算一本;图片按文件夹分,同一层有两个以上文件夹时每个文件夹算一本 */
function planUnits(list){
  var names=list.filter(okName),nest=[],imgs=[];
  names.forEach(function(n){
    if(NEST.test(n))nest.push({t:'nest',path:n,title:baseName(n).replace(/\.[^.]+$/,'')});
    else if(IMG.test(n))imgs.push(n);
  });
  var root={d:{},i:[]};
  imgs.forEach(function(n){var p=n.split('/');p.pop();var nd=root;p.forEach(function(s){nd=nd.d[s]||(nd.d[s]={d:{},i:[]})});nd.i.push(n)});
  var nd=root;
  for(;;){var k1=Object.keys(nd.d);if(k1.length===1&&nd.i.length<4)nd=nd.d[k1[0]];else break}
  var ks=Object.keys(nd.d),dirs=[];
  if(ks.length>=2){
    ks.forEach(function(k){dirs.push({t:'dir',title:k,pages:sortPages(gather(nd.d[k]))})});
    if(nd.i.length>=4)dirs.push({t:'dir',title:'',pages:sortPages(nd.i.slice())});
  }else if(imgs.length)dirs.push({t:'dir',title:'',pages:sortPages(imgs.slice())});
  if(nest.length)dirs=dirs.filter(function(u){return u.pages.length>=4});
  dirs.forEach(function(u){if(!u.title)u.title='其他'});
  var all=nest.concat(dirs),other=all.filter(function(u){return u.title==='其他'&&u.t==='dir'});
  all=all.filter(function(u){return other.indexOf(u)<0});
  all.sort(function(a,b){return a.title.localeCompare(b.title,undefined,{numeric:true,sensitivity:'base'})});
  return all.concat(other);
}
function isCol(plan){return plan.length>=2||(plan.length===1&&plan[0].t==='nest')}
function linkCol(c){if(c.subs)c.subs.forEach(function(s){s._col=c})}
async function archOpen2(f,kind,shared){
  if(kind==='zip'){var zo=await zipLoad(f);return {list:Object.keys(zo.z.files).filter(function(k){return !zo.z.files[k].dir}),get:function(nm){return zipPage(zo,nm)}}}
  return arcOpen(f,shared);
}
async function nestOpen(A,path){
  var blob=await A.get(path),k=await kindOf(blob);
  if(k==='pdf'){var d=await pdfOpen(blob);return {pdf:true,n:d.numPages,list:[],get:function(i){return pdfPage(d,i)}}}
  if(k==='zip'){var zo=await zipLoad(blob);return {list:Object.keys(zo.z.files).filter(function(x){return !zo.z.files[x].dir}),get:function(nm){return zipPage(zo,nm)}}}
  var fl=blob;try{fl=new File([blob],baseName(path))}catch(e){}
  var a=await arcOpen(fl);return {list:a.list,get:a.get};
}
/* 读出一本子书的页数和封面(内嵌压缩包要先解出来) */
async function resolveSub(col,s,A){
  var cov;
  if(s.t==='dir'){cov=col.kind==='arc'?await coverPage(A.get,s.pages,s.title):await A.get(s.pages[0])}
  else{
    var N=await nestOpen(A,s.path);
    if(N.pdf){s.n=N.n;s.pages=[];cov=await N.get(0)}
    else{
      var pg=sortPages(imgOnly(N.list));
      if(!pg.length)throw new Error('没有找到图片');
      s.pages=pg;s.n=pg.length;cov=await N.get(pg[0]);
    }
  }
  s.cover=await thumb(cov);s.err=0;
  if(s._cu){URL.revokeObjectURL(s._cu);s._cu=null}
}
async function subSource(b,A){
  if(b.t==='dir')return {get:function(i){return A.get(b.pages[i])}};
  var N=await nestOpen(A,b.path);
  return N.pdf?{get:function(i){return N.get(i)}}:{get:function(i){return N.get(b.pages[i])}};
}
async function importCol(f,kind,A,plan,title){
  var id=f.name+':'+f.size+':'+f.lastModified;
  var subs=plan.map(function(u,i){
    return u.t==='dir'?{id:id+'#'+i,t:'dir',title:u.title,pages:u.pages,n:u.pages.length,page:0}
                     :{id:id+'#'+i,t:'nest',title:u.title,path:u.path,pages:null,n:0,page:0};
  });
  var c={id:id,size:f.size,name:f.name,kind:kind,subs:subs,title:title,n:subs.length,pages:[],page:0,cover:null,fav:false,tags:[],added:Date.now()};
  for(var i=0;i<subs.length&&!c.cover;i++){try{await resolveSub(c,subs[i],A);c.cover=subs[i].cover}catch(e){subs[i].err=1}}
  if(!c.cover)throw new Error('没有找到图片');
  linkCol(c);
  c.linked=await fileKeep(id,f);await metaPut(c);books.push(c);
  return 'ok';
}
var filling={};
/* 打开合集后,在后台依次补全其余子书的封面 */
async function fillCol(col){
  if(filling[col.id]||col.cleared)return;
  var todo=col.subs.filter(function(s){return !s.cover&&!s.err});
  if(!todo.length)return;
  filling[col.id]=1;
  try{
    var f=await fileGet(col.id);if(!f)return;
    var A=await archOpen2(f,col.kind);
    for(var i=0;i<todo.length;i++){
      if(openCol!==col)break;
      try{await resolveSub(col,todo[i],A)}catch(e){todo[i].err=1}
      metaPut(col);if(openCol===col)renderLib();
    }
  }catch(e){}
  delete filling[col.id];
}
async function importAll(list){
  msg('');skipNotes=[];var fails=[],k=0,files=Array.prototype.slice.call(list);
  for(var i=0;i<files.length;i++){
    msg('正在导入 '+(i+1)+' / '+files.length+':'+files[i].name);
    try{var r=await importFile(files[i]);if(r==='ok'||r==='back')k++}
    catch(e){fails.push('“'+files[i].name+'”('+(e.message||'无法打开')+')')}
    renderLib();
  }
  msg(fails.length?('以下文件导入失败:'+fails.join('、')):(k?(repN?'有压缩包的目录轻微损坏,已自动修复后导入。个别页面可能有轻微花屏。':''):'这些文件已在书架中。'));
  if(skipNotes.length)msg(($('msg').textContent+' 已导入,但'+skipNotes.join(';')).trim());
  if(relinked){var rl=relinked;relinked=null;if(rl.subs){openCol=rl;renderLib();fillCol(rl)}else openBook(rl)}
}

/* ---------- 书架 ---------- */
function allTags(){var s={};books.forEach(function(b){b.tags.forEach(function(t){s[t]=1})});return Object.keys(s).sort()}
var selMode=false,sel={};
function fsize(b){return b.size||+b.id.split(':').slice(-2)[0]||0}
function mb(n){return (n/1048576).toFixed(1)+' MB'}
function progOf(b){return b.n>1&&b.page>0?Math.round((b.page+1)/b.n*100):0}
function nextVol(){
  if(cur&&cur._col){
    var cs=cur._col.subs,nx0=cs[cs.indexOf(cur)+1];
    if(!nx0){$('pg').textContent='已读完这一套';return}
    closeBook();openBook(nx0);return;
  }
  if(!cur||!cur.series){$('pg').textContent='已是最后一页';return}
  var l=books.filter(function(b){return b.series===cur.series}).sort(function(a,b){return a.title.localeCompare(b.title,undefined,{numeric:true})});
  var nx=l[l.indexOf(cur)+1];
  if(!nx){$('pg').textContent='这个系列已读完';return}
  closeBook();if(nx.cleared)relink(nx);else openBook(nx);
}
function renderHist(g){
  var q=$('q').value.trim().toLowerCase(),n=Object.keys(sel).length;
  var flat=[];books.forEach(function(b){if(b.subs)b.subs.forEach(function(s){flat.push(s)});else flat.push(b)});
  var list=flat.filter(function(b){return b.last&&(!q||b.title.toLowerCase().indexOf(q)>=0)}).sort(function(a,b){return b.last-a.last});
  var bar=document.createElement('div');bar.className='hbar';
  var sp1=document.createElement('span');sp1.textContent=list.length+' 条记录';bar.appendChild(sp1);
  var bs=document.createElement('button');bs.textContent=selMode?'取消':'选择';bs.onclick=function(){selMode=!selMode;sel={};renderLib()};bar.appendChild(bs);
  if(selMode){
    var ba=document.createElement('button');ba.textContent='全选';ba.onclick=function(){list.forEach(function(b){sel[b.id]=1});renderLib()};bar.appendChild(ba);
    var bd=document.createElement('button');bd.className='pri';bd.textContent='删除所选('+n+')';bd.disabled=!n;
    bd.onclick=function(){list.forEach(function(b){if(sel[b.id]){b.last=0;metaPut(b)}});selMode=false;sel={};renderLib()};bar.appendChild(bd);
  }
  g.appendChild(bar);
  if(!list.length){var e=document.createElement('div');e.className='empty';e.textContent='还没有阅读记录。';g.appendChild(e);return}
  list.forEach(function(b){
    var r=document.createElement('button');r.className='hrow';
    r.innerHTML='<img alt=""><div class="hi"><div class="ht"></div><div class="hf"></div><div class="hm"></div><div class="hp"><i></i></div></div>';
    r.querySelector('img').src=coverUrl(b);
    r.querySelector('.ht').textContent=b.title;
    r.querySelector('.hf').textContent=b._col?(b._col.name+'  ›  '+b.title):(b.name+'  ·  '+(b.name.split('.').pop()||'').toUpperCase()+'  ·  '+mb(fsize(b)));
    r.querySelector('.hm').textContent=new Date(b.last).toLocaleString('zh-CN',{hour12:false});
    r.querySelector('.hp i').style.width=progOf(b)+'%';
    if(selMode&&sel[b.id])r.classList.add('sel');
    r.onclick=function(){if(selMode){if(sel[b.id])delete sel[b.id];else sel[b.id]=1;renderLib()}else if((b._col||b).cleared)relink(b._col||b);else openBook(b)};
    g.appendChild(r);
  });
}
function isDone(s){return s.n>1&&s.page>=s.n-1}
function coverUrl(b){
  if(!b._cu){var c=b.cover||(b._col&&b._col.cover);if(!c)return '';b._cu=URL.createObjectURL(c)}
  return b._cu;
}
function mkCard(b){
  var host=b._col||b,isC=!!b.subs;
  var el=document.createElement('div');el.className='card'+(isC?' col':'');
  el.innerHTML='<button class="k"><img alt=""><span class="sh"></span><span class="st"></span><span class="ti"></span><span class="pb"><i></i></span></button><button class="mo" aria-label="编辑标题、标签和系列">⋯</button>';
  var k=el.querySelector('.k'),st=el.querySelector('.st'),pc=0,u=coverUrl(b);
  if(u)k.querySelector('img').src=u;
  el.querySelector('.ti').textContent=(b.fav?'♥ ':'')+b.title;
  if(isC){
    pc=Math.round(b.subs.filter(isDone).length/b.subs.length*100);
    st.textContent='共 '+b.subs.length+' 本';st.className='st cl';
    if(b.cleared)k.classList.add('off');
  }else if(b._col){
    pc=progOf(b);
    if(b.err){st.textContent='无法读取';k.classList.add('off')}
    else if(!b.cover){st.textContent='读取中…';st.className='st ld'}
    else if(isDone(b)){st.textContent='已读完';st.className='st dn'}
    else if(b.page>0){st.textContent='阅读中 '+pc+'%';st.className='st rd'}
    else st.textContent='新的';
  }else{
    pc=progOf(b);
    if(b.cleared){st.textContent='需重选文件';k.classList.add('off')}
    else if(b.n>1&&b.page>=b.n-1){st.textContent='已读完';st.className='st dn'}
    else if(b.page>0){st.textContent='阅读中 '+pc+'%';st.className='st rd'}
    else st.textContent='新的';
  }
  el.querySelector('.pb i').style.width=pc+'%';
  el.querySelector('.mo').onclick=function(){edit(b)};
  k.onclick=function(){
    if(isC){openCol=b;$('q').value='';renderLib();window.scrollTo(0,0);fillCol(b)}
    else if(host.cleared)relink(host);
    else openBook(b);
  };
  return el;
}
function renderCol(g){
  var c=openCol,q=$('q').value.trim().toLowerCase();
  g.className='';
  var bar=document.createElement('div');bar.className='cbar';
  var bb=document.createElement('button');bb.textContent='‹ 书架';bb.onclick=function(){openCol=null;$('q').value='';renderLib()};
  var tt=document.createElement('b');tt.textContent=c.title;
  var sm=document.createElement('small');sm.textContent='共 '+c.subs.length+' 本'+(c.cleared?'  ·  缓存已清理,打开前需重新选择原文件':'');
  var mo=document.createElement('button');mo.textContent='⋯';mo.setAttribute('aria-label','编辑这个合集');mo.onclick=function(){edit(c)};
  bar.appendChild(bb);bar.appendChild(tt);bar.appendChild(sm);bar.appendChild(mo);g.appendChild(bar);
  var list=c.subs.filter(function(s){return !q||s.title.toLowerCase().indexOf(q)>=0});
  if(!list.length){var e=document.createElement('div');e.className='empty';e.textContent='没有符合条件的书。';g.appendChild(e);return}
  var inner=document.createElement('div');inner.className='grid';
  list.forEach(function(s){inner.appendChild(mkCard(s))});
  g.appendChild(inner);
}
function lastRead(){
  var best=null;
  books.forEach(function(b){(b.subs||[b]).forEach(function(x){if(x.last&&(!best||x.last>best.last))best=x})});
  return best;
}
function updResume(){
  var r=$('resume');if(!r)return;
  var b=lastRead();r._b=b;r.disabled=!b;
  r.querySelector('.rs').textContent=b?(b._col?b._col.title+' / ':'')+b.title+(b.n>1?'  '+(Math.min(b.page+1,b.n))+'/'+b.n:''):'还没有阅读记录';
}
function renderLib(){
  updResume();storSoon();
  var ch=$('chips');ch.innerHTML='';
  var ser={};books.forEach(function(b){if(b.series)ser[b.series]=1});
  var items=[['all','全部'],['fav','收藏'],['hist','历史']]
    .concat(Object.keys(ser).sort().map(function(s){return ['s:'+s,'合集 '+s]}))
    .concat(allTags().map(function(t){return ['t:'+t,t]}));
  if(!items.some(function(i){return i[0]===view}))view='all';
  items.forEach(function(it){var c=document.createElement('button');c.className='chip';c.textContent=it[1];c.setAttribute('aria-pressed',String(view===it[0]));c.onclick=function(){view=it[0];openCol=null;selMode=false;sel={};renderLib()};ch.appendChild(c)});
  var g=$('grid');g.innerHTML='';
  if(view==='hist'){g.className='';renderHist(g);return}
  if(openCol&&books.indexOf(openCol)>=0){ch.innerHTML='';renderCol(g);return}
  openCol=null;g.className='grid';
  var q=$('q').value.trim().toLowerCase(),bySer=view.slice(0,2)==='s:';
  var list=books.filter(function(b){
    if(view==='fav'&&!b.fav)return false;
    if(view.slice(0,2)==='t:'&&b.tags.indexOf(view.slice(2))<0)return false;
    if(bySer&&b.series!==view.slice(2))return false;
    return !q||(b.title+' '+b.tags.join(' ')+' '+(b.series||'')+' '+(b.subs?b.subs.map(function(s){return s.title}).join(' '):'')).toLowerCase().indexOf(q)>=0;
  });
  list.sort(bySer?function(a,b){return a.title.localeCompare(b.title,undefined,{numeric:true})}:function(a,b){return b.added-a.added});
  if(!list.length){g.className='';g.innerHTML='<div class="empty"></div>';g.firstChild.textContent=books.length?'没有符合条件的漫画。':'书架还是空的。点击上方区域添加漫画。';return}
  list.forEach(function(b){g.appendChild(mkCard(b))});
}
function renderLibOld(){
  var ch=$('chips');ch.innerHTML='';
  var items=[['all','全部'],['fav','收藏']].concat(allTags().map(function(t){return ['t:'+t,t]}));
  if(!items.some(function(i){return i[0]===view}))view='all';
  items.forEach(function(it){var c=document.createElement('button');c.className='chip';c.textContent=it[1];
    c.setAttribute('aria-pressed',String(view===it[0]));c.onclick=function(){view=it[0];renderLib()};ch.appendChild(c)});
  var q=$('q').value.trim().toLowerCase();
  var list=books.filter(function(b){
    if(view==='fav'&&!b.fav)return false;
    if(view.slice(0,2)==='t:'&&b.tags.indexOf(view.slice(2))<0)return false;
    return !q||(b.title+' '+b.tags.join(' ')).toLowerCase().indexOf(q)>=0;
  }).sort(function(a,b){return b.added-a.added});
  var g=$('grid');g.innerHTML='';
  if(!list.length){g.innerHTML='<div class="empty"></div>';g.firstChild.textContent=books.length?'没有符合条件的漫画。':'书架还是空的。点击上方区域添加漫画。';return}
  list.forEach(function(b){
    if(!b._cu)b._cu=URL.createObjectURL(b.cover);
    var el=document.createElement('div');el.className='card';
    el.innerHTML='<button class="book"><div class="cv"><img alt=""><span class="bdg"></span></div><div class="t"></div><small></small><div class="tg"></div><div class="p"><i></i></div></button><button class="fv" aria-label="收藏">♥</button><button class="mo" aria-label="编辑标题和标签">⋯</button>';
    el.querySelector('img').src=b._cu;
    el.querySelector('.t').textContent=b.title;
    var bd=el.querySelector('.bdg');
    if(b.n>1&&b.page>=b.n-1){bd.textContent='已读完';bd.className='bdg done'}else if(b.page>0){bd.textContent=Math.round((b.page+1)/b.n*100)+'%'}else bd.textContent='未读';
    if(b.cleared)el.querySelector('.book').classList.add('off');
    el.querySelector('small').textContent=(b.kind==='pdf'?'PDF · ':'')+(b.page>0?('读到第 '+(b.page+1)+' / '+b.n+' 页'):('共 '+b.n+' 页'));
    el.querySelector('.tg').textContent=b.tags.join('  ');
    if(b.cleared)el.querySelector('small').textContent+=' · 缓存已清理';
    el.querySelector('i').style.width=(b.page>0?Math.round((b.page+1)/b.n*100):0)+'%';
    var fv=el.querySelector('.fv');fv.setAttribute('aria-pressed',String(b.fav));fv.textContent=b.fav?'♥':'♡';
    fv.onclick=function(){b.fav=!b.fav;metaPut(b);renderLib()};
    el.querySelector('.mo').onclick=function(){edit(b)};
    el.querySelector('.book').onclick=function(){if(b.cleared)relink(b);else openBook(b)};
    g.appendChild(el);
  });
}
var editing=null,delArmed=false;
function edit(b){editing=b;delArmed=false;$('edel').textContent='删除';$('etitle').value=b.title;var sb=!!b._col;[$('etags'),$('eser'),$('efav')].forEach(function(x){x.parentNode.classList.toggle('hide',sb)});
  $('eclr').classList.toggle('hide',sb||!!b.cleared);$('edel').classList.toggle('hide',sb);$('eser').value=b.series||'';$('efav').checked=!!b.fav;$('etags').value=(b.tags||[]).join(', ');$('ed').classList.remove('hide');$('etitle').focus()}
function closeEd(){$('ed').classList.add('hide');editing=null}
$('ecl').onclick=closeEd;
$('esv').onclick=function(){
  var b=editing;if(!b)return;
  if(b._col){b.title=$('etitle').value.trim()||b.title;metaPut(b);closeEd();renderLib();return}
  b.title=$('etitle').value.trim()||b.title;b.series=$('eser').value.trim();b.fav=$('efav').checked;
  b.tags=$('etags').value.split(/[,\uFF0C\u3001]/).map(function(s){return s.trim()}).filter(function(s,i,a){return s&&a.indexOf(s)===i});
  metaPut(b);closeEd();renderLib();
};
$('edel').onclick=function(){
  if(!delArmed){delArmed=true;this.textContent='再点一次确认删除';return}
  var b=editing;closeEd();
  bookDel(b.id).then(function(){books=books.filter(function(x){return x!==b});if(b._cu)URL.revokeObjectURL(b._cu);renderLib()});
};
function clearCache(b){
  b.cleared=true;metaPut(b);
  var p=DB?rq(st('files','readwrite').delete(b.id)):(delete memF[b.id],Promise.resolve());
  p.then(function(){msg('已清理“'+b.title+'”的缓存,封面、进度和标签仍保留。再次阅读时需要重新选择这个文件。');renderLib()});
}
function relink(b){msg('“'+b.title+'”的缓存已清理。请重新选择原文件“'+b.name+'”,选好后会自动打开。');$('file').click()}
$('eclr').onclick=function(){var b=editing;if(!b)return;closeEd();clearCache(b)};
$('q').oninput=renderLib;

/* ---------- 阅读器 ---------- */
function N(){return cur._u?cur._u.length:cur.n}
function unitOf(img){for(var i=0;i<cur._u.length;i++)if(cur._u[i].p>=img)return i;return cur._u.length-1}
function jpegSize(u){
  if(u[0]!==0xff||u[1]!==0xd8)return null;
  var i=2;
  while(i<u.length-9){
    if(u[i]!==0xff){i++;continue}
    var m=u[i+1];
    if(m===0xd8||m===0x01||(m>=0xd0&&m<=0xd7)||m===0xff){i+=m===0xff?1:2;continue}
    if(m>=0xc0&&m<=0xcf&&m!==0xc4&&m!==0xc8&&m!==0xcc)return [(u[i+7]<<8)|u[i+8],(u[i+5]<<8)|u[i+6]];
    i+=2+((u[i+2]<<8)|u[i+3]);
  }
  return null;
}
async function isSpread(blob){
  try{
    var d=jpegSize(new Uint8Array(await blob.slice(0,262144).arrayBuffer()));
    if(!d){var bm=await createImageBitmap(blob);d=[bm.width,bm.height];if(bm.close)bm.close()}
    return d[0]>d[1]*1.15;
  }catch(e){return false}
}
async function cropHalf(blob,right){
  var bm=await createImageBitmap(blob),w=Math.floor(bm.width/2),c=document.createElement('canvas');
  c.width=w;c.height=bm.height;
  c.getContext('2d').drawImage(bm,right?bm.width-w:0,0,w,bm.height,0,0,w,bm.height);
  if(bm.close)bm.close();
  return new Promise(function(r){c.toBlob(r,'image/jpeg',.92)});
}
function buildUnits(b){
  var u=[],first=rtl?'R':'L',second=rtl?'L':'R';
  for(var i=0;i<b.n;i++){
    if(b.sp.charAt(i)==='1')u.push({p:i,h:first},{p:i,h:second});else u.push({p:i});
  }
  b._u=u;
}
async function prepSplit(b){
  b._u=null;if(!b.split)return;
  if(!b.sp||b.sp.length!==b.n){
    var s='';
    for(var i=0;i<b.n;i++){
      $('pg').textContent='分析跨页 '+(i+1)+' / '+b.n;
      s+=(await isSpread(await b._src.get(i)))?'1':'0';
    }
    b.sp=s;metaPut(b);
  }
  if(b.sp.indexOf('1')<0){b.split=false;msg('这本书里没有找到横向的双页扫描,不需要拆分。');metaPut(b);return}
  buildUnits(b);
}
var failWhy={};
/* 页面读不出来时显示在页面位置上的说明图(SVG,不需要内联样式) */
function failImg(i){
  var why=failWhy[i]||'',l1='第 '+(i+1)+' 页读取失败',l2,l3;
  if(why==='timeout'){l2='等了很久没有结果';l3='翻走再翻回来会重试'}
  else if(cur&&cur.kind==='arc'){l2='这一页损坏,或这个 RAR / 7z 用了阅读器不支持的压缩方式';l3='请用 7-Zip 转成 CBZ(ZIP)再导入'}
  else{l2='这一页的数据读不出来';l3='文件可能损坏;翻走再翻回来会重试'}
  var t=function(y,txt,sz,op){return '<text x="320" y="'+y+'" text-anchor="middle" font-size="'+sz+'" fill="#9aa0aa" fill-opacity="'+op+'" font-family="sans-serif">'+txt+'</text>'};
  var svg='<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">'+t(150,l1,28,1)+t(200,l2,20,.9)+t(235,l3,20,.9)+'</svg>';
  return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
}
function getUrl(i){
  if(i<0||i>=N())return Promise.resolve('');
  if(!urls[i]){
    var u=cur._u?cur._u[i]:{p:i},p=timeout(Promise.resolve().then(function(){return cur._src.get(u.p)}),PAGE_MS).then(function(b){return u.h?cropHalf(b,u.h==='R'):b}).then(function(b){return URL.createObjectURL(b)}).catch(function(e){failWhy[i]=(e&&e.message)||'';if(urls[i]===p)delete urls[i];return ''});  /* 失败不缓存,下次会重试 */
    urls[i]=p;
  }
  return urls[i];
}
/* 只保留 [lo,hi] 范围内的页面,其余释放,长篇/PDF 不会越看越占内存 */
function trimUrls(lo,hi){
  Object.keys(urls).forEach(function(k){
    var i=+k;if(i>=lo&&i<=hi)return;
    var pr=urls[k];delete urls[k];
    pr.then(function(u){if(u)URL.revokeObjectURL(u)});
    if(em==='scroll'){var im=$('stage').children[i];if(im&&im.getAttribute('src')){im.style.minHeight=im.offsetHeight+'px';im.removeAttribute('src')}}
  });
}
function effMode(){return mode==='auto'?((innerWidth>innerHeight*1.15&&!(cur&&cur.split))?'double':'single'):mode}
async function openBook(b){
  msg('');$('busy')&&$('busy').remove();
  var hint=document.createElement('div');hint.id='busy';hint.textContent='正在打开…';
  try{
    var host=b._col||b,f=await fileGet(host.id);if(!f)throw new Error('文件已丢失,请删除后重新导入');
    var src;
    if(b._col){
      var A=await archOpen2(f,host.kind);
      if(!b.pages){await resolveSub(host,b,A);metaPut(host)}
      src=await subSource(b,A);
    }else if(b.kind==='pdf'){var d=await pdfOpen(f);src={get:function(i){return pdfPage(d,i)}}}
    else if(b.kind==='zip'){var zo=await zipLoad(f);src={get:function(i){return zipPage(zo,b.pages[i])}}}
    else{var a=await arcOpen(f);src={get:function(i){return a.get(b.pages[i])}}}
    cur=b;cur._src=src;urls={};
  }catch(e){msg('无法打开“'+b.title+'”:'+(e.message||'未知错误'));return}
  $('lib').classList.add('hide');$('rd').classList.remove('hide');$('rd').classList.remove('off');
  $('ttl').textContent=(b._col?b._col.title+' / ':'')+b.title;if(b.mode!==undefined)mode=b.mode;if(b.rtl!==undefined)rtl=b.rtl;if(b.fitW!==undefined)fitW=b.fitW;b.last=Date.now();metaPut(b);await prepSplit(b);$('rng').max=N();
  syncCtl();layout(b.page);
  try{if(navigator.wakeLock)navigator.wakeLock.request('screen').then(function(l){wake=l},function(){})}catch(e){}
}
function closeBook(){
  if(io){io.disconnect();io=null}
  Object.keys(urls).forEach(function(k){urls[k].then(function(u){if(u)URL.revokeObjectURL(u)})});
  urls={};var cb=cur,fin=!!(cb&&cb.n>1&&cb.page>=cb.n-1&&$('auto').checked);
  if(fin&&cb._col)fin=cb._col.subs.every(isDone);if(cb)metaPut(cb);cur=null;$('stage').innerHTML='';
  try{wake&&wake.release();wake=null}catch(e){}
  if(document.fullscreenElement)try{document.exitFullscreen()}catch(e){}
  $('rd').classList.add('hide');$('lib').classList.remove('hide');renderLib();
  if(fin&&!(cb._col||cb).linked)clearCache(cb._col||cb);
}
function syncCtl(){
  $('mode').value=mode;$('spl').textContent=cur&&cur.split?'拆分跨页:开':'拆分跨页:关';
  $('dir').textContent=rtl?'从右到左':'从左到右';
  $('fit').textContent=fitW?'适应宽度':'适应高度';
  var sc=effMode()==='scroll';$('fit').classList.toggle('hide',sc);$('dir').classList.toggle('hide',sc);
}
function buildSpreads(){
  var n=N();spreads=[];
  if(em==='double'){spreads.push([0]);for(var i=1;i<n;i+=2)spreads.push(i+1<n?[i,i+1]:[i])}
  else for(var j=0;j<n;j++)spreads.push([j]);
}
function spreadOf(p){return em==='double'?(p===0?0:Math.ceil(p/2)):p}
function layout(page){
  var s=$('stage');if(cur._u)page=unitOf(page);em=effMode();syncCtl();
  if(io){io.disconnect();io=null}
  s.innerHTML='';s.onscroll=null;
  s.className=em==='scroll'?'sc':(fitW?'fw':'fh')+(em==='double'?' dbl':'');
  if(em==='scroll')buildScroll(page);
  else{buildSpreads();sp=spreadOf(page);show()}
}
async function show(){
  var s=$('stage'),idxs=spreads[sp].slice();if(rtl)idxs.reverse();
  var my=sp,tm=setTimeout(function(){if(my===sp)$('pg').textContent=(spreads[sp][0]+1)+' / '+N()+'  · 读取中…'},600);
  var srcs=await Promise.all(idxs.map(getUrl));clearTimeout(tm);
  if(my!==sp)return;
  s.innerHTML='';
  srcs.forEach(function(u,k){var im=document.createElement('img');im.src=u||failImg(idxs[k]);im.alt='';s.appendChild(im)});
  s.scrollTop=0;setPage(spreads[sp][0]);
  if(srcs.indexOf('')>=0)$('pg').textContent+='  · 有页面读取失败';
  var nx=spreads[sp+1],pv=spreads[sp-1];if(nx)nx.forEach(getUrl);if(pv)pv.forEach(getUrl);
  var a=spreads[Math.max(0,sp-2)],b=spreads[Math.min(spreads.length-1,sp+3)];
  trimUrls(Math.min.apply(null,a),Math.max.apply(null,b));
}
function go(d){
  if(em==='scroll'){$('stage').scrollBy({top:d*$('stage').clientHeight*.9,behavior:'smooth'});return}
  var n=sp+d;if(d>0&&n>=spreads.length){nextVol();return}if(n<0||n>=spreads.length)return;sp=n;show();
}
function setPage(p){
  cur.last=Date.now();cur.page=cur._u?cur._u[p].p:p;$('rng').value=p+1;$('pg').textContent=(p+1)+' / '+N();
  clearTimeout(saveT);saveT=setTimeout(function(){if(cur)metaPut(cur)},500);
}
function buildScroll(page){
  var s=$('stage'),imgs=[];
  io=new IntersectionObserver(function(es){es.forEach(function(e){
    if(e.isIntersecting&&!e.target.src){getUrl(+e.target.dataset.i).then(function(u){e.target.src=u||failImg(+e.target.dataset.i);e.target.style.minHeight=''})}
  })},{root:s,rootMargin:'1500px 0px'});
  for(var i=0;i<N();i++){var im=document.createElement('img');im.dataset.i=i;im.alt='';im.style.minHeight='700px';s.appendChild(im);imgs.push(im);io.observe(im)}
  var tick=false;
  s.onscroll=function(){if(tick)return;tick=true;requestAnimationFrame(function(){
    tick=false;var mid=s.scrollTop+s.clientHeight/2,k=0;
    for(var i=0;i<imgs.length;i++){if(imgs[i].offsetTop<=mid)k=i;else break}
    setPage(k);trimUrls(k-12,k+12);
  })};
  imgs[page].scrollIntoView();setPage(page);
}
function jump(p){if(em==='scroll'){var im=$('stage').children[p];if(im)im.scrollIntoView()}else{sp=spreadOf(p);show()}}
function dirStep(){return rtl&&em!=='scroll'?-1:1}

/* ---------- 事件 ---------- */
var drop=$('drop');
drop.onclick=browseFolder;
drop.onkeydown=function(e){if(e.key==='Enter'||e.key===' '){e.preventDefault();browseFolder()}};
$('file').onchange=function(e){var fl=Array.prototype.slice.call(e.target.files);e.target.value='';if(fl.length)pkOpen(fl.map(function(f){return {f:f,dirs:[]}}))};
['dragover','dragenter'].forEach(function(t){document.addEventListener(t,function(e){e.preventDefault();drop.classList.add('over')})});
['dragleave','drop'].forEach(function(t){document.addEventListener(t,function(e){e.preventDefault();drop.classList.remove('over')})});
document.addEventListener('drop',function(e){if(e.dataTransfer&&e.dataTransfer.files.length)importAll(e.dataTransfer.files)});

$('back').onclick=closeBook;
$('mode').onchange=function(e){mode=e.target.value;savePrefs();cur.mode=mode;metaPut(cur);layout(cur.page)};
$('spl').onclick=async function(){
  if(!cur)return;
  cur.split=!cur.split;metaPut(cur);urls={};
  var img=cur.page;await prepSplit(cur);$('rng').max=N();layout(img);
};
$('dir').onclick=function(){rtl=!rtl;savePrefs();cur.rtl=rtl;metaPut(cur);if(cur._u)buildUnits(cur);urls={};layout(cur.page)};
$('fit').onclick=function(){fitW=!fitW;savePrefs();cur.fitW=fitW;metaPut(cur);layout(cur.page)};
$('thm').onclick=function(){var d=document.documentElement,now=d.dataset.theme||(matchMedia('(prefers-color-scheme:light)').matches?'light':'dark');d.dataset.theme=now==='dark'?'light':'dark';savePrefs()};
$('fs').onclick=function(){try{if(document.fullscreenElement)document.exitFullscreen();else document.documentElement.requestFullscreen()}catch(e){}};
$('prev').onclick=function(){go(-dirStep())};
$('next').onclick=function(){go(dirStep())};
$('rng').oninput=function(e){jump(+e.target.value-1)};
$('stage').onclick=function(e){
  var r=this.getBoundingClientRect(),x=(e.clientX-r.left)/r.width;
  if(x<.3&&em!=='scroll')tapGo(-dirStep());else if(x>.7&&em!=='scroll')tapGo(dirStep());
  else{$('rd').classList.toggle('off');if(!$('rd').classList.contains('off'))armHide()}
};
function tapGo(d){
  var s=$('stage');
  if($('tapsc').checked&&fitW){
    var room=s.scrollHeight-s.clientHeight;
    if(room>24){
      if(d>0&&s.scrollTop<room-24){s.scrollBy({top:s.clientHeight*.85,behavior:'smooth'});return}
      if(d<0&&s.scrollTop>24){s.scrollBy({top:-s.clientHeight*.85,behavior:'smooth'});return}
    }
  }
  go(d);
}
var tx=null,ty=0;
$('stage').addEventListener('touchstart',function(e){tx=e.touches.length===1?e.touches[0].clientX:null;ty=e.touches[0].clientY},{passive:true});
$('stage').addEventListener('touchend',function(e){
  if(tx===null||em==='scroll'||(window.visualViewport&&visualViewport.scale>1.05))return;
  var dx=e.changedTouches[0].clientX-tx,dy=e.changedTouches[0].clientY-ty;tx=null;
  if(Math.abs(dx)>60&&Math.abs(dx)>Math.abs(dy)*1.5)go(dx<0?dirStep():-dirStep());
},{passive:true});
var rz=0;addEventListener('resize',function(){clearTimeout(rz);rz=setTimeout(function(){if(cur&&mode==='auto'&&effMode()!==em)layout(cur.page)},250)});
document.addEventListener('keydown',function(e){
  if(!$('pk').classList.contains('hide')){if(e.key==='Escape')pkClose();return}
  if(!$('ed').classList.contains('hide')){if(e.key==='Escape')closeEd();return}
  if(!cur&&openCol&&e.key==='Escape'&&e.target.tagName!=='INPUT'){openCol=null;renderLib();return}
  if(!cur||e.target.tagName==='SELECT'||e.target.tagName==='INPUT')return;
  var k=e.key;
  if(k==='ArrowRight')go(dirStep());else if(k==='ArrowLeft')go(-dirStep());
  else if(k===' '||k==='PageDown'){e.preventDefault();go(1)}else if(k==='PageUp')go(-1);
  else if(k==='Escape')closeBook();
});

/* ---------- 选择前先看封面(类似 Kuro 安卓版的文件浏览) ---------- */
var EXT=/\.(cbz|cbr|cb7|cbt|zip|rar|7z|tar|pdf)$/i;
var nat=function(a,b){return a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'})};
var pk=null,pkGen=0,thumbCache={},pend={},pkQ={zip:[],arc:[],pdf:[]},pkRun={zip:0,arc:0,pdf:0},pkLim={zip:2,arc:1,pdf:1};
var FOLDER_SVG='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
function fkey(f){return f.name+':'+f.size+':'+f.lastModified}
/* 文件夹封面/数量的持久记录:重新打开后,没进去过的文件夹也能直接显示封面 */
var fcMap=null,tkOf={};
function fcLoad(){if(!fcMap){try{fcMap=JSON.parse(store('kr:fc')||'{}')||{}}catch(e){fcMap={}}}return fcMap}
function fcSet(p,v){var m=fcLoad(),o=m[p];if(o&&o.n===v.n&&o.t===v.t)return;
  delete m[p];m[p]=v;var ks=Object.keys(m);while(ks.length>1500)delete m[ks.shift()];
  store('kr:fc',JSON.stringify(m))}
function dpath(nd){var a=[];while(nd){a.unshift(nd.name);nd=nd.parent}return a.join('/')}
function pkKind(n){return /\.pdf$/i.test(n)?'pdf':/\.(cbr|rar|cb7|7z|cbt|tar)$/i.test(n)?'arc':'zip'}
function pkDup(f){var ex=books.filter(function(b){return b.id.indexOf(f.name+':'+f.size+':')===0})[0];return !!(ex&&!ex.cleared)}

/* ZIP:只读目录和第一张图,不用把整个文件读进内存 */
async function zipQuick(f){
  var n=f.size;if(n<22)throw new Error('zip');
  var base=Math.max(0,n-65558),tail=new DataView(await f.slice(base,n).arrayBuffer()),e=-1;
  for(var i=tail.byteLength-22;i>=0;i--){if(tail.getUint32(i,true)===0x06054b50){e=i;break}}
  if(e<0)throw new Error('zip');
  var cnt=tail.getUint16(e+10,true),cs=tail.getUint32(e+12,true),co=tail.getUint32(e+16,true);
  if(cnt===0xFFFF||co===0xFFFFFFFF||cs===0xFFFFFFFF)throw new Error('zip64');
  var cd=new DataView(await f.slice(co,co+cs).arrayBuffer()),td=new TextDecoder(),p=0,ent={},names=[];
  for(var k=0;k<cnt&&p+46<=cd.byteLength;k++){
    if(cd.getUint32(p,true)!==0x02014b50)break;
    var fl=cd.getUint16(p+8,true),m=cd.getUint16(p+10,true),c=cd.getUint32(p+20,true),nl=cd.getUint16(p+28,true),el=cd.getUint16(p+30,true),cl=cd.getUint16(p+32,true),off=cd.getUint32(p+42,true);
    var nb=new Uint8Array(cd.buffer,p+46,nl),nm=td.decode(nb);
    if(nm.indexOf('\ufffd')>=0){nm='';for(var q=0;q<nb.length;q++)nm+=String.fromCharCode(nb[q])}
    if(nm.charAt(nm.length-1)!=='/'){names.push(nm);ent[nm]={m:m,c:c,o:off,enc:fl&1}}
    p+=46+nl+el+cl;
  }
  return {names:names,ent:ent};
}
async function zipEntryBlob(f,t){
  var h=new DataView(await f.slice(t.o,t.o+30).arrayBuffer());
  if(h.getUint32(0,true)!==0x04034b50)throw new Error('zip');
  var s0=t.o+30+h.getUint16(26,true)+h.getUint16(28,true),raw=f.slice(s0,s0+t.c);
  if(t.m===0)return raw;
  if(t.m!==8||!window.DecompressionStream)throw new Error('zip');
  return new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
}
/* 慢路径:压缩包里装着多本书(内嵌压缩包/多个文件夹)、RAR/7z/TAR */
async function coverSlow(f,kind){
  if(kind==='arc'&&arcShim)throw new Error('shim');
  var A=await archOpen2(f,kind,kind==='arc');
  try{
    var plan=planUnits(A.list);
    for(var i=0;i<plan.length;i++){
      var u=plan[i];
      try{
        if(u.t==='dir')return await A.get(u.pages[0]);
        var N=await nestOpen(A,u.path);
        if(N.pdf)return await N.get(0);
        var pg=sortPages(imgOnly(N.list));
        if(pg.length)return await N.get(pg[0]);
      }catch(e){}
    }
  }finally{if(A.close)A.close()}
  throw new Error('没有找到图片');
}
async function coverZip(f){
  var q=null;try{q=await zipQuick(f)}catch(e){}
  if(q){
    var pg=sortPages(imgOnly(q.names));
    if(pg.length&&!q.ent[pg[0]].enc){try{return await zipEntryBlob(f,q.ent[pg[0]])}catch(e){}}
  }
  if(f.size>125829120)throw new Error('big');
  return coverSlow(f,'zip');
}
async function coverPdf(f){
  if(f.size>PDF_MAX)throw new Error('big');
  var d=await pdfOpen(f);
  try{
    var pg=await d.getPage(1),v0=pg.getViewport({scale:1}),vp=pg.getViewport({scale:Math.min(2,360/v0.width)}),c=document.createElement('canvas');
    c.width=vp.width;c.height=vp.height;
    await pg.render({canvasContext:c.getContext('2d'),viewport:vp}).promise;
    return await new Promise(function(r){c.toBlob(r,'image/jpeg',.85)});
  }finally{try{d.destroy()}catch(e){}}
}
async function ensureFile(e){if(!e.f){e.f=await e.h.getFile()}return e.f}
async function pkMake(e){
  var f=await ensureFile(e);pkInfo(e);
  var tk=e.k+'|'+f.size+'|'+f.lastModified;tkOf[e.k]=tk;var hit=await thumbGet(tk);
  if(hit)return hit;
  var kind=await kindOf(f),b;
  if(kind==='pdf')b=await coverPdf(f);
  else if(kind==='zip')b=await coverZip(f);
  else b=await coverSlow(f,'arc');
  var tb=await thumb(b);thumbPut(tk,tb);return tb;
}
/* 文件信息(大小、是否已在书架)——可见时才读取 */
function pkInfo(e){
  var el=e._el;if(!el||!el.isConnected||!e.f)return;
  el.querySelector('.sz').textContent=mb(e.f.size);
  if(tooBig(e.f)&&!el.classList.contains('dp')){
    el.classList.add('dp');el.classList.remove('on');delete pk.sel[e.p];
    var sb=el.querySelector('.st');sb.textContent='太大';sb.className='st';pkCount();return;
  }
  if(pkDup(e.f)&&!el.classList.contains('dp')){
    el.classList.add('dp');el.classList.remove('on');delete pk.sel[e.p];
    var st=el.querySelector('.st');st.textContent='已在书架';st.className='st';
    pkCount();
  }
}
/* 封面队列:只给屏幕附近的条目生成,按类型限制并发 */
function pkApply(t,u){t.done=1;
  if(t.dir&&t.e&&u!=='x'&&pk&&pk.root&&pk.root.h&&tkOf[t.e.k])fcSet(t.dir,{n:t.n,t:tkOf[t.e.k]});
  if(!t.el.isConnected)return;t.el.classList.remove('ldg');if(u==='x')t.el.classList.add('nt');else t.img.src=u}
function pkNeed(t){
  if(t.done)return;
  if(!t.e){
    if(!t.fi||t.fiTry)return;t.fiTry=1;
    var ck='fc:'+t.dir,c0=thumbCache[ck];
    if(c0){pkApply(t,c0);return}
    thumbGet(t.fi.t).then(function(b){if(b&&b.size){var u=URL.createObjectURL(b);thumbCache[ck]=u;pkApply(t,u)}},function(){});
    return;
  }
  var key=t.e.k,c=thumbCache[key];
  if(pkBad[key]){pkApply(t,'x');return}
  if(c){pkApply(t,c);if(!t.e.f&&t.e.h)ensureFile(t.e).then(function(){pkInfo(t.e)},function(){});else pkInfo(t.e);return}
  if(pend[key]){if(pend[key].indexOf(t)<0)pend[key].push(t);return}
  pend[key]=[t];t.el.classList.add('ldg');
  pkQ[pkKind(t.e.name)].push({e:t.e,key:key});pkPump();
}
function pkPump(){
  Object.keys(pkQ).forEach(function(k){
    while(pkRun.zip+pkRun.arc+pkRun.pdf<2&&pkRun[k]<pkLim[k]&&pkQ[k].length)pkStart(k,pkQ[k].shift());
  });
}
function pkStart(k,j){
  var ts=pend[j.key]||[];
  if(!ts.some(function(t){return t.el.isConnected&&t.vis})){ts.forEach(function(t){t.el.classList.remove('ldg')});delete pend[j.key];return}
  pkRun[k]++;pkJobs[j.key]=j.e.name;jobsSave();
  timeout(pkMake(j.e),45000).then(function(b){return URL.createObjectURL(b)},function(){return 'x'}).then(function(u){
    thumbCache[j.key]=u;delete pkJobs[j.key];jobsSave();
    var l=pend[j.key]||[];delete pend[j.key];
    l.forEach(function(t){pkApply(t,u)});
    pkRun[k]--;setTimeout(pkPump,40);
  });
}

/* 选择面板(文件夹按需读取,不再一次扫描整棵树) */
function pkAll(nd){var o=nd.files.slice();Object.keys(nd.dirs).sort(nat).forEach(function(k){o=o.concat(pkAll(nd.dirs[k]))});return o}
function pkTitle(){var p=[],nd=pk.cur;while(nd&&nd!==pk.root){p.unshift(nd.name);nd=nd.parent}p.unshift(pk.root.name||'已选文件');return p.join(' / ')}
function pkKnownDup(e){return !!(e.f&&pkDup(e.f))}
function pkCount(){
  var all=pkAll(pk.cur).filter(function(e){return !pkKnownDup(e)}),n=Object.keys(pk.sel).length;
  var every=all.length>0&&all.every(function(e){return pk.sel[e.p]});
  $('pka').textContent=every?'全不选':'全选';$('pka').disabled=!all.length;
  $('pko').textContent='导入('+n+')';$('pko').disabled=!n;
}
function pkFolder(nd,io){
  var b=document.createElement('button'),l=pkAll(nd),dp=dpath(nd),fi=pk.root.h?fcLoad()[dp]:null;
  b.className='k pkd';
  b.innerHTML='<span class="ph">'+FOLDER_SVG+'</span><img alt=""><span class="sh"></span><span class="st ld"></span><span class="ti"></span>';
  var st=b.querySelector('.st');
  if(nd.loaded||!nd.h)st.textContent=l.length+' 本';else if(fi)st.textContent=fi.n+' 本';else st.className='st ld hide';
  b.querySelector('.ti').textContent=nd.name;
  b.onclick=function(){pkGo(nd)};
  if(l[0]){b._t={el:b,img:b.querySelector('img'),e:l[0],dir:dp,n:l.length};io.observe(b);
    if(pk.root.h&&tkOf[l[0].k])fcSet(dp,{n:l.length,t:tkOf[l[0].k]})}
  else if(fi&&!nd.loaded){b._t={el:b,img:b.querySelector('img'),e:null,fi:fi,dir:dp};io.observe(b)}
  return b;
}
function pkTile(e,io){
  var ext=(e.name.split('.').pop()||'').toUpperCase().slice(0,5),b=document.createElement('button'),dup=pkKnownDup(e);
  b.className='k pkk'+(dup?' dp':'')+(pk.sel[e.p]?' on':'');
  b.innerHTML='<span class="ph"></span><img alt=""><span class="sh"></span><span class="st"></span><span class="ck"></span><span class="ti"></span><span class="sz"></span>';
  b.querySelector('.ph').textContent=ext;
  var st=b.querySelector('.st');st.textContent=dup?'已在书架':ext;if(!dup)st.className='st ld';
  b.querySelector('.ti').textContent=e.name.replace(/\.[^.]+$/,'');
  b.querySelector('.sz').textContent=e.f?mb(e.f.size):'';
  b.setAttribute('aria-pressed',pk.sel[e.p]?'true':'false');
  b.onclick=function(){
    if(b.classList.contains('dp'))return;
    if(pk.sel[e.p])delete pk.sel[e.p];else pk.sel[e.p]=e;
    b.classList.toggle('on',!!pk.sel[e.p]);b.setAttribute('aria-pressed',pk.sel[e.p]?'true':'false');pkCount();
  };
  e._el=b;b._t={el:b,img:b.querySelector('img'),e:e};io.observe(b);
  pk.tiles.push({key:e.p,el:b});
  return b;
}
function pkRender(){
  var nd=pk.cur,c=$('pkc'),g=document.createElement('div');
  pkGen++;if(pk.io)pk.io.disconnect();
  var io=pk.io=new IntersectionObserver(function(es){es.forEach(function(x){
    var t=x.target._t;if(!t)return;t.vis=x.isIntersecting;if(x.isIntersecting)pkNeed(t)})},{root:c,rootMargin:'200px'});
  g.className='grid';pk.tiles=[];
  Object.keys(nd.dirs).sort(nat).forEach(function(k){g.appendChild(pkFolder(nd.dirs[k],io))});
  nd.files.forEach(function(e){g.appendChild(pkTile(e,io))});
  c.innerHTML='';
  if(!g.children.length){var em=document.createElement('div');em.className='empty';em.textContent='这个文件夹里没有漫画。';c.appendChild(em)}
  else c.appendChild(g);
  c.scrollTop=nd._st||0;
  $('pkup').classList.toggle('hide',nd===pk.root);
  $('pkt').textContent=pkTitle();pkCount();pkPersist();
  $('pkretry').classList.toggle('hide',!Object.keys(pkBad).length);
}
async function listDir(nd){
  var base=[],x=nd;while(x){base.unshift(x.name);x=x.parent}
  var pre=base.join('/');
  for await(var h of nd.h.values()){
    if(h.name.charAt(0)==='.')continue;
    if(h.kind==='file'){if(EXT.test(h.name))nd.files.push({name:h.name,h:h,f:null,p:pre+'/'+h.name,k:pre+'/'+h.name})}
    else nd.dirs[h.name]={name:h.name,h:h,dirs:{},files:[],parent:nd,loaded:false};
  }
  nd.files.sort(function(a,b){return nat(a.name,b.name)});
  nd.loaded=true;
}
async function pkGo(nd){
  pk.cur._st=$('pkc').scrollTop;pk.cur=nd;
  if(nd.h&&!nd.loaded){
    $('pkc').innerHTML='<div class="empty">读取中…</div>';$('pkt').textContent=pkTitle();$('pkup').classList.remove('hide');
    try{await listDir(nd)}catch(x){nd.loaded=true}
    if(pk.cur!==nd)return;
  }
  pkRender();
}
/* 已有 File 对象(系统选择器 / 拖入)时,一次建好整棵树 */
function pkOpen(items){
  var root={name:'',dirs:{},files:[],parent:null,loaded:true};
  items.forEach(function(it){
    var nd=root;
    it.dirs.forEach(function(d){nd=nd.dirs[d]||(nd.dirs[d]={name:d,dirs:{},files:[],parent:nd,loaded:true})});
    var f=it.f,p=it.dirs.concat(f.name).join('/');
    nd.files.push({name:f.name,f:f,p:p,k:p+':'+f.size+':'+f.lastModified});
  });
  (function srt(nd){nd.files.sort(function(a,b){return nat(a.name,b.name)});Object.keys(nd.dirs).forEach(function(k){srt(nd.dirs[k])})})(root);
  var nd=root;
  while(!nd.files.length&&Object.keys(nd.dirs).length===1)nd=nd.dirs[Object.keys(nd.dirs)[0]];
  pk={root:nd,cur:nd,sel:{},tiles:[],io:null};
  pkAll(nd).forEach(function(e){if(!pkKnownDup(e))pk.sel[e.p]=e});
  $('pk').classList.remove('hide');hsync();
  pkRender();
}
/* 目录句柄:立刻打开面板,只读取当前这一层 */
async function scanOpen(d){
  msg('');
  var root={name:d.name,h:d,dirs:{},files:[],parent:null,loaded:false};
  pk={root:root,cur:root,sel:{},tiles:[],io:null};
  $('pk').classList.remove('hide');hsync();$('pkc').innerHTML='<div class="empty">读取中…</div>';
  $('pkt').textContent=d.name;$('pkup').classList.add('hide');$('pka').disabled=true;$('pko').disabled=true;$('pko').textContent='导入(0)';
  try{await listDir(root)}catch(x){pkClose();msg('无法读取这个文件夹。');return false}
  if($('pk').classList.contains('hide')||pk.root!==root)return;
  var pos=null;try{pos=JSON.parse(store('kr:pkpos')||'null')}catch(x){}
  if(pos&&pos.root===root.name&&pos.path&&pos.path.length){
    var nd=root;
    try{for(var i=0;i<pos.path.length;i++){var nx=nd.dirs[pos.path[i]];if(!nx)break;if(!nx.loaded)await listDir(nx);nd=nx}}catch(x){}
    if(nd!==root){pk.cur=nd;nd._st=pos.st||0}
    if($('pk').classList.contains('hide')||pk.root!==root)return;
  }
  pkRender();
}
function pkSave(){
  try{
    if(!pk||!pk.root||!pk.root.h||$('pk').classList.contains('hide'))return;
    pk.cur._st=$('pkc').scrollTop;pkPersist();
  }catch(e){}
}
function pkPersist(){
  try{
    if(!pk||!pk.root||!pk.root.h)return;
    var path=[],n=pk.cur;while(n&&n!==pk.root){path.unshift(n.name);n=n.parent}
    store('kr:pkpos',JSON.stringify({root:pk.root.name,path:path,st:pk.cur._st||0}));
  }catch(e){}
}
function pkClose(){
  pkSave();
  $('pk').classList.add('hide');pkGen++;
  if(pk&&pk.io)pk.io.disconnect();
  pkQ.zip.length=0;pkQ.arc.length=0;pkQ.pdf.length=0;pend={};
  hsync();
}
$('pkx').onclick=pkClose;
function thumbDelPrefix(p){if(!DB)return Promise.resolve();try{return rq(st('thumbs','readwrite').delete(IDBKeyRange.bound(p,p+'\uffff'))).catch(function(){})}catch(e){return Promise.resolve()}}
$('pkref').onclick=async function(){
  if(!pk||!pk.cur)return;
  var nd=pk.cur,dirs=[],ents=[];
  /* 只处理已经读取过的这一层及其子文件夹;没进去过的文件夹保持原样 */
  (function walk(n){dirs.push(n);ents=ents.concat(n.files);Object.keys(n.dirs).forEach(function(k){var c=n.dirs[k];if(c.loaded||!c.h)walk(c)})})(nd);
  pkBad={};badSave();$('pkretry').classList.add('hide');
  var m=fcLoad();
  dirs.forEach(function(n){var d=dpath(n);delete m[d];delete thumbCache['fc:'+d]});
  store('kr:fc',JSON.stringify(m));
  var jobs=[];
  ents.forEach(function(e){
    var u=thumbCache[e.k];if(typeof u==='string'&&u.indexOf('blob:')===0)try{URL.revokeObjectURL(u)}catch(x){}
    delete thumbCache[e.k];delete tkOf[e.k];delete pend[e.k];
    if(e.h)e.f=null;
    jobs.push(thumbDelPrefix(e.k+'|'));
  });
  pkQ.zip.length=0;pkQ.arc.length=0;pkQ.pdf.length=0;pend={};
  await Promise.all(jobs);
  if(!pk||pk.cur!==nd)return;
  nd._st=$('pkc').scrollTop;
  pkRender();
};
$('pkretry').onclick=function(){pkBad={};badSave();$('pkretry').classList.add('hide');if(pk&&pk.cur)pkRender()};
$('pkup').onclick=function(){if(pk.cur.parent&&pk.cur!==pk.root){pk.cur._st=$('pkc').scrollTop;pk.cur=pk.cur.parent;pkRender()}};
$('pka').onclick=function(){
  var all=pkAll(pk.cur).filter(function(e){return !pkKnownDup(e)}),every=all.every(function(e){return pk.sel[e.p]});
  all.forEach(function(e){if(every)delete pk.sel[e.p];else pk.sel[e.p]=e});
  pk.tiles.forEach(function(t){t.el.classList.toggle('on',!!pk.sel[t.key]);t.el.setAttribute('aria-pressed',pk.sel[t.key]?'true':'false')});
  pkCount();
};
$('pko').onclick=async function(){
  var es=pkAll(pk.root).filter(function(e){return pk.sel[e.p]});
  pkClose();if(!es.length)return;
  msg('正在读取所选文件…');var fl=[];
  for(var i=0;i<es.length;i++){try{var ff=await ensureFile(es[i]);if(es[i].h)ff.__h=es[i].h;fl.push(ff)}catch(x){}}
  msg('');if(fl.length)importAll(fl);
};

var CAN_DIR=!!window.showDirectoryPicker;
function thumbGet(k){return DB?rq(st('thumbs').get(k)).catch(function(){return null}):Promise.resolve(null)}
function thumbPut(k,b){if(DB)try{rq(st('thumbs','readwrite').put(b,k)).catch(function(){})}catch(e){}}
function dirPut(h){if(DB)try{rq(st('dirs','readwrite').put(h,'last')).catch(function(){})}catch(e){}}
function dirGet(){return DB?rq(st('dirs').get('last')).catch(function(){return null}):Promise.resolve(null)}
/* 选新文件夹 */
async function pickFolder(){
  if(CAN_DIR){
    try{var d=await showDirectoryPicker();dirPut(d);await scanOpen(d);return}
    catch(e){
      msg('');
      if(e&&e.name==='AbortError')return;
      if(e&&e.name==='SecurityError'){msg('系统不允许直接打开这个文件夹(例如 Download 根目录)。请选它里面的子文件夹。');return}
    }
  }
  $('dirin').click();
}
/* 打开上次的文件夹;没有就让用户选一次 */
async function browseFolder(){
  if(!CAN_DIR){$('file').click();return}
  var h=await dirGet();
  if(h&&h.queryPermission){
    try{
      var pm=await h.queryPermission({mode:'read'});
      if(pm!=='granted')pm=await h.requestPermission({mode:'read'});
      if(pm==='granted'){
        if(await scanOpen(h)===false)await lostFolder(h.name);
        return;
      }
    }catch(e){msg('上次的文件夹打不开了,请重新选择。')}
  }
  return pickFolder();
}
/* 记住的文件夹被删除/改名/移动,或 U 盘没插:让用户重新选。
   旧记录不删,U 盘插回来后还能直接打开;选了新文件夹才会覆盖。 */
async function lostFolder(name){
  var t='找不到上次的文件夹「'+name+'」(可能已删除、移动,或 U 盘没插上)。请再点一次,选择新的文件夹。';
  msg(t);
  if(navigator.userActivation&&!navigator.userActivation.isActive)return;
  await pickFolder();
  if($('pk').classList.contains('hide')&&!$('msg').textContent)msg(t);
}
$('pickf').onclick=pickFolder;
$('resume').onclick=function(){var b=this._b;if(!b)return;if((b._col||b).cleared)relink(b._col||b);else openBook(b)};
$('pickfile').onclick=function(){$('file').click()};
if(CAN_DIR){$('pickf').classList.add('hide');$('dropT').textContent='点击浏览文件夹(显示封面)';$('dropS').textContent='首次选一个存放漫画的文件夹,之后会自动记住;也可以直接拖入文件';$('pickfile').classList.remove('hide')}
$('pkchg').onclick=function(){pkClose();pickFolder()};
if(CAN_DIR)$('pkchg').classList.remove('hide');
$('dirin').onchange=function(e){
  var fs=Array.prototype.filter.call(e.target.files,function(f){return EXT.test(f.name)});e.target.value='';
  if(!fs.length){msg('文件夹里没有找到漫画文件。');return}
  pkOpen(fs.map(function(f){var p=(f.webkitRelativePath||'').split('/');p.pop();return {f:f,dirs:p}}));
};
$('auto').checked=!!prefs.auto;$('auto').onchange=savePrefs;
$('tapsc').checked=prefs.tapsc!==false;$('tapsc').onchange=savePrefs;
$('link').checked=!!prefs.link;$('link').onchange=savePrefs;
if(CAN_DIR)$('linkL').classList.remove('hide');

/* ---------- 存储用量与清理 ---------- */
function gb(n){return n>=1073741824?(n/1073741824).toFixed(1)+' GB':(n/1048576).toFixed(0)+' MB'}
var stT=0;
function storSoon(){clearTimeout(stT);stT=setTimeout(storUpdate,400)}
async function storUpdate(){
  var t=$('stt');if(!t)return;
  var kept=0,keptN=0,lk=0;
  books.forEach(function(b){if(b.cleared)return;if(b.linked)lk++;else{kept+=fsize(b);keptN++}});
  var txt='书架 '+books.length+' 本;浏览器里存着 '+keptN+' 本原文件(约 '+gb(kept)+')'+(lk?',另有 '+lk+' 本直接读原文件,不占空间':'');
  try{var e=await navigator.storage.estimate();if(e&&e.quota)txt+='。本站已用 '+gb(e.usage||0)+',可用上限约 '+gb(e.quota)}catch(x){}
  t.textContent=txt;
}
function clearQuiet(b){
  b.cleared=true;metaPut(b);
  return DB?rq(st('files','readwrite').delete(b.id)):(delete memF[b.id],Promise.resolve());
}
$('stthumb').onclick=function(){
  var p=DB?rq(st('thumbs','readwrite').clear()):Promise.resolve();
  p.then(function(){fcMap={};store('kr:fc','{}');tkOf={};thumbCache={};msg('已清理文件夹浏览用的封面缓存。书架上已导入的书封面不受影响,再打开文件夹浏览时会重新生成。');storSoon()});
};
$('stdone').onclick=async function(){
  var l=books.filter(function(b){return !b.cleared&&!b.linked&&(b.subs?b.subs.length&&b.subs.every(isDone):isDone(b))});
  if(!l.length){msg('没有已经读完、又还占着空间的书。');return}
  var sz=l.reduce(function(a,b){return a+fsize(b)},0);
  if(!confirm('清理 '+l.length+' 本已读完的书的缓存,释放约 '+gb(sz)+'?封面、进度和标签保留,再读需要重新选原文件。'))return;
  for(var i=0;i<l.length;i++)await clearQuiet(l[i]);
  msg('已清理 '+l.length+' 本,释放约 '+gb(sz)+'。');renderLib();
};

/* ---------- 有新版本提示 ---------- */
window.__kuroUpdate=function(){
  if($('upd'))return;
  var b=document.createElement('button');b.id='upd';b.textContent='有新版本,点击刷新';
  b.onclick=function(){location.reload()};document.body.appendChild(b);
};

/* ---------- 全屏自动隐藏 ---------- */
var hideT=0;
function armHide(){clearTimeout(hideT);if(document.fullscreenElement&&cur)hideT=setTimeout(function(){$('rd').classList.add('off')},4000)}
document.addEventListener('fullscreenchange',function(){
  var r=$('rd');
  if(document.fullscreenElement){r.classList.add('off')}else{clearTimeout(hideT);r.classList.remove('off')}
});
$('top').addEventListener('click',armHide);$('bot').addEventListener('click',armHide);$('bot').addEventListener('input',armHide);

/* ---------- 返回键:逐层返回,不直接退出应用 ---------- */
var hdepth=0,hskip=0,hwant=false;
function pkOn(){return !$('pk').classList.contains('hide')}
function hsync(){
  if(hskip>0){hwant=true;return}
  var d=(pkOn()?1:0)+(cur?1:0)+(openCol?1:0);
  while(hdepth<d){try{history.pushState({kr:++hdepth},'')}catch(e){hdepth=d}}
  if(hdepth>d){var n=hdepth-d;hdepth=d;hskip=1;try{history.go(-n)}catch(e){hskip=0}}
}
addEventListener('popstate',function(){
  if(hskip>0){hskip=0;if(hwant){hwant=false;hsync()}return}
  hdepth=Math.max(0,hdepth-1);
  if(!$('ed').classList.contains('hide'))closeEd();
  else if(pkOn()){
    if(pk&&pk.cur!==pk.root&&pk.cur.parent){pk.cur._st=$('pkc').scrollTop;pk.cur=pk.cur.parent;pkRender()}
    else pkClose();
  }else if(cur)closeBook();
  else if(openCol){openCol=null;$('q').value='';renderLib()}
  hsync();
});
var _rl=renderLib;renderLib=function(){_rl.apply(this,arguments);hsync()};
var _ob=openBook;openBook=async function(b){await _ob(b);hsync()};

/* ---------- 启动 ---------- */
var APP_VER='v18';   /* 与 sw.js 里的 V = 'kuro-v18' 保持一致(tests 会检查) */
$('ver').textContent=APP_VER;
dbOpen().then(metaAll).then(function(all){
  books=all;books.forEach(linkCol);renderLib();
  if(!DB)msg('这个浏览器不允许保存书架,本次添加的漫画关闭页面后会消失。');
  try{navigator.storage&&navigator.storage.persist&&navigator.storage.persist()}catch(e){}
});
})();
