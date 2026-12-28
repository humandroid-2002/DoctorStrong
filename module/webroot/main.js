(function(){
  "use strict";
  // reveal + play the entrance animation after the first paint, so the content
  // is shown immediately rather than waiting behind an animation that the KSU
  // webview may never run while it is still rendering hidden.
  try{ var _app=document.querySelector(".app"); if(_app) requestAnimationFrame(function(){ _app.classList.add("ready"); }); }catch(e){}
  // ============================================================
  //  DoctorStrong WebUI engine, wired under the new design.
  //  Element selection is by the mock's own data-k / id / class, so
  //  the markup stays pixel-identical; only behaviour is added.
  // ============================================================
  var MOD="/data/adb/modules/tricky_store";
  var CFG="/data/adb/tricky_store";
  var KEYBOX=CFG+"/keybox.xml";
  var AS=CFG+"/alwaysstrong";
  var AS_CONF=AS+"/config";
  var STORE=MOD+"/as_store.sh";
  var SPOOF_CONF=AS+"/spoof.conf";
  function shq(s){ return "'"+String(s).replace(/'/g,"'\\''")+"'"; }
  // Base64-encode UTF-8 text for passing file bodies to the root shell without
  // ever splicing them into the command source (no heredoc terminator can
  // inject shell code, whatever the file contains).
  function b64utf8(s){
    s=String(s);
    try{
      if(typeof TextEncoder!=="undefined"){
        var u=new TextEncoder().encode(s), b="";
        for(var i=0;i<u.length;i++) b+=String.fromCharCode(u[i]);
        return btoa(b);
      }
    }catch(e){}
    try{ return btoa(unescape(encodeURIComponent(s))); }catch(e){ return ""; }
  }
  function q(sel,root){ return (root||document).querySelector(sel); }
  function qa(sel,root){ return Array.prototype.slice.call((root||document).querySelectorAll(sel)); }
  // input inside the row carrying this data-k
  function dkInput(dk){ var r=q('[data-k="'+dk+'"]'); return r?r.querySelector('input[type=checkbox]'):null; }
  function dkRow(dk){ return q('[data-k="'+dk+'"]'); }

  // ---- KSU/APatch/Magisk root bridge ----
  function ksuExec(cmd){
    return new Promise(function(resolve){
      if(typeof ksu==="undefined"||!ksu.exec){ resolve({errno:-1,stdout:"",stderr:"no bridge"}); return; }
      var cb="__cb"+Date.now()+Math.floor(Math.random()*1e6);
      window[cb]=function(errno,stdout,stderr){ delete window[cb]; resolve({errno:errno,stdout:stdout||"",stderr:stderr||""}); };
      try{ ksu.exec(cmd,"{}",cb); }catch(e){ delete window[cb]; resolve({errno:-1,stdout:"",stderr:String(e)}); }
    });
  }
  function ksuBg(cmd){ return ksuExec("({ "+cmd+" ; } >/dev/null 2>&1 &) ; echo ok"); }
  function deferBg(cmd){ setTimeout(function(){ ksuBg(cmd); },0); }
  // Run root jobs detached from the JS thread: ksu.exec() blocks for the whole
  // shell command, so jobs write their result to files and a shared, infrequent
  // poll collects them in batches with short bridge calls.
  function bgBatchLaunch(prefix,specs){
    var uniq=Date.now()+"_"+Math.floor(Math.random()*1e6), dir=AS+"/tmp", jobs={};
    var parts=["mkdir -p "+shq(dir)+"; rm -f "+shq(dir+"/"+prefix)+"*;"];
    specs.forEach(function(sp){
      var f=dir+"/"+prefix+uniq+"_"+sp.id, tok="__ASDONE_"+sp.id+"_"+uniq+"_";
      parts.push("( { "+sp.cmd+" ; } </dev/null >"+shq(f)+" 2>&1; printf '\\n"+tok+"%s__\\n' $? >>"+shq(f)+") >/dev/null 2>&1 &");
      jobs[sp.id]={id:sp.id,file:f,tok:tok,result:null,done:false,waitP:null,resolve:null,due:0,step:600,maxTries:20,tries:0};
    });
    parts.push("echo __bg_ok__");
    var b={uniq:uniq,ready:false,launched:false,polling:false,timer:null,jobs:jobs};
    ksuExec(parts.join(" ")).then(function(r){
      b.ready=true; b.launched=(r.errno===0&&(r.stdout||"").indexOf("__bg_ok__")>=0);
      if(!b.launched){
        Object.keys(jobs).forEach(function(id){ var j=jobs[id]; j.done=true; j.result={errno:-1,stdout:"",stderr:r.stderr||"launch failed"}; if(j.resolve) j.resolve(j.result); });
        return;
      }
      bgSchedule(b);
    },function(e){
      b.ready=true; b.launched=false;
      Object.keys(jobs).forEach(function(id){ var j=jobs[id]; j.done=true; j.result={errno:-1,stdout:"",stderr:String(e)}; if(j.resolve) j.resolve(j.result); });
    });
    b.wait=function(id,firstMs,stepMs,maxTries){
      var j=jobs[id];
      if(!j) return Promise.resolve({errno:-1,stdout:"",stderr:"no job"});
      if(j.done) return Promise.resolve(j.result);
      if(!j.waitP){
        j.waitP=new Promise(function(resolve){ j.resolve=resolve; });
        j.due=Date.now()+(firstMs||0); j.step=stepMs||600; j.maxTries=maxTries||20;
      }
      bgSchedule(b);
      return j.waitP;
    };
    return b;
  }
  function bgSchedule(b){
    if(!b.ready||b.polling) return;
    if(b.timer){ clearTimeout(b.timer); b.timer=null; }
    var now=Date.now(), next=Infinity;
    Object.keys(b.jobs).forEach(function(id){ var j=b.jobs[id]; if(!j.done&&j.waitP&&j.due<next) next=j.due; });
    if(!isFinite(next)) return;
    b.timer=setTimeout(function(){ b.timer=null; bgPollBatch(b); },Math.max(0,next-now));
  }
  function bgPollBatch(b){
    if(b.polling||!b.ready||!b.launched) return;
    var now=Date.now(), ids=[], parts=[];
    Object.keys(b.jobs).forEach(function(id){ var j=b.jobs[id];
      if(!j.done&&j.waitP&&j.due<=now+5){
        ids.push(j);
        parts.push("printf '@@JB_"+j.id+"_"+b.uniq+"@@\\n'; cat "+shq(j.file)+" 2>/dev/null");
      }
    });
    if(!ids.length){ bgSchedule(b); return; }
    b.polling=true;
    ksuExec(parts.join("; ")).then(function(r){
      b.polling=false;
      var o=r.stdout||"", secs={}, marks=[];
      ids.forEach(function(j){ var mk="@@JB_"+j.id+"_"+b.uniq+"@@", idx=o.indexOf(mk); if(idx>=0) marks.push({j:j,start:idx+mk.length}); });
      marks.sort(function(a,c){ return a.start-c.start; });
      marks.forEach(function(m,i){ var st=m.start; if(o.charAt(st)==="\r") st++; if(o.charAt(st)==="\n") st++;
        secs[m.j.id]=o.slice(st,(i+1<marks.length)?marks[i+1].start:o.length); });
      var now2=Date.now();
      ids.forEach(function(j){
        var sec=secs[j.id];
        if(sec!==undefined){
          var ti=sec.lastIndexOf(j.tok);
          if(ti>=0){
            var mm=sec.slice(ti+j.tok.length).match(/^(\d+)__\r?\n?$/);
            if(mm){
              var out=sec.slice(0,ti); if(out.slice(-1)==="\n") out=out.slice(0,-1);
              j.done=true; j.result={errno:parseInt(mm[1],10),stdout:out,stderr:""};
              if(j.resolve) j.resolve(j.result);
              return;
            }
          }
        }
        j.tries++;
        if(j.tries>=j.maxTries){ j.done=true; j.result={errno:-1,stdout:"",stderr:"timeout"}; if(j.resolve) j.resolve(j.result); }
        else j.due=now2+j.step;
      });
      bgSchedule(b);
    },function(){ b.polling=false; bgSchedule(b); });
  }
  function bgRun(cmd,tag,firstMs,stepMs,maxTries){
    var tg=String(tag||"job").replace(/[^A-Za-z0-9_]/g,"_");
    return bgBatchLaunch("ui_run_"+tg+"_",[{id:"job",cmd:cmd}]).wait("job",firstMs,stepMs,maxTries);
  }

  // ---- readAll shell runs detached so the WebUI paints from cache first ----
  var __earlyReadCmd=[
    'echo "ver=$(grep -m1 \'^version=\' "'+MOD+'/module.prop" 2>/dev/null | cut -d= -f2-)"',
    'echo "eng=$(grep -m1 \'^ENGINE=\' "'+MOD+'/engine.sh" 2>/dev/null | cut -d= -f2-)"',
    'echo "att=$(grep -m1 \'^ATTEST=\' "'+MOD+'/attest.sh" 2>/dev/null | cut -d= -f2-)"',
    'echo "desc=$(grep -m1 \'^description=\' "'+MOD+'/module.prop" 2>/dev/null | sed -e \'s/^description=//\' | awk \'{print $1}\')"',
    'cat "'+AS_CONF+'" 2>/dev/null',
    '[ -s "'+KEYBOX+'" ] && echo "kb=$(wc -c < "'+KEYBOX+'")|$(stat -c %Y "'+KEYBOX+'" 2>/dev/null)" || echo "kb=0|"',
    'echo "keybox_name=$(sed -n \'s/^keybox_name=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "kb_match_result=$(sed -n \'s/^kb_match_result=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "kb_match_manufacturer=$(sed -n \'s/^kb_match_manufacturer=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "pif_name=$(sed -n \'s/^pif_name=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "pif_model=$(sed -n \'s/^pif_model=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "fm_path=$(sed -n \'s/^fm_path=//p\' "'+AS+'/state" 2>/dev/null | head -1)"',
    'echo "model=$(for f in "'+MOD+'/custom.pif.prop" "'+MOD+'/pif.prop" "'+CFG+'/custom.pif.prop" "'+CFG+'/pif.prop"; do [ -s "$f" ] && { v=$(grep -m1 \'^MODEL=\' "$f" | cut -d= -f2- | tr -d \'"\r\'); [ -n "$v" ] && { echo "$v"; break; }; }; done)"',
    'echo "pif_patch=$(for f in "'+MOD+'/custom.pif.prop" "'+MOD+'/pif.prop" "'+CFG+'/custom.pif.prop" "'+CFG+'/pif.prop"; do [ -s "$f" ] && { v=$(grep -m1 \'^SECURITY_PATCH=\' "$f" | cut -d= -f2- | tr -d \'"\r\'); case "$v" in 19[0-9][0-9]-*|20[0-1][0-9]-*) ;; [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) echo "$v"; break;; esac; }; done)"',
    'echo "--spoof--"',
    'for f in "'+MOD+'/custom.pif.prop" "'+CFG+'/custom.pif.prop" "'+MOD+'/pif.prop" "'+CFG+'/pif.prop"; do [ -s "$f" ] && grep -qiE \'^(spoof|DEBUG)\' "$f" && { grep -iE \'^(spoof|DEBUG)\' "$f"; break; }; done'
  ].join("; ");
  var __readP=null;

  // ---- debounced config writes (one shell for a burst of toggles) ----
  var _pend={}, _timer=null;
  function flush(){ _timer=null; var parts=[],k; for(k in _pend) parts.push("sh "+shq(STORE)+" set "+shq(k)+" "+shq(_pend[k])); for(k in _pend) delete _pend[k]; if(parts.length) ksuBg(parts.join("; ")); }
  function setting(k,v){ _pend[k]=String(v); if(!_timer) _timer=setTimeout(flush,180); }
  function settingOn(k,on){ setting(k,on?1:0); }
  function flushNow(){ if(_timer){ clearTimeout(_timer); flush(); } }
  document.addEventListener("visibilitychange",function(){ if(document.hidden) flushNow(); });
  window.addEventListener("pagehide",flushNow);

  var DEFAULTS={auto_fp:"1",auto_keybox:"1",status_indicator:"1",status_notify:"0",rom_spoof_block:"1",
    spoof_system_properties:"1",spoof_os_security_patch_level_property:"1",
    spoof_vendor_security_patch_level_property:"1",spoof_boot_security_patch_level_property:"1",
    system_patch_mode:"auto",system_patch_date:"",vendor_patch_mode:"auto",vendor_patch_date:"",
    boot_patch_mode:"auto",boot_patch_date:"",custom_keybox:"0",mfr_auto_match:"0",mfr_sources:"evoker,keybox_hub,repo",custom_pif:"0",interval_sec:"3600",
    check_mode:"both",kb_source:"repo",hide_rom_markers:"0",auto_target:"1"};
  function conf(S,k){ return (S[k]!==undefined&&S[k]!=="")?S[k]:DEFAULTS[k]; }
  function mfrState(S,D){
    var o=(D&&typeof D==="object")?D:{}, has=Object.prototype.hasOwnProperty;
    var v=has.call(o,"mfr_auto_match")?(o.mfr_auto_match||""):"";
    if(v!=="0"&&v!=="1") v=conf(S||{},"mfr_auto_match");
    function pick(dk,sk){ if(has.call(o,dk)) return String(o[dk]||""); return (S&&S[sk]!==undefined)?String(S[sk]):""; }
    return {on:v==="1",result:pick("kb_match_result","kb_match_result"),manufacturer:pick("kb_match_manufacturer","kb_match_manufacturer"),
      name:pick("kb_match_name","kb_match_name"),source:pick("kb_match_source","kb_match_source"),reason:pick("kb_match_reason","kb_match_reason")};
  }
  var MFR_SRC_KEYS=["evoker","keybox_hub","repo"];
  function mfrSourcesOf(S){
    var raw=conf(S||{},"mfr_sources"), out=[];
    String(raw||"").toLowerCase().split(/[,\s]+/).forEach(function(t){
      if(MFR_SRC_KEYS.indexOf(t)>=0 && out.indexOf(t)<0) out.push(t);
    });
    if(!out.length) out=MFR_SRC_KEYS.slice();
    return out;
  }
  function mfrSourcesCsv(list){
    var out=[]; MFR_SRC_KEYS.forEach(function(k){ if(list&&list.indexOf(k)>=0) out.push(k); });
    return out.join(",");
  }
  function mfrSourceLabel(k){
    return k==="evoker"?tr("mfr_src_ev","Evoker RKP"):(k==="keybox_hub"?tr("mfr_src_hub","Keybox Hub"):tr("mfr_src_repo","Keybox Repo"));
  }
  function mfrSourceSummary(list){
    if(list.length===MFR_SRC_KEYS.length) return tr("mfr_src_all","All sources");
    return list.map(mfrSourceLabel).join(" · ");
  }
  function paintMfrSourcesRow(S,show){
    var row=document.getElementById("mfrSrcRow"); if(!row) return;
    row.hidden=!show;
    var list=mfrSourcesOf(S);
    var sub=document.getElementById("mfrSrcSub"); if(sub) sub.textContent=mfrSourceSummary(list);
    var val=document.getElementById("mfrSrcVal"); if(val) val.textContent=list.length+"/"+MFR_SRC_KEYS.length;
  }
  function kbMiniLabel(S){
    S=S||{};
    if(conf(S,"custom_keybox")==="1") return tr("kb_lbl_custom","Custom");
    var v=mfrState(S,null);
    if(v.on){
      if(v.result==="found") return v.manufacturer||tr("kb_lbl_mfr","Match");
      if(v.result==="not_found") return tr("kb_lbl_nomatch","No match");
      if(v.result==="error") return tr("kb_lbl_mfrerr","Match error");
      return tr("kb_lbl_mfr","Match");
    }
    return conf(S,"kb_source")==="evoker"?tr("kb_lbl_evoker","Evoker"):tr("kb_lbl_repo","Repo");
  }
  function paintKbMini(S){ var el=q(".statusbar .lab small"); if(el&&S) el.textContent=kbMiniLabel(S); }

  // ---- toast (mock element) ----
  var toastEl=document.getElementById("toast"),tt;
  function toast(m,ms){ if(!toastEl) return; toastEl.textContent=m; toastEl.classList.add("show"); clearTimeout(tt); tt=setTimeout(function(){ toastEl.classList.remove("show"); }, ms||1900); }

  // ---- one shell for the whole first paint (batched, see bootBatch) ----
  function parseReadAll(r){
    var o={spoof:[]}, inSpoof=false;
    (r.stdout||"").split("\n").forEach(function(l){
      if(l.trim()==="--spoof--"){ inSpoof=true; return; }
      if(inSpoof){ if(l.trim()) o.spoof.push(l); return; }
      var i=l.indexOf("="); if(i>0) o[l.slice(0,i).trim()]=l.slice(i+1).trim();
    });
    return o;
  }
  function readAll(fresh){
    if(fresh) __readP=null;
    if(__readP) return __readP;
    var b=bootBatch();
    var pr=(fresh||!b.jobs.read)?bgRun(__earlyReadCmd,"read",420,300,25):b.wait("read",500,250,25);
    var p=pr.then(parseReadAll);
    __readP=p;
    p.then(function(){ if(__readP===p) __readP=null; },function(){ if(__readP===p) __readP=null; });
    return p;
  }

  // ---- boot batch: read + doctor + optional meta in one detached shell ----
  var __bootBatch=null;
  function bootBatch(){
    if(__bootBatch) return __bootBatch;
    var specs=[{id:"read",cmd:__earlyReadCmd},{id:"doctor",cmd:"sh "+shq(MOD+"/doctor.sh")+" status"}];
    if(metaStale()) specs.push({id:"meta",cmd:metaCmd()});
    __bootBatch=bgBatchLaunch("ui_boot_",specs);
    return __bootBatch;
  }

  // ---- auto keybox name from the server mirror (/meta.json), like v1.0.4 ----
  // The status card shows WHICH keybox the server currently serves, independent
  // of any custom keybox the user picked (the custom name shows in its own row).
  // Cached with a 24h TTL so a normal launch does not hit the network at all.
  var META_KEY="as_meta_key_name", META_TS_KEY="as_meta_key_ts", META_TTL=24*60*60*1000;
  var metaKeyName="";
  try{ metaKeyName=localStorage.getItem(META_KEY)||""; }catch(e){}
  var metaBusy=false;
  function metaStale(){
    if(!metaKeyName) return true;
    try{ var ts=parseInt(localStorage.getItem(META_TS_KEY)||"0",10)||0; return !(ts>0&&Date.now()-ts<META_TTL); }catch(e){ return true; }
  }
  function metaCmd(){
    var U="https://evoker.qzz.io/meta.json";
    return 'A=$(ls '+shq(MOD)+'/bin/*/asfetch 2>/dev/null | head -1); '
      +'B=""; for b in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do [ -x "$b" ] && { B="$b"; break; }; done; '
      +'O=""; [ -n "$A" ] && O=$("$A" -T 8 '+shq(U)+' 2>/dev/null); '
      +'[ -z "$O" ] && [ -n "$B" ] && O=$("$B" wget -q -T 10 -O - '+shq(U)+' 2>/dev/null); '
      +'[ -z "$O" ] && command -v curl >/dev/null 2>&1 && O=$(curl -fsSL --max-time 12 '+shq(U)+' 2>/dev/null); '
      +'echo "$O" | grep -o \'"filename"[^,]*\' | head -1';
  }
  function metaApply(r){
    var m=(r&&r.stdout||"").match(/"([^"]+)\.xml"/);
    if(m&&m[1]){ metaKeyName=m[1]; try{ localStorage.setItem(META_KEY,metaKeyName); localStorage.setItem(META_TS_KEY,String(Date.now())); }catch(e){} }
    return metaKeyName;
  }
  function fetchMetaName(){
    if(metaBusy) return Promise.resolve(metaKeyName);
    if(!metaStale()) return Promise.resolve(metaKeyName);
    metaBusy=true;
    var b=bootBatch();
    var req=b.jobs.meta?b.wait("meta",3100,1500,1):bgRun(metaCmd(),"meta",2000,2000,20);
    return req.then(function(r){ metaBusy=false; return metaApply(r); },function(){ metaBusy=false; return metaKeyName; });
  }
  function applyMetaName(){
    if(!metaKeyName) return;
    var kbRowS=q('[data-k="keybox auto check"] .s'); if(kbRowS) kbRowS.textContent=tr("kb_auto","Auto check")+" · "+metaKeyName;
  }

  // ---- status card: Bloom verdict, pass/fail check pills + keybox name ----
  var PILL_OK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4.5 4.5L19 7"/></svg>';
  var PILL_NO='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  var CHK_LABELS=["Basic","Device","Strong"];
  var CHK_FLAGS=[[0,0,0],[1,0,0],[1,1,0],[1,1,1]];
  var doctorLevel=-1;
  function setCheckPills(flags){
    var checks=q(".statusbar .checks"); if(!checks) return;
    flags=flags||[-1,-1,-1];
    checks.innerHTML=CHK_LABELS.map(function(lb,i){
      var f=(flags[i]===undefined)?-1:flags[i];
      if(f<0) return '<span class="chk wait"><i></i>'+lb+'</span>';
      return '<span class="chk'+(f?"":" bad")+'"><i>'+(f?PILL_OK:PILL_NO)+'</i>'+lb+'</span>';
    }).join("");
    checks.title=CHK_LABELS.map(function(lb,i){ var f=(flags[i]===undefined)?-1:flags[i]; return lb+": "+(f<0?"pending":(f?"pass":"fail")); }).join(" · ");
  }
  function setVerdict(lvl){
    var n=parseInt(lvl,10); if(!isFinite(n)) n=-1;
    if(n>3) n=3; if(n<0) n=-1;
    var card=document.getElementById("statusCard")||q(".statusbar");
    if(card) card.setAttribute("data-level",String(n));
    var info=(n===3)?"STRONG":(n===2)?"DEVICE":(n===1)?"BASIC":(n===0)?"FAILED":"WAIT";
    var v=document.getElementById("verdict"); if(v) v.textContent=info;
  }
  function renderChecks(s){
    var checks=q(".statusbar .checks"); if(!checks) return;
    var VERD=["🟢","🔴","🟡","⚫","⚪"];
    // Array.from iterates by code point, so multi-unit emoji match.
    var emos=Array.from(String(s||"")).filter(function(ch){ return VERD.indexOf(ch)>=0; });
    if(doctorLevel>=0){ setCheckPills(CHK_FLAGS[doctorLevel]); setVerdict(doctorLevel); return; }
    if(!emos.length){ setCheckPills([-1,-1,-1]); setVerdict(-1); return; }
    var flags=emos.slice(0,3).map(function(ch){ return ch==="🟢"?1:0; });
    while(flags.length<3) flags.push(-1);
    setCheckPills(flags);
    if(emos.length>=3) setVerdict(flags[0]+flags[1]+flags[2]);
  }

  // ---- paint everything from one state object ----
  var curModel="";
  // Set the spoofed model everywhere it shows. The Configuration tab's data-sub
  // is what the tab-switch handler writes back into the hero, so keep it in sync
  // or switching tabs reverts the hero to the mock's static "Spoofing Pixel 6a".
  function setHeroModel(m){ m=(m||"").trim(); if(!m) return; curModel=m;
    var mainTab=q('.tab[data-pg="pgMain"]'); if(mainTab) mainTab.dataset.sub=tr("spoofing","Spoofing")+" "+m;
    var hs=document.getElementById("heroState");
    if(hs && mainTab && mainTab.classList.contains("on")) hs.textContent=tr("spoofing","Spoofing")+" "+m;
    var fp=document.getElementById("heroFp"); if(fp) fp.textContent=m; }
  function setToggle(dk,on){ var i=dkInput(dk); if(i) i.checked=!!on; }
  function paint(S){
    // hero: spoofed device
    setHeroModel((S.pif_model||S.model||"").trim());
    // top bar version pill
    var verEl=document.getElementById("verPill"); if(verEl){ var _v=(S.ver||"").trim(); verEl.textContent=_v?(/^v/i.test(_v)?_v:("v"+_v)):"v—"; }
    // status
    renderChecks(S.desc||"");
    // footer: live version + attestation engine + pif variant (no longer hardcoded).
    // ver = module.prop version, att = ATTEST= (attest.sh), eng = ENGINE= (engine.sh).
    var footEl=document.getElementById("footLabel");
    if(footEl){
      var _ver=(S.ver||"").trim();
      var _attL=({tee:"TEE-Simulator-RS",trickystoreoss:"TrickyStore-OSS",teesim:"TEESimulator"})[(S.att||"").trim()]||"TEE-Simulator-RS";
      var _engL=({fork:"PlayIntegrityFork",inject:"PlayIntegrityFix",none:"Lite"})[(S.eng||"").trim()]||"";
      var _tail=_engL?(_attL+" + "+_engL):_attL;
      footEl.textContent="DoctorStrong"+(_ver?(" "+_ver):"")+" · "+_tail;
    }
    var kbn=S.keybox_name||"";
    paintKbMini(S); var kbRowS=q('[data-k="keybox auto check"] .s'); if(kbRowS) kbRowS.textContent=tr("kb_auto","Auto check")+" · "+(metaKeyName||kbn||"keybox.xml");
    // Automatic
    var pifCustom=conf(S,"custom_pif")==="1";
    setToggle("fingerprint pixel refresh", !pifCustom && conf(S,"auto_fp")==="1");
    setToggle("keybox auto check", conf(S,"auto_keybox")==="1");
    setToggle("status indicator prefix", conf(S,"status_indicator")==="1");
    setToggle("status notification", conf(S,"status_notify")==="1");
    // Keybox
    var ckSw=document.getElementById("ckSw"); if(ckSw){ ckSw.checked=conf(S,"custom_keybox")==="1"; var cp=document.getElementById("ckPick"); if(cp) cp.classList.toggle("reveal",ckSw.checked); }
    // keybox file row label
    var ckn=q('#ckPick .txt .h'), cks=q('#ckPick .txt .s');
    var bytes=parseInt(String(S.kb||"0|").split("|")[0],10)||0;
    if(ckn && cks){ if(bytes>0){ ckn.textContent=(kbn||"keybox.xml").replace(/\.xml$/i,""); cks.textContent=tr("ck_selk","Selected keybox"); } }
    // custom keybox overwrites the auto-fetched one, so grey out auto-keybox
    setAutoKbDisabled(!!(ckSw && ckSw.checked));
    paintMfrUI(S,__lastDoc);
    var ckDelEl=document.getElementById("ckDel"); if(ckDelEl) ckDelEl.hidden=!(ckSw && ckSw.checked && bytes>0);
    var impDelEl=document.getElementById("impDel"); if(impDelEl) impDelEl.hidden=!pifCustom;
    if(pifCustom) setImpRowSel(S.pif_model,S.pif_name); else setImpRowSel("","");
    // Settings: interval value + repair schedule (one combined option)
    var sec=parseInt(conf(S,"interval_sec"),10); var mins=(isFinite(sec)&&sec>=60)?Math.round(sec/60):60;
    var _rmMode=S.check_mode||"both";
    var _rmShort=(_rmMode==="interval"?tr("rm_interval","Every interval"):(_rmMode==="loss"?tr("rm_loss","On loss"):tr("rm_both","Both")));
    var iv=q('[data-k="check every interval"] .val'); if(iv) iv.textContent=fmtMins(mins)+" · "+_rmShort;
    curInterval=mins; curRepairMode=_rmMode;
    // ROM + auto targeting
    setToggle("block rom spoof pixelprops pihooks", conf(S,"rom_spoof_block")==="1");
    setToggle("hide rom identity version", conf(S,"hide_rom_markers")==="1");
    setToggle("auto targeting target list", conf(S,"auto_target")==="1");
    // Property spoofing toggles (default on, individually switchable off)
    setToggle("spoof system properties", conf(S,"spoof_system_properties")==="1");
    setToggle("spoof os security patch level property", conf(S,"spoof_os_security_patch_level_property")==="1");
    setToggle("spoof vendor security patch level property", conf(S,"spoof_vendor_security_patch_level_property")==="1");
    setToggle("spoof boot security patch level property", conf(S,"spoof_boot_security_patch_level_property")==="1");
    // spoof flags (Advanced): value from the active pif's prop lines
    paintSpoof(S.spoof||[]);
    // security patch rows + open editor
    patchPaintRows(S);
    var bhInp=document.getElementById("bootHashInp"); if(bhInp&&document.activeElement!==bhInp) bhInp.value=S.boot_hash||"";
    var bhSub=document.getElementById("bootHashSub"); if(bhSub){ var _bh=(S.boot_hash||"").trim(); bhSub.textContent=_bh?(tr("boothash_man","Manual")+" · "+_bh.slice(0,12)+"…"):tr("boothash_auto","Auto (from vbmeta partition)"); }
    // beta selection reflect
    var bm=(pifCustom&&S.pif_name)?String(S.pif_name).match(/^([A-Za-z0-9_]+)\.pif\.prop$/):null;
    if(bm){ qa("#betaAcc .beta").forEach(function(b){ b.classList.toggle("sel", b.dataset.c===bm[1]); }); }
  }
  // spoof flags: the mock shows a fixed set; reflect the real on/off from the prop
  function isFalseVal(v){ v=String(v).trim().toLowerCase(); return v==="0"||v==="false"||v==="off"||v==="no"; }
  var FLAG_ON={spoofVendingFinger:1,spoofBuild:1,spoofProps:1,spoofVendingBuild:1};
  function paintSpoof(lines){
    var cur={};
    lines.forEach(function(l){ l=String(l).trim(); var i=l.indexOf("="); if(i<1) return; cur[l.slice(0,i).trim().toLowerCase()]=!isFalseVal(l.slice(i+1).trim()); });
    qa("#pgAdv .flag[data-k]").forEach(function(f){
      var code=(f.querySelector("code")?f.querySelector("code").textContent:"").trim();
      var inp=f.querySelector("input[type=checkbox]"); if(!inp) return;
      var key=code.toLowerCase();
      inp.checked = (key in cur) ? cur[key] : !!FLAG_ON[code];
    });
  }
  // The spoof flags differ by Play Integrity engine, so the Advanced rows follow
  // the active engine: Fork uses numeric 1/0 + spoofVendingFinger; inject-s uses
  // true/false + spoofVendingBuild and an extra DEBUG flag. The Lite line has no
  // bundled engine, so it mirrors whichever PIF the user installed (fork|inject).
  var SPOOF_DIALECT="fork";
  var SPOOF_SETS={
    fork:["spoofBuild","spoofProps","spoofProvider","spoofVendingFinger","spoofSignature","spoofVendingSdk"],
    inject:["spoofBuild","spoofProps","spoofProvider","spoofSignature","spoofVendingBuild","spoofVendingSdk","DEBUG"]
  };
  function spoofFmt(on){ return SPOOF_DIALECT==="inject" ? (on?"true":"false") : (on?"1":"0"); }
  function spoofRowHtml(code){ return '<div class="flag" data-k="'+code.toLowerCase()+'"><code>'+code+'</code><label class="sw"><input type="checkbox"><span class="sl"></span></label></div>'; }
  function adaptSpoofFlags(dialect){
    var grp=document.getElementById("spoofGrp"), card=document.getElementById("spoofCard");
    if(!grp||!card) return;
    if(!dialect){ grp.hidden=true; return; }   // Lite with no PIF: nothing to spoof
    grp.hidden=false;
    var set=SPOOF_SETS[dialect]||SPOOF_SETS.fork;
    var cur=qa(".flag[data-k] code",card).map(function(c){ return c.textContent.trim(); });
    // only rebuild when the set actually changed, so Fork stays byte-identical to the mock
    if(cur.join(",")!==set.join(",")) card.innerHTML=set.map(spoofRowHtml).join("");
  }
  // Lite only: read the installed PIF's own spoof/DEBUG lines so the toggles reflect it
  function fetchExtSpoof(){
    var P="/data/adb/modules/playintegrityfix";
    var cmd='for f in "'+P+'/custom.pif.prop" "'+P+'/pif.prop"; do [ -s "$f" ] && grep -qiE "^(spoof|DEBUG)" "$f" && { grep -iE "^(spoof|DEBUG)" "$f"; break; }; done';
    return ksuExec(cmd).then(function(r){ return (r.stdout||"").split("\n").filter(Boolean); });
  }

  // ======================= bindings =======================
  // Automatic
  // Return to automatic fingerprint: the exact reset the Import-row trash does
  // (clear custom pif, drop the imported/beta name, reset the Import row, hide the
  // trash), so turning the Fingerprint toggle back ON also deletes the selected pif.
  function pifClear(){ setting("auto_fp",1); setting("custom_pif",0);
    deferBg("sh "+shq(STORE)+" state-del pif_name; sh "+shq(STORE)+" state-del pif_model");
    qa("#betaAcc .beta").forEach(function(x){ x.classList.remove("sel"); });
    setImpRowSel("",""); var id=document.getElementById("impDel"); if(id) id.hidden=true; }
  var fpI=dkInput("fingerprint pixel refresh");
  if(fpI) fpI.addEventListener("change",function(e){ if(e.target.checked){ pifClear(); toast(tr("t_back_fp","Back to automatic fingerprint"),2500); } else setting("auto_fp",0); });
  var kbI=dkInput("keybox auto check");
  if(kbI) kbI.addEventListener("change",function(e){ settingOn("auto_keybox",e.target.checked); });
  var indI=dkInput("status indicator prefix");
  if(indI) indI.addEventListener("change",function(e){
    settingOn("status_indicator",e.target.checked);
    if(!e.target.checked){ deferBg('sh "'+MOD+'/status_fetch.sh" strip'); setTimeout(function(){ refreshStatus(); },1500); }
    else { toast(tr("ind_fetch","Fetching status…"),3000); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); setTimeout(function(){ refreshStatus(); },4000); }
  });
  var snI=dkInput("status notification");
  if(snI) snI.addEventListener("change",function(e){
    settingOn("status_notify",e.target.checked);
    if(e.target.checked){
      toast(tr("notif_on","Status notification on"),2600);
      // fire one right away via the dedicated notify mode: it posts without
      // re-stamping the module.prop prefix (works even with the indicator off)
      deferBg('sh "'+MOD+'/status_fetch.sh" notify');
    } else toast(tr("notif_off","Status notification off"),2000);
  });
  // Keybox
  var ckSwEl=document.getElementById("ckSw");
  if(ckSwEl) ckSwEl.addEventListener("change",function(e){ settingOn("custom_keybox",e.target.checked);
    var cp=document.getElementById("ckPick"); if(cp) cp.classList.toggle("reveal",e.target.checked);
    setAutoKbDisabled(e.target.checked);
    var cd=document.getElementById("ckDel"); if(cd && !e.target.checked) cd.hidden=true;
    if(__lastS){ __lastS.custom_keybox=e.target.checked?"1":"0"; paintKbMini(__lastS); paintMfrUI(__lastS,__lastDoc); }
    if(e.target.checked) ckRefresh(); });
  var mfrPending=false, mfrWatchSeq=0, mfrWatchTimer=null, mfrProgress="";
  function mfrProgressLabel(p){
    if(p==="evoker") return tr("mfr_src_ev","Evoker RKP");
    if(p==="hub") return tr("mfr_src_hub","Keybox Hub");
    if(p==="repo"||p==="mirror") return tr("mfr_src_repo","Keybox Repo");
    return "";
  }
  function mfrCheckingText(){
    var l=mfrProgressLabel(mfrProgress);
    return tr("mfr_checking","Checking manufacturer match…")+(l?" · "+l:"");
  }
  function mfrWatchStop(){
    mfrWatchSeq++;
    if(mfrWatchTimer){ clearTimeout(mfrWatchTimer); mfrWatchTimer=null; }
    mfrPending=false; mfrProgress="";
  }
  function mfrWatchStart(pre){
    mfrWatchSeq++;
    var seq=mfrWatchSeq, mark=AS+"/tmp/mfr_check_"+seq, prog=AS+"/tmp/mfr_progress_"+seq, tries=0, finished=false;
    var launchSec=Math.floor(Date.now()/1000);
    if(mfrWatchTimer){ clearTimeout(mfrWatchTimer); mfrWatchTimer=null; }
    mfrPending=true; mfrProgress="";
    ksuBg("mkdir -p "+shq(AS+"/tmp")+"; rm -f "+shq(mark)+" "+shq(prog)+"; "+(pre?pre+"; ":"")+"KEYBOX_MFR_PROGRESS="+shq(prog)+" sh "+shq(MOD+"/keybox_fetch.sh")+" </dev/null >/dev/null 2>&1; echo $? > "+shq(mark)+"; sh "+shq(MOD+"/status_fetch.sh")+" manual </dev/null >/dev/null 2>&1");
    function finish(){
      if(finished||seq!==mfrWatchSeq) return;
      finished=true;
      mfrWatchTimer=null; mfrPending=false; mfrProgress="";
      var done=function(){
        if(seq!==mfrWatchSeq) return;
        try{ paintMfrUI(__lastS||{},__lastDoc); if(__lastS) paintKbMini(__lastS); }catch(e){}
        ksuBg("rm -f "+shq(mark)+" "+shq(prog));
      };
      fetchDoctor().then(done,done);
    }
    function freshState(D){
      if(seq!==mfrWatchSeq||finished||!D) return false;
      if(!D.kb_match_result) return false;
      var ts=Date.parse(D.kb_match_ts||"");
      return isFinite(ts)&&ts>=launchSec-1;
    }
    function tick(){
      if(finished||seq!==mfrWatchSeq) return;
      ksuExec("printf 'M='; cat "+shq(mark)+" 2>/dev/null; printf '\\nP='; cat "+shq(prog)+" 2>/dev/null").then(function(r){
        if(finished||seq!==mfrWatchSeq) return;
        var out=r.stdout||"", mm=out.match(/(?:^|\n)M=([^\n]*)/), pm=out.match(/(?:^|\n)P=([^\n]*)/);
        if(mm&&mm[1].trim()!==""){ finish(); return; }
        var np=pm?pm[1].trim():"";
        if(np!==mfrProgress){ mfrProgress=np; try{ paintMfrUI(__lastS||{},__lastDoc); if(__lastS) paintKbMini(__lastS); }catch(e){} }
        if(++tries>=200){ finish(); return; }
        if(tries%5===2){
          fetchDoctor().then(function(D){ if(freshState(D)) finish(); },function(){});
        }
        mfrWatchTimer=setTimeout(tick,1200);
      },function(){
        if(finished||seq!==mfrWatchSeq) return;
        if(++tries>=200){ finish(); return; }
        mfrWatchTimer=setTimeout(tick,1500);
      });
    }
    mfrWatchTimer=setTimeout(tick,1200);
  }
  var mfrI=dkInput("keybox manufacturer match");
  if(mfrI) mfrI.addEventListener("change",function(e){
    var on=!!e.target.checked;
    settingOn("mfr_auto_match",on); flushNow();
    if(on) mfrWatchStart('sh '+shq(STORE)+' set mfr_auto_match 1'); else mfrWatchStop();
    if(__lastS){ __lastS.mfr_auto_match=on?"1":"0";
      ["kb_match_result","kb_match_manufacturer","kb_match_name","kb_match_source","kb_match_reason","kb_match_hash","kb_match_expires","kb_match_ts"].forEach(function(k){ __lastS[k]=""; }); }
    if(__lastDoc){ __lastDoc.mfr_auto_match=on?"1":"0";
      ["kb_match_result","kb_match_manufacturer","kb_match_name","kb_match_source","kb_match_reason","kb_match_hash","kb_match_expires","kb_match_ts"].forEach(function(k){ __lastDoc[k]=""; }); }
    paintMfrUI(__lastS||{},__lastDoc);
    if(__lastS) paintKbMini(__lastS);
    toast(tr(on?"mfr_checking":"mfr_off", on?"Checking manufacturer match…":"Manufacturer match off"),3000);
    if(!on) deferBg('sh '+shq(STORE)+' set mfr_auto_match 0');
  });
  // Manufacturer match sources: multi-select, one or more of Evoker RKP / Keybox Hub / Keybox Repo.
  var mfrSrcModal=document.getElementById("mfrSrcModal");
  var mfrSrcOptsEl=document.getElementById("mfrSrcOpts");
  var mfrSrcEdit=[];
  function mfrSrcModalPaint(){
    qa("#mfrSrcOpts .pill").forEach(function(b){
      var on=mfrSrcEdit.indexOf(b.getAttribute("data-msrc"))>=0;
      b.classList.toggle("solid",on); b.setAttribute("aria-pressed",on?"true":"false");
    });
  }
  function mfrSrcModalOpen(){
    var S=(__lastS&&__lastS.mfr_sources!==undefined)?__lastS:((__lastDoc&&__lastDoc.mfr_sources!==undefined)?__lastDoc:{});
    mfrSrcEdit=mfrSourcesOf(S).slice(); mfrSrcModalPaint(); openM(mfrSrcModal);
  }
  function mfrSrcModalClose(){ closeM(mfrSrcModal); }
  function mfrSrcModalSave(){
    if(!mfrSrcEdit.length){ toast(tr("mfr_src_need","Select at least one source"),2800); return; }
    var csv=mfrSourcesCsv(mfrSrcEdit), S=__lastS||{}, active=mfrState(S,__lastDoc).on && conf(S,"custom_keybox")!=="1";
    if(__lastS) __lastS.mfr_sources=csv;
    if(__lastDoc) __lastDoc.mfr_sources=csv;
    if(active){
      ["kb_match_result","kb_match_manufacturer","kb_match_name","kb_match_source","kb_match_reason","kb_match_hash","kb_match_expires","kb_match_ts"].forEach(function(k){ if(__lastS) __lastS[k]=""; if(__lastDoc) __lastDoc[k]=""; });
    }
    closeM(mfrSrcModal);
    if(active) mfrWatchStart('sh '+shq(STORE)+' set mfr_sources '+shq(csv));
    try{ paintMfrUI(__lastS||{},__lastDoc); if(__lastS) paintKbMini(__lastS); }catch(e){}
    if(active){
      toast(tr("mfr_src_saved","Sources saved, checking keybox…"),3000);
    } else {
      setting("mfr_sources",csv); flushNow();
      toast(tr("mfr_src_saved","Sources saved, checking keybox…"),2200);
    }
  }
  var mfrSrcRowEl=document.getElementById("mfrSrcRow");
  if(mfrSrcRowEl) mfrSrcRowEl.addEventListener("click",mfrSrcModalOpen);
  if(mfrSrcOptsEl) mfrSrcOptsEl.addEventListener("click",function(e){
    var b=e.target&&e.target.closest?e.target.closest("[data-msrc]"):null; if(!b) return;
    var k=b.getAttribute("data-msrc"); if(MFR_SRC_KEYS.indexOf(k)<0) return;
    var i=mfrSrcEdit.indexOf(k); if(i>=0) mfrSrcEdit.splice(i,1); else mfrSrcEdit.push(k);
    mfrSrcModalPaint();
  });
  var mfrSrcClose=document.getElementById("mfrSrcClose"); if(mfrSrcClose) mfrSrcClose.addEventListener("click",mfrSrcModalClose);
  var mfrSrcCancel=document.getElementById("mfrSrcCancel"); if(mfrSrcCancel) mfrSrcCancel.addEventListener("click",mfrSrcModalClose);
  var mfrSrcSave=document.getElementById("mfrSrcSave"); if(mfrSrcSave) mfrSrcSave.addEventListener("click",mfrSrcModalSave);
  if(mfrSrcModal) mfrSrcModal.addEventListener("click",function(e){ if(e.target===mfrSrcModal) mfrSrcModalClose(); });
  // Advanced toggles
  var rsI=dkInput("block rom spoof pixelprops pihooks");
  if(rsI) rsI.addEventListener("change",function(e){ settingOn("rom_spoof_block",e.target.checked); });
  var hrI=dkInput("hide rom identity version");
  if(hrI) hrI.addEventListener("change",function(e){ settingOn("hide_rom_markers",e.target.checked); toast(tr("t_applied_next","Applied on next refresh"),2200); });
  var atI=dkInput("auto targeting target list");
  if(atI) atI.addEventListener("change",function(e){ settingOn("auto_target",e.target.checked); });
  // Property spoofing: write config + apply in ONE root shell so
  // property_spoof.sh sees the new value, then refresh on the next state read.
  function propSpoofToggle(dk,key){
    var el=dkInput(dk); if(!el) return;
    el.addEventListener("change",function(e){
      var on=!!e.target.checked;
      if(__lastS) __lastS[key]=on?"1":"0";
      deferBg('sh '+shq(STORE)+' set '+shq(key)+' '+(on?"1":"0")+'; sh '+shq(MOD+"/property_spoof.sh")+' apply');
      toast(tr(on?"psp_on":"psp_off", on?"Applied · reboot to restore real values":"Off · reboot to restore real values"),3200);
    });
  }
  propSpoofToggle("spoof system properties","spoof_system_properties");
  // spoof flags: per-key override in spoof.conf, written in the active engine's
  // dialect (Fork 1/0, inject-s true/false), then re-enforce. Delegated so rows
  // re-rendered for a different engine keep working without re-binding.
  var spoofCardEl=document.getElementById("spoofCard");
  if(spoofCardEl) spoofCardEl.addEventListener("change",function(e){
    var inp=e.target; if(!inp||inp.type!=="checkbox") return;
    var row=inp.closest?inp.closest(".flag[data-k]"):null; if(!row) return;
    var code=(row.querySelector("code")?row.querySelector("code").textContent:"").trim();
    var k=code.replace(/[^A-Za-z0-9_]/g,""); if(!k) return;
    var val=spoofFmt(inp.checked);
    deferBg('mkdir -p "'+AS+'"; f="'+SPOOF_CONF+'"; touch "$f"; grep -v "^'+k+'=" "$f" 2>/dev/null > "$f.tmp"; mv "$f.tmp" "$f"; printf \'%s=%s\n\' "'+k+'" "'+val+'" >> "$f"; sh "'+MOD+'/reapply_spoof.sh"');
    toast(tr("applied","Applied, restarting Play Integrity"),2500);
  });

  // ---- per-partition security patch (system / vendor / boot) ----
  var PATCH_PARTS={
    system:{modeKey:"system_patch_mode",dateKey:"system_patch_date",toggleKey:"spoof_os_security_patch_level_property",valId:"systemPatchVal",
      titleKey:"psp_os_t",titleFb:"Spoof system security patch"},
    vendor:{modeKey:"vendor_patch_mode",dateKey:"vendor_patch_date",toggleKey:"spoof_vendor_security_patch_level_property",valId:"vendorPatchVal",
      titleKey:"psp_vendor_t",titleFb:"Spoof vendor security patch"},
    boot:{modeKey:"boot_patch_mode",dateKey:"boot_patch_date",toggleKey:"spoof_boot_security_patch_level_property",valId:"bootPatchVal",
      titleKey:"psp_boot_t",titleFb:"Spoof boot security patch"}
  };
  // Accept YYYY-MM-DD or YYYYMMDD, and only real calendar dates 2000–2100.
  function patchValidDate(v){
    var s=String(v||"").trim(), m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if(!m && /^\d{8}$/.test(s)) m=[null,s.slice(0,4),s.slice(4,6),s.slice(6,8)];
    if(!m) return "";
    var y=parseInt(m[1],10), mo=parseInt(m[2],10), da=parseInt(m[3],10);
    if(y<2000||y>2100||mo<1||mo>12||da<1) return "";
    var leap=(y%4===0&&y%100!==0)||y%400===0;
    var dim=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][mo-1];
    if(da>dim) return "";
    return m[1]+"-"+m[2]+"-"+m[3];
  }
  function patchModeOf(part,S){ var p=PATCH_PARTS[part]; return conf(S||{},p?p.modeKey:"")==="manual"?"manual":"auto"; }
  function patchPifDate(S){ return patchValidDate((S&&S.pif_patch)||""); }
  function patchAutoDate(part,S){
    var base=patchPifDate(S||__lastS); if(!base) return "";
    return base.slice(0,8)+"01";
  }
  function patchEffectiveDate(part,S){
    S=S||{};
    if(patchModeOf(part,S)==="manual"){
      var n=patchValidDate(S[PATCH_PARTS[part].dateKey]||"");
      if(n) return n;
    }
    return patchAutoDate(part,S);
  }
  function patchApplyCmd(prefix){
    return (prefix?prefix+"; ":"")
      +'sh '+shq(MOD+'/sync_patch.sh')+' boot; MODDIR='+shq(MOD)+'; . '+shq(MOD+'/attest.sh')+' 2>/dev/null; '
      +'command -v teesim_gen_config >/dev/null 2>&1 && teesim_gen_config; sh '+shq(MOD+'/property_spoof.sh')+' apply';
  }
  var peModal=document.getElementById("patchEditModal"), peDateInp=document.getElementById("patchEditDate");
  var peAutoEl=document.getElementById("patchEditAuto"), pePart="system", peMode="auto", peOpen=false;
  function patchEditPaint(){
    if(!peModal) return;
    var S=__lastS||{}, p=PATCH_PARTS[pePart]||PATCH_PARTS.system;
    var title=document.getElementById("patchEditTitle"), desc=document.getElementById("patchEditDesc");
    if(title) title.textContent=tr(p.titleKey,p.titleFb);
    if(desc) desc.textContent=tr("psp_desc","Choose Auto to follow the active fingerprint, or Manual to set a custom date. Switching it off restores the fingerprint date.");
    var auto=patchAutoDate(pePart,S);
    if(peAutoEl) peAutoEl.textContent=tr("v_auto","Auto")+": "+(auto||"—");
    qa("#patchEditModes .pill").forEach(function(b){ b.classList.toggle("solid",b.dataset.pm===peMode); });
    if(peDateInp){
      peDateInp.disabled=(peMode==="auto");
      if(peMode==="auto") peDateInp.value=auto||"";
      else peDateInp.value=patchValidDate(S[p.dateKey]||"")||auto||"";
    }
  }
  function patchPaintRows(S){
    S=S||{};
    ["system","vendor","boot"].forEach(function(part){
      var p=PATCH_PARTS[part], m=patchModeOf(part,S), d=patchEffectiveDate(part,S);
      var el=document.getElementById(p.valId);
      if(el){ el.textContent=m==="manual"?tr("pm_manual","Manual"):tr("v_auto","Auto"); el.title=d||""; }
    });
    if(peOpen) patchEditPaint();
  }
  function openPatchEdit(part){
    if(!PATCH_PARTS[part]) return;
    pePart=part; peMode=patchModeOf(part,__lastS||{}); peOpen=true;
    patchEditPaint(); openM(peModal);
  }
  function closePatchEdit(){ peOpen=false; closeM(peModal); }
  function savePatchEdit(){
    if(!peModal) return;
    var S=__lastS||{}; if(!__lastS) __lastS=S;
    var p=PATCH_PARTS[pePart], m=peMode==="manual"?"manual":"auto", date="";
    if(m==="manual"){
      var raw=(peDateInp?peDateInp.value:"").trim();
      if(raw){
        var n=patchValidDate(raw);
        if(!n){ toast(tr("patch_bad","Use YYYY-MM-DD"),3500); return; }
        date=n;
      }
    }
    S[p.toggleKey]="1"; S[p.modeKey]=m; if(m==="manual") S[p.dateKey]=date;
    var prefix='sh '+shq(STORE)+' set '+shq(p.toggleKey)+' 1; sh '+shq(STORE)+' set '+shq(p.modeKey)+' '+shq(m)
      +(m==="manual"?'; sh '+shq(STORE)+' set '+shq(p.dateKey)+' '+shq(date):'');
    deferBg(patchApplyCmd(prefix));
    closePatchEdit();
    try{ paint(S); }catch(e){}
    toast(tr("psp_saved","Security patch applied"),3000);
  }
  qa(".prop-patch").forEach(function(row){
    var part=row.getAttribute("data-part"); if(!PATCH_PARTS[part]) return;
    var sw=row.querySelector(".sw input");
    if(sw) sw.addEventListener("change",function(e){
      var on=!!e.target.checked, p=PATCH_PARTS[part], S=__lastS||{};
      S[p.toggleKey]=on?"1":"0"; __lastS=S;
      deferBg(patchApplyCmd('sh '+shq(STORE)+' set '+shq(p.toggleKey)+' '+(on?"1":"0")));
      toast(tr(on?"psp_on":"psp_off", on?"Applied · reboot to restore real values":"Off · reboot to restore real values"),3200);
    });
    row.addEventListener("click",function(e){
      if(e.target&&e.target.closest&&e.target.closest(".sw")) return;
      openPatchEdit(part);
    });
  });
  var peModesEl=document.getElementById("patchEditModes");
  if(peModesEl) peModesEl.addEventListener("click",function(e){
    var b=e.target&&e.target.closest?e.target.closest("[data-pm]"):null; if(!b) return;
    var m=b.dataset.pm==="manual"?"manual":"auto";
    if(m!==peMode){ peMode=m; patchEditPaint(); }
  });
  var peClose=document.getElementById("patchEditClose"); if(peClose) peClose.addEventListener("click",closePatchEdit);
  var peCancel=document.getElementById("patchEditCancel"); if(peCancel) peCancel.addEventListener("click",closePatchEdit);
  var peSave=document.getElementById("patchEditSave"); if(peSave) peSave.addEventListener("click",savePatchEdit);
  if(peModal) peModal.addEventListener("click",function(e){ if(e.target===peModal) closePatchEdit(); });
  if(peDateInp) peDateInp.addEventListener("keydown",function(e){ if(e.key==="Enter") savePatchEdit(); });

  // ---- Collect logs ----
  var logRow=dkRow("collect logs diagnostic");
  if(logRow){ var logBusy=false; logRow.addEventListener("click",function(){
    if(logBusy) return; logBusy=true; toast(tr("logs_run","Collecting logs…"),3000);
    ksuExec("sh "+shq(STORE)+" state-del last_log; (sh "+MOD+"/collect_logs.sh >/dev/null 2>&1 &) ; echo ok").then(function(){
      var tries=0; (function poll(){ ksuExec("sh "+shq(STORE)+" state-get last_log").then(function(r){
        var p=(r.stdout||"").trim(); if(p){ logBusy=false; toast(tr("logs_done","Saved:")+" "+p,5000); }
        else if(++tries<20) setTimeout(poll,800); else { logBusy=false; toast(tr("t_log_timeout","Log collection timed out"),3000); } }); })();
    });
  }); }

  // ---- Widevine L1 fix (real, gated, confirmed) ----
  var wvRow=document.getElementById("wvRow"),wvBtn=document.getElementById("wvBtn"),wvSub=document.getElementById("wvSub");
  var wvSupported=null, wvConfirm=false, wvChecked=false;
  function wvCheck(){
    if(wvChecked||!wvRow) return;
    wvChecked=true;
    ksuExec("sh "+shq(MOD+"/widevine_l1.sh")+" --check").then(function(r){
      wvSupported=/^supported:/.test((r.stdout||"").trim());
      if(!wvSupported && wvSub){ wvSub.textContent=tr("wv_unsup","Not supported on this device"); if(wvBtn){ wvBtn.textContent="N/A"; wvBtn.className="pill"; wvBtn.style.opacity=".5"; } }
    });
  }
  if(wvRow){
    var wvAdvTab=q('.tab[data-pg="pgAdv"]');
    if(wvAdvTab) wvAdvTab.addEventListener("click",function(){ setTimeout(wvCheck,0); });
    wvRow.addEventListener("click",function(){
      if(wvSupported===false){ toast(tr("wv_unsup2","KmInstallKeybox not present, this device is not supported"),3500); return; }
      if(!wvConfirm){ wvConfirm=true; if(wvBtn) wvBtn.textContent=tr("wv_tap_again","Tap again"); if(wvSub) wvSub.textContent=tr("wv_perm","PERMANENT and cannot be reverted. Tap again to confirm.");
        setTimeout(function(){ if(wvConfirm){ wvConfirm=false; if(wvBtn) wvBtn.textContent=tr("wv_run","Run"); if(wvSub) wvSub.textContent=tr("wv_s","Qualcomm only · tap to restore L1"); } },4000); return; }
      wvConfirm=false; if(wvBtn) wvBtn.textContent=tr("wv_running","Running…");
      ksuExec("sh "+shq(MOD+"/widevine_l1.sh")+" --run").then(function(r){
        var out=(r.stdout||"")+(r.stderr||"");
        if(/RESULT: ok/.test(out)){ if(wvBtn){ wvBtn.textContent=tr("done","Done"); wvBtn.className="pill ok"; } if(wvSub) wvSub.textContent=tr("wv_installed","L1 keybox installed. Reinstall Netflix to apply."); toast(tr("wv_ok","Widevine L1 keybox installed"),4000); }
        else { if(wvBtn) wvBtn.textContent=tr("wv_run","Run"); if(wvSub) wvSub.textContent=tr("wv_failed","Failed, see logs"); toast(tr("wv_fail_toast","Widevine fix failed"),3500); }
      });
    });
  }

  // ======================= visual behaviours (kept from the mock) =======================
  var bar=document.getElementById("bar"),hStateEl=document.getElementById("heroState");
  window.addEventListener("scroll",function(){ bar.classList.toggle("stuck",window.scrollY>58); },{passive:true});

  qa(".tab").forEach(function(t){ t.addEventListener("click",function(){
    qa(".tab").forEach(function(x){ x.classList.remove("on"); }); t.classList.add("on");
    document.getElementById("pgMain").hidden=t.dataset.pg!=="pgMain"; document.getElementById("pgAdv").hidden=t.dataset.pg!=="pgAdv";
    if(hStateEl) hStateEl.textContent=t.dataset.sub; window.scrollTo(0,0); syncHeroTitle();
  }); });
  function syncHeroTitle(){
    var hv=document.getElementById("heroTitle"); if(!hv) return;
    var at=q('.tab[data-pg="pgAdv"]'), adv=!!(at&&at.classList.contains("on"));
    var hh=q(".hero-head"); if(hh) hh.classList.toggle("compact",!adv);
    if(adv){ hv.hidden=false; hv.textContent=tr("tab_adv","Advanced"); }
    else { hv.hidden=true; hv.textContent=""; }
  }

  // ================= Stage 2: fingerprints, target apps, pickers =================
  var curInterval=60;
  function esc(s){ return String(s).replace(/[&<>"]/g,function(c){ return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]; }); }
  function isPkg(s){ return /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(s); }
  var CHK2='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5L20 7"/></svg>';
  function openM(m){ if(!m) return; m.hidden=false; requestAnimationFrame(function(){ m.classList.add("show"); }); }
  function closeM(m){ if(!m) return; m.classList.remove("show"); setTimeout(function(){ m.hidden=true; },220); }
  // custom keybox overwrites the auto-fetched one, so auto-keybox is greyed out
  // (disabled) while a custom keybox is in use.
  function setAutoKbDisabled(d){
    var row=dkRow("keybox auto check"), inp=dkInput("keybox auto check"); if(inp) inp.disabled=!!d; if(row) row.classList.toggle("off",!!d);
    var mr=dkRow("keybox manufacturer match"), mi=dkInput("keybox manufacturer match"); if(mi) mi.disabled=!!d; if(mr) mr.classList.toggle("off",!!d);
  }
  function paintMfrUI(S,D){
    S=S||{};
    var custom=conf(S,"custom_keybox")==="1", v=mfrState(S,D);
    setToggle("keybox manufacturer match", v.on);
    qa(".kb-src").forEach(function(b){ b.disabled=!!v.on; b.classList.toggle("solid",b.dataset.src===(conf(S,"kb_source")==="evoker"?"evoker":"repo")); });
    var srcS=document.getElementById("kbSrcS");
    if(srcS) srcS.textContent=v.on?tr("kb_src_mfr","Handled by manufacturer match"):tr("kb_src_s","Auto-fetch origin");
    var mfrSrcState=(S.mfr_sources!==undefined)?S:((D&&D.mfr_sources!==undefined)?D:{});
    paintMfrSourcesRow(mfrSrcState,v.on&&!custom);
    var sub=document.getElementById("mfrSub");
    var checking=mfrPending&&v.on&&!custom;
    if(sub){
      var t;
      if(custom) t=tr("mfr_off_s","Disabled while custom keybox is active");
      else if(!v.on) t=tr("mfr_s","Auto-fetch a keybox matching this device");
      else if(checking) t=mfrCheckingText();
      else if(v.result==="found") t=tr("mfr_ok","Keybox matches this device");
      else if(v.result==="not_found") t=tr("mfr_none","No matching keybox");
      else if(v.result==="error") t=tr("mfr_err","Keybox match check failed");
      else t=tr("mfr_wait","Waiting for next check");
      sub.textContent=t;
    }
    var dsub=document.getElementById("docMfrSub"), dbadge=document.getElementById("docMfrBadge");
    if(dsub||dbadge){
      var ds="—", db="…", dc="off";
      if(custom){ ds=tr("mfr_off_s","Disabled while custom keybox is active"); db=tr("mfr_off_b","Off"); dc="off"; }
      else if(!v.on){ ds=tr("mfr_s","Auto-fetch a keybox matching this device"); db=tr("mfr_off_b","Off"); dc="off"; }
      else if(checking){ ds=mfrCheckingText(); db="…"; dc="off"; }
      else if(v.result==="found"){
        ds=[v.manufacturer,v.name].filter(function(x){return !!x;}).join(" · ")||tr("mfr_ok","Keybox matches this device");
        db="OK"; dc="";
      } else if(v.result==="not_found"){
        ds=v.manufacturer?(tr("mfr_none_s","No keybox found for")+" "+v.manufacturer):tr("mfr_none","No matching keybox");
        db=tr("mfr_none_b","No match"); dc="warn";
      } else if(v.result==="error"){
        ds=(v.reason==="no_manufacturer")?tr("mfr_r_mfr","Device manufacturer unknown")
          :(v.reason==="sources_unreachable")?tr("mfr_r_net","Keybox sources unreachable")
          :(v.reason==="download_failed")?tr("mfr_r_dl","Matching keybox download failed")
          :tr("mfr_err","Keybox match check failed");
        db=tr("mfr_err_b","Error"); dc="bad";
      } else { ds=tr("mfr_wait","Waiting for next check"); db="…"; dc="off"; }
      if(dsub) dsub.textContent=ds;
      if(dbadge){ dbadge.textContent=db; dbadge.className="badge"+(dc?" "+dc:""); }
    }
  }
  // Import fingerprint row subtitle: show the active fingerprint (model · name)
  // when one is imported/applied, else the default hint.
  function prettyPif(n){ return String(n||"").replace(/\.(pif\.)?prop$/i,"").replace(/\.json$/i,""); }
  function setImpRowSel(model,name){ var r=dkRow("import fingerprint pif json prop"); if(!r) return; var is=r.querySelector(".txt .s"); if(!is) return;
    var pn=prettyPif(name), pm=(model||"").trim();
    is.textContent=(pm||pn) ? (pm?(pm+(pn?" · "+pn:"")):pn) : tr("imp_s","Load a pif.json or pif.prop file"); }
  var impDel=document.getElementById("impDel"), ckDel=document.getElementById("ckDel");
  // trash: drop the current custom keybox -> back to the auto-fetched one
  // trash: delete only the selected keybox file. Custom-keybox mode stays ON
  // (toggle checked, picker open, auto-keybox still disabled) so the user can
  // pick a different keybox without re-enabling the setting.
  if(ckDel) ckDel.addEventListener("click",function(e){ e.stopPropagation();
    deferBg("rm -f "+shq(KEYBOX)+"; sh "+shq(STORE)+" state-del keybox_name");
    var h=q('#ckPick .txt .h'), s=q('#ckPick .txt .s'); if(h) h.textContent=tr("ck_pick","Select keybox file"); if(s) s.textContent=tr("ck_none","No file selected");
    ckDel.hidden=true; if(__lastS){ __lastS.kb="0|"; __lastS.keybox_name=""; paintKbMini(__lastS); } toast(tr("t_kb_deleted","Keybox deleted"),3000);
  });
  // trash: drop the imported / beta fingerprint -> back to automatic
  if(impDel) impDel.addEventListener("click",function(e){ e.stopPropagation();
    var fp=dkInput("fingerprint pixel refresh"); if(fp) fp.checked=true;
    pifClear(); toast(tr("t_back_fp","Back to automatic fingerprint"),3000);
  });
  // Honest "Applying… -> Applied ✅ / Failed" for a pif apply. Keyed off a
  // per-apply result file the apply writes (import_pif.sh / beta_pif.sh print
  // "OK" or "ERR:<reason>"), NOT pif_name — pif_name PERSISTS between applies,
  // so polling it fired an instant stale "Applied ✅" before the new apply had
  // even run. applyPif clears the marker AND launches the apply in ONE awaited
  // root call (apply detached inside it, so the WebUI never blocks on the
  // download), guaranteeing the first poll can't read a previous result.
  var APPLY_RES=AS+"/tmp/apply.res";
  function refreshPifPatch(){
    ksuExec('for f in '+shq(MOD+"/custom.pif.prop")+' '+shq(MOD+"/pif.prop")+' '+shq(CFG+"/custom.pif.prop")+' '+shq(CFG+"/pif.prop")+'; do [ -s "$f" ] && { v=$(grep -m1 \'^SECURITY_PATCH=\' "$f" | cut -d= -f2- | tr -d \'"\r\'); case "$v" in 19[0-9][0-9]-*|20[0-1][0-9]-*) ;; [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) echo "$v"; break;; esac; }; done').then(function(r){
      var v=patchValidDate((r.stdout||"").trim());
      if(__lastS){ __lastS.pif_patch=v; patchPaintRows(__lastS); }
    });
  }
  function refreshPifRow(fbModel,fbName){
    ksuExec('echo "n=$(sh '+shq(STORE)+' state-get pif_name)"; echo "m=$(sh '+shq(STORE)+' state-get pif_model)"').then(function(r){
      var o={}; (r.stdout||"").split("\n").forEach(function(l){ var i=l.indexOf("="); if(i>0) o[l.slice(0,i)]=l.slice(i+1).trim(); });
      var m=o.m||fbModel, n=o.n||fbName; if(m) setHeroModel(m); if(n) setImpRowSel(m,n); if(impDel) impDel.hidden=false;
    });
    refreshPifPatch();
  }
  function applyPoll(label,tries,fbModel,fbName){
    ksuExec("cat "+shq(APPLY_RES)+" 2>/dev/null").then(function(r){
      var out=(r.stdout||"").trim();
      if(/(^|\n)OK\b/.test(out)){ toast(tr("t_applied","Applied ✅"),4000); refreshPifRow(fbModel,fbName); fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); }
      else if(/ERR/.test(out)){ var msg=out.replace(/^[\s\S]*?ERR:?\s*/,"").split("\n")[0].slice(0,80); toast(tr("t_apply_fail","Apply failed")+(msg?": "+msg:""),5000); }
      else if(tries>0){ setTimeout(function(){ applyPoll(label,tries-1,fbModel,fbName); },300); }
      else { toast(tr("t_apply_slow","Still applying…"),3000); refreshPifRow(fbModel,fbName); }
    });
  }
  function applyPif(cmd,label,tries,fbModel,fbName){
    toast(tr("t_applying","Applying")+" "+label+"…",60000);
    ksuExec("mkdir -p "+shq(AS+"/tmp")+"; rm -f "+shq(APPLY_RES)+"; ( { "+cmd+" ; } > "+shq(APPLY_RES)+" 2>&1 & ) ; echo go").then(function(){ applyPoll(label,tries||40,fbModel,fbName); });
  }

  // ---- Beta Pixel fingerprints (Advanced accordion) ----
  // Bundled Pixel beta props (pifs/) are mirrored below (kept in sync with
  // pifs/), so the picker renders instantly with no root shell on open.
  var BETA_MODELS={bluejay:"Pixel 6a",cubs:"Pixel 11",felix:"Pixel Fold",grizzly:"Pixel 11 Pro",kodiak:"Pixel 11 Pro XL",tangorpro:"Pixel Tablet",yogi:"Pixel 11 Pro Fold"};
  var BETA_META={bluejay:"2026-12-05 · SDK 32",cubs:"2026-12-05 · SDK 37",felix:"2026-12-05 · SDK 33",grizzly:"2026-12-05 · SDK 37",kodiak:"2026-12-05 · SDK 37",tangorpro:"2026-12-05 · SDK 33",yogi:"2026-12-05 · SDK 37"};
  var betaHead=document.getElementById("betaHead"),betaAcc=document.getElementById("betaAcc");
  var betaBusy=false, betaLoaded=false;
  function betaCurCode(){ var pn=(__lastS&&__lastS.pif_name)||""; var m=pn.match(/^([A-Za-z0-9_]+)\.pif\.prop$/); return m?m[1]:""; }
  function betaName(code){ return BETA_MODELS[code]||code; }
  var betaMeta=BETA_META;
  function betaRow(code){ var m=betaName(code), sel=betaCurCode()===code;
    return '<div class="beta'+(sel?" sel":"")+'" data-c="'+esc(code)+'"><div class="bn"><div class="m">'+esc(m)+'</div><div class="c">'+esc(code)+(betaMeta[code]?' · '+esc(betaMeta[code]):'')+'</div></div><span class="ck">'+CHK2+'</span></div>'; }
  function betaRender(codes){ if(!betaAcc) return; var qy=""; var bs=document.getElementById("betaSearch"); if(bs) qy=bs.value.trim().toLowerCase();
    var blist=codes.filter(function(c){ if(!qy) return true; var hay=(c+" "+betaName(c)+" "+(betaMeta[c]||"")).toLowerCase(); return hay.indexOf(qy)>=0; });
    betaAcc.innerHTML=blist.length?blist.map(betaRow).join(""):'<div class="beta-loading">'+esc(tr("beta_none","No fingerprints match"))+'</div>';
    if(betaHead&&betaHead.classList.contains("open")) betaAcc.style.maxHeight=betaAcc.scrollHeight+"px"; }
  var betaLiveCodes=Object.keys(BETA_MODELS).sort(function(a,b){ return betaName(a).localeCompare(betaName(b)); });
  function betaLoad(){ if(betaLoaded) return; betaLoaded=true; betaRender(betaLiveCodes); }
  var betaSearchEl=document.getElementById("betaSearch");
  if(betaSearchEl) betaSearchEl.addEventListener("input",function(){ if(betaLiveCodes) betaRender(betaLiveCodes); });
  if(betaHead&&betaAcc){
    betaHead.addEventListener("click",function(){ var o=betaHead.classList.toggle("open"); if(o) betaLoad(); betaAcc.style.maxHeight=o?betaAcc.scrollHeight+"px":"0px"; });
    // delegated: the rows are rendered dynamically after the list fetch
    betaAcc.addEventListener("click",function(e){ var b=e.target&&e.target.closest?e.target.closest(".beta[data-c]"):null; if(!b) return;
      if(betaBusy) return; var code=b.dataset.c; if(!code) return; betaBusy=true;
      qa(".beta",betaAcc).forEach(function(x){ x.classList.remove("sel"); }); b.classList.add("sel");
      // import_pif.sh flips auto_fp/custom_pif itself (single writer — a
      // debounced JS write here races it and can corrupt the config pair).
      var fp=dkInput("fingerprint pixel refresh"); if(fp) fp.checked=false;
      var label=betaName(code); setHeroModel(label);
      if(impDel) impDel.hidden=false; setImpRowSel(label,code+".pif.prop");
      // Download + install in the background, with honest Applying -> Applied/Failed
      // feedback (applyPif). Beta pulls over the network, so allow ~60s (50 polls)
      // vs the local file-import's ~17s before the "still applying" note.
      applyPif("sh "+shq(MOD+"/beta_pif.sh")+" get "+shq(code), label, 200, label, code+".pif.prop");
      setTimeout(function(){ betaBusy=false; },1200);
    });
  }

  // ---- Target apps: real installed list, per-app tick + mode + keybox ----
  var appsModal=document.getElementById("appsModal");
  var menu=document.getElementById("appsMenu");
  var appsList=document.getElementById("appsList");
  var appq=document.getElementById("appq");
  var FORCED={"com.android.vending":1,"com.google.android.gms":1,"com.google.android.gsf":1};
  // Known Play Integrity / root / attestation detector apps. They stay targeted
  // whenever installed (a name that is not installed is inert). The value is the
  // default mode: 1 = generate ("!") like the Google trio, since they probe the
  // keybox chain directly; "auto" = no suffix (Duck Detector flags the generated
  // chain). Keep in sync with build_target_txt.sh DETECTORS_LIST / DETECTORS_AUTO.
  var DETECTORS={"com.eltavine.duckdetector":"auto","gr.nikolasspyr.integritycheck":1,"com.henrikherzig.playintegritychecker":1,"rikka.safetynetchecker":1,"icu.nullptr.nativetest":1,"io.github.vvb2060.keyattestation":1,"com.anu.developers3k.rootchecker":1,"com.joeykrim.rootcheck":1,"com.scottyab.rootbeer.sample":1};
  // The mode an app has with no apps.map entry (must match build_target_txt.sh).
  function defMode(pkg){ return (FORCED[pkg]||DETECTORS[pkg]===1)?"gen":"auto"; }
  var EXCLUDE={}; ["com.topjohnwu.magisk","io.github.vvb2060.magisk","io.github.huskydg.magisk","me.weishu.kernelsu","com.rifsxd.ksunext","com.sukisu.ultra","me.bmax.apatch","me.garfieldhan.apatch.next","org.lsposed.manager","com.termux","bin.mt.plus","bin.mt.plus.canary","xzr.konabess","io.github.a13e300.ksuwebui","moe.shizuku.privileged.api","com.dergoogler.mmrl","com.dergoogler.mmrl.wx","org.swiftapps.swiftbackup","com.google.android.apps.maps","com.google.android.apps.translate","com.google.android.apps.youtube.music","com.google.android.keep","com.google.android.youtube","com.google.earth","org.zwanoo.android.speedtest","com.android.chrome"].forEach(function(p){ EXCLUDE[p]=1; });
  var MAPF=AS+"/apps.map", PKGS=AS+"/packages";
  var apps=[], labels={}, appMap={}, pkgSet={}, pkgAdd=[];
  // Auto targeting OFF: build_target_txt.sh then targets only the Google trio, the
  // installed detectors, the packages file and apps given their own keybox, so the
  // list must show exactly that, and ticking an app adds it to the packages file
  // (a missing apps.map entry alone no longer means "targeted").
  function autoOn(){ return atI?!!atI.checked:true; }
  function baseTargeted(pkg){ return autoOn()||!!FORCED[pkg]||!!DETECTORS[pkg]||!!pkgSet[pkg]; }
  // queue a package for the packages file; saveMap writes it before the rebuild
  function ensurePkg(pkg){ if(FORCED[pkg]||pkgSet[pkg]) return; pkgSet[pkg]=1; pkgAdd.push(pkg); }
  function loadPkgs(){ return ksuExec("cat "+shq(PKGS)+" 2>/dev/null").then(function(r){ pkgSet={}; (r.stdout||"").split("\n").forEach(function(l){ l=l.replace(/\s/g,""); if(l&&l.charAt(0)!=="#") pkgSet[l]=1; }); }); }
  // real app icon via the KSU-Next WebUI scheme ksu://icon/<pkg>: the manager serves it as a
  // 512px PNG, lazy-loaded by the browser and LRU-cached (no base64, no blocking), like
  // Tricky-Addon. On a manager without the scheme the image fails and onerror swaps in the
  // first-letter avatar.
  function avatarHtml(p){ var l=esc(avatarFor(p,labels[p]));
    return '<span class="appav" data-ltr="'+l+'"><img src="ksu://icon/'+encodeURIComponent(p)+'" alt="" loading="lazy" onerror="this.parentNode.textContent=this.parentNode.getAttribute(\'data-ltr\')"></span>'; }
  function specOf(pkg){ var v=appMap[pkg]; if(v==="off") return {off:true}; var s; if(!v) s={kb:"-",mode:defMode(pkg)}; else { var b=v.split("|"); s={kb:b[0]||"-",mode:b[1]||"auto"}; } if(s.kb==="-"&&!baseTargeted(pkg)) { s.off=true; } return s; }
  // No label (a host without getPackagesInfo, e.g. the a13e300 KSUWebUI): take the
  // letter from the app-specific LAST package segment, not the vendor segment, so
  // com.eltavine.duckdetector shows "D" (duckdetector) instead of "E" (eltavine).
  function avatarFor(pkg,lbl){ var src=lbl; if(!src){ var parts=String(pkg||"").split(".").filter(Boolean); src=parts.length?parts[parts.length-1]:pkg; } src=String(src).replace(/^[^A-Za-z0-9]+/,""); return (src.charAt(0)||"?").toUpperCase(); }
  function loadMap(){ return ksuExec("cat "+shq(MAPF)+" 2>/dev/null").then(function(r){ appMap={}; (r.stdout||"").split("\n").forEach(function(l){ if(!l) return; var i=l.indexOf("\t"); if(i<1) return; appMap[l.slice(0,i).trim()]=l.slice(i+1).trim(); }); }); }
  function saveMap(){ var body=""; Object.keys(appMap).sort().forEach(function(p){ if(appMap[p]) body+=p+"\t"+appMap[p]+"\n"; }); var add=""; pkgAdd.forEach(function(p){ add+=" && ( grep -qxF "+shq(p)+" "+shq(PKGS)+" 2>/dev/null || printf '%s\\n' "+shq(p)+" >> "+shq(PKGS)+" )"; }); pkgAdd=[]; deferBg("mkdir -p "+shq(AS)+add+" && printf %s "+shq(body)+" > "+shq(MAPF)+"; sh "+shq(MOD+"/build_target_txt.sh")+" "+shq(CFG+"/target.txt")); }
  function loadApps(){ return ksuExec("{ pm list packages -3; echo com.google.android.gms; echo com.google.android.gsf; echo com.android.vending; cat "+shq(PKGS)+" 2>/dev/null; } 2>/dev/null | sed 's/^package://' | sort -u").then(function(r){ apps=(r.stdout||"").split("\n").map(function(s){ return s.trim(); }).filter(Boolean); labels={};
    try{ if(typeof ksu!=="undefined"&&ksu.getPackagesInfo){ var info=JSON.parse(ksu.getPackagesInfo(JSON.stringify(apps))); (info||[]).forEach(function(x){ if(x&&x.packageName) labels[x.packageName]=x.appLabel||""; }); } }catch(e){}
    }); }
  // mode is shown by the tick colour (like Tricky-Addon), so the badge carries
  // only a non-default keybox name, never the mode.
  function appBadge(pkg){ var s=specOf(pkg); if(s.off||!s.kb||s.kb==="-") return ""; return '<span class="badge">'+esc(s.kb.replace(/\.xml$/i,""))+'</span>'; }
  function renderApps(){
    if(!appsList) return;
    var raw=((appq&&appq.value)||"").trim(), ql=raw.toLowerCase();
    var list=ql?apps.filter(function(p){ return p.toLowerCase().indexOf(ql)>=0 || (labels[p]||"").toLowerCase().indexOf(ql)>=0; }):apps;
    var html="";
    if(raw&&isPkg(raw)&&!apps.some(function(p){ return p.toLowerCase()===ql; })){
      html+='<div class="appitem" data-add="'+esc(raw)+'"><span class="appav">+</span><span class="an"><span class="n">'+esc(tr("pak_add","Add package"))+'</span><span class="p">'+esc(raw)+'</span></span></div>';
    }
    if(!list.length&&!html){ appsList.innerHTML='<div class="card"><div class="empty" style="display:block">'+esc(tr("t_no_apps","No apps"))+'</div></div>'; return; }
    list.forEach(function(p){ var s=specOf(p); var lbl=labels[p]||p; var cls="appitem"; if(!s.off){ cls+=" on"; if(s.mode==="gen") cls+=" gen"; else if(s.mode==="hack") cls+=" hack"; }
      html+='<div class="'+cls+'" data-pkg="'+esc(p)+'">'+avatarHtml(p)+'<span class="an"><span class="n">'+esc(lbl)+'</span><span class="p">'+esc(p)+'</span></span>'+appBadge(p)+'<span class="cb">'+CHK2+'</span></div>';
    });
    appsList.innerHTML='<div class="card">'+html+'</div>';
  }
  function appsOpen(){ openM(appsModal); if(appq) appq.value=""; if(appsList) appsList.innerHTML='<div class="card"><div class="empty" style="display:block">…</div></div>';
    Promise.all([loadMap(),loadApps(),loadPkgs()]).then(function(){ renderApps(); }); }
  function toggleTick(pkg){ if(!specOf(pkg).off){ appMap[pkg]="off"; } else { if(appMap[pkg]==="off") delete appMap[pkg]; if(!autoOn()) ensurePkg(pkg); } renderApps(); saveMap(); }
  function addCustomPkg(pkg){ pkg=(pkg||"").trim(); if(!isPkg(pkg)){ toast(tr("pak_add_bad","Enter a valid package name"),3000); return; }
    ksuExec("mkdir -p "+shq(AS)+" && ( grep -qxF "+shq(pkg)+" "+shq(PKGS)+" 2>/dev/null || printf '%s\\n' "+shq(pkg)+" >> "+shq(PKGS)+" )");
    if(!apps.some(function(p){ return p.toLowerCase()===pkg.toLowerCase(); })){ apps.push(pkg); apps.sort(); }
    delete appMap[pkg]; if(appq) appq.value=""; renderApps(); saveMap(); toast("+ "+pkg,2500); }
  var targetRow=document.getElementById("targetRow"); if(targetRow) targetRow.addEventListener("click",appsOpen);
  var appsClose=document.getElementById("appsClose"); if(appsClose) appsClose.addEventListener("click",function(){ if(menu) menu.hidden=true; closeM(appsModal); });
  if(appq) appq.addEventListener("input",renderApps);
  // tap = toggle tick; long-press = per-app config. click is the reliable tap
  // event on every WebUI host (the basic KSU host predates Pointer Events).
  var lpTimer=null, downPkg=null, dX=0, dY=0, lpFired=false, SLOP=12;
  function pkgOfEl(t){ var it=t&&t.closest?t.closest(".appitem"):null; return it?it.getAttribute("data-pkg"):null; }
  if(appsList){
    appsList.addEventListener("pointerdown",function(e){ lpFired=false; downPkg=pkgOfEl(e.target); if(!downPkg) return; dX=e.clientX; dY=e.clientY; lpTimer=setTimeout(function(){ lpTimer=null; lpFired=true; openCfg(downPkg); },420); });
    appsList.addEventListener("pointermove",function(e){ if(!lpTimer) return; if(Math.abs(e.clientX-dX)>SLOP||Math.abs(e.clientY-dY)>SLOP){ clearTimeout(lpTimer); lpTimer=null; } });
    appsList.addEventListener("pointercancel",function(){ if(lpTimer){ clearTimeout(lpTimer); lpTimer=null; } });
    appsList.addEventListener("pointerup",function(){ if(lpTimer){ clearTimeout(lpTimer); lpTimer=null; } });
    appsList.addEventListener("click",function(e){ var add=e.target.closest(".appitem[data-add]"); if(add){ addCustomPkg(add.getAttribute("data-add")); return; } if(lpFired) return; var pkg=pkgOfEl(e.target); if(pkg) toggleTick(pkg); });
  }
  // kebab: security patch / select all / deselect unnecessary / add package
  var kebab=document.getElementById("kebab"); if(kebab) kebab.addEventListener("click",function(e){ e.stopPropagation(); if(menu) menu.hidden=!menu.hidden; });
  document.addEventListener("click",function(e){ if(menu&&!menu.hidden&&!e.target.closest("#appsMenu")&&!e.target.closest("#kebab")) menu.hidden=true; });
  if(menu) qa("button",menu).forEach(function(b){ b.addEventListener("click",function(){ menu.hidden=true; var m=b.dataset.m;
    if(m==="all"){ apps.forEach(function(p){ if(appMap[p]==="off") delete appMap[p]; if(!autoOn()) ensurePkg(p); }); renderApps(); saveMap(); toast(tr("pak_selall_done","All apps selected"),2000); }
    else if(m==="unnec"){ var n=0; apps.forEach(function(p){ if(EXCLUDE[p]&&!FORCED[p]&&appMap[p]!=="off"){ appMap[p]="off"; n++; } }); renderApps(); saveMap(); toast(tr("pak_unnec_done","Deselected unnecessary")+(n?" ("+n+")":""),2500); }
    else if(m==="add"){ if(pkgInput) pkgInput.value=""; openM(pkgModal); setTimeout(function(){ if(pkgInput) pkgInput.focus(); },80); }
  }); });

  // ---- per-app config dialog (mode + keybox) ----
  var cfgModal=document.getElementById("cfgModal"),cfgModes=document.getElementById("cfgModes"),cfgKbName=document.getElementById("cfgKbName");
  var cfgPkg=null,cfgMode="auto",cfgKb="-";
  function cfgSetMode(m){ cfgMode=m; if(cfgModes) qa(".appitem",cfgModes).forEach(function(x){ var on=x.dataset.m===m; x.classList.toggle("on",on); x.classList.toggle("gen",on&&x.dataset.m==="gen"); x.classList.toggle("hack",on&&x.dataset.m==="hack"); }); }
  function cfgUpdKb(){ if(cfgKbName) cfgKbName.textContent=(cfgKb==="-")?tr("cfg_default","Default"):cfgKb.replace(/\.xml$/i,""); }
  function openCfg(pkg){ cfgPkg=pkg; var s=specOf(pkg); cfgMode=s.off?"auto":(s.mode||"auto"); cfgKb=(s.off||!s.kb)?"-":s.kb;
    document.getElementById("cfgName").textContent=labels[pkg]||pkg; document.getElementById("cfgPkg").textContent=pkg;
    cfgSetMode(cfgMode); cfgUpdKb(); openM(cfgModal); }
  if(cfgModes) qa(".appitem",cfgModes).forEach(function(x){ x.addEventListener("click",function(){ cfgSetMode(x.dataset.m); }); });
  document.getElementById("cfgClose").addEventListener("click",function(){ closeM(cfgModal); });
  cfgModal.addEventListener("click",function(e){ if(e.target===cfgModal) closeM(cfgModal); });
  document.getElementById("cfgApply").addEventListener("click",function(){ var spec=(cfgKb==="-"&&cfgMode===defMode(cfgPkg))?null:(cfgKb+"|"+cfgMode); if(spec) appMap[cfgPkg]=spec; else delete appMap[cfgPkg]; if(!autoOn()&&cfgKb==="-") ensurePkg(cfgPkg); closeM(cfgModal); renderApps(); saveMap(); });
  document.getElementById("cfgKbRow").addEventListener("click",function(){ openKbp(); });

  // ---- keybox picker (within per-app config) ----
  var kbpModal=document.getElementById("kbpModal"),kbpList=document.getElementById("kbpList"),kbpSel="-",kbpFiles=[];
  function availKeyboxes(){ return ksuExec("ls -1 "+shq(CFG)+" 2>/dev/null | grep -i '\\.xml$'").then(function(r){ return (r.stdout||"").split("\n").map(function(s){ return s.trim(); }).filter(function(f){ return f&&f.toLowerCase()!=="keybox.xml"; }); }); }
  function kbpRow(v,t,sub){ var sel=kbpSel===v; return '<div class="appitem'+(sel?" on":"")+'" data-v="'+esc(v)+'"><span class="appav"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3"/><path d="m17 6 2 2"/><path d="m14.5 8.5 2 2"/></svg></span><span class="an"><span class="n">'+esc(t)+'</span>'+(sub?'<span class="p">'+esc(sub)+'</span>':'')+'</span><span class="cb">'+CHK2+'</span></div>'; }
  function renderKbp(){ var html=kbpRow("-",tr("pak_default","Default keybox"),"keybox.xml"); kbpFiles.forEach(function(f){ html+=kbpRow(f,f.replace(/\.xml$/i,""),f); });
    html+='<div class="appitem" data-v="__import"><span class="appav">+</span><span class="an"><span class="n">'+esc(tr("pak_import","Import keybox file…"))+'</span></span></div>';
    kbpList.innerHTML='<div class="card">'+html+'</div>'; }
  function openKbp(){ kbpSel=cfgKb; availKeyboxes().then(function(f){ kbpFiles=f; renderKbp(); openM(kbpModal); }); }
  document.getElementById("kbpClose").addEventListener("click",function(){ closeM(kbpModal); });
  document.getElementById("kbpCancel").addEventListener("click",function(){ closeM(kbpModal); });
  document.getElementById("kbpOk").addEventListener("click",function(){ cfgKb=kbpSel; cfgUpdKb(); closeM(kbpModal); });
  kbpModal.addEventListener("click",function(e){ if(e.target===kbpModal) closeM(kbpModal); });
  kbpList.addEventListener("click",function(e){ var it=e.target.closest(".appitem"); if(!it) return; var v=it.getAttribute("data-v");
    if(v==="__import"){ fmImportCb=function(fn){ availKeyboxes().then(function(f){ kbpFiles=f; kbpSel=fn; renderKbp(); }); }; fmOpen("import"); return; }
    kbpSel=v; renderKbp(); });

  // ---- keybox library (global choose, TrickyAddon-style) ----
  var kblibModal=document.getElementById("kblibModal"),kblibList=document.getElementById("kblibList");
  var KB_TRASH='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>';
  var KB_ICON='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3"/><path d="m17 6 2 2"/><path d="m14.5 8.5 2 2"/></svg>';
  function kbDate(sec){ var n=parseInt(sec,10); if(!n) return ""; try{ return new Date(n*1000).toLocaleDateString(); }catch(e){ return ""; } }
  function kbSize(n){ n=parseInt(n,10); if(!n) return ""; return n>=1024?((n/1024).toFixed(1)+" KB"):(n+" B"); }
  function kbLibRow(v,t,sub,active,del){ return '<div class="appitem'+(active?" on":"")+'" data-v="'+esc(v)+'"><span class="appav">'+KB_ICON+'</span><span class="an"><span class="n">'+esc(t)+'</span>'+(sub?'<span class="p">'+esc(sub)+'</span>':'')+'</span>'+(del?'<button class="rowdel" data-del="'+esc(del)+'">'+KB_TRASH+'</button>':'<span class="cb">'+CHK2+'</span>')+'</div>'; }
  function kbLibActivate(srcPath,dispName){
    ksuExec("cp -f "+shq(KEYBOX)+" "+shq(KEYBOX+".bak")+" 2>/dev/null; cp -f "+shq(srcPath)+" "+shq(KEYBOX)+" && chmod 600 "+shq(KEYBOX)+" && sh "+shq(STORE)+" set custom_keybox 1 && sh "+shq(STORE)+" state-set keybox_name "+shq(dispName)).then(function(r){
      if(r.errno===0){ deferBg('. "'+MOD+'/attest.sh" 2>/dev/null; command -v teesim_gen_config >/dev/null 2>&1 && teesim_gen_config');
        var h=q('#ckPick .txt .h'),s=q('#ckPick .txt .s'); if(h)h.textContent=String(dispName).replace(/\.xml$/i,""); if(s)s.textContent=tr("ck_selk","Selected keybox");
        if(ckDel)ckDel.hidden=false; var sw=document.getElementById("ckSw"); if(sw)sw.checked=true; var cp=document.getElementById("ckPick"); if(cp)cp.classList.add("reveal"); setAutoKbDisabled(true); if(__lastS){ __lastS.custom_keybox="1"; __lastS.kb="1|"; __lastS.keybox_name=String(dispName); paintKbMini(__lastS); paintMfrUI(__lastS,__lastDoc); } ckRefresh(); fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); closeM(kblibModal); toast(tr("t_kb_selected","Keybox selected:")+" "+dispName,3000); }
      else toast(tr("kb_lib_fail","Apply failed"),3000);
    });
  }
  function openKblib(){
    var cmd='printf "@name=%s\\n" "$(sed -n \'s/^keybox_name=//p\' "'+AS+'/state" 2>/dev/null | head -1)"; '
      +'for f in "'+CFG+'"/*.xml; do [ -s "$f" ] && printf \'%s|%s|%s\\n\' "${f##*/}" "$(stat -c %s "$f" 2>/dev/null)" "$(stat -c %Y "$f" 2>/dev/null)"; done; '
      +'f="'+CFG+'/keybox.xml.bak"; [ -s "$f" ] && printf \'keybox.xml.bak|%s|%s\\n\' "$(stat -c %s "$f" 2>/dev/null)" "$(stat -c %Y "$f" 2>/dev/null)"';
    ksuExec(cmd).then(function(r){
      var name="",rows=[];
      (r.stdout||"").split("\n").forEach(function(l){ l=l.trim(); if(!l) return; if(l.indexOf("@name=")===0){ name=l.slice(6); return; } var p=l.split("|"); if(p.length>=3) rows.push(p); });
      var html=kbpRow("__auto",tr("kb_lib_auto","Automatic"),tr("kb_lib_auto_s","Fetch from mirror hourly"));
      html+=kbpRow("__repo",tr("kb_repo_t","Keybox Repo"),tr("kb_repo_s","Browse community keyboxes"));
      html+=kbpRow("__kbhub",tr("kbhub_t","Keybox Hub"),tr("kbhub_s","Strong keyboxes from keybox.hzzmonet.io.vn"));
      rows.forEach(function(p){ var fn=p[0],sub=[kbSize(p[1]),kbDate(p[2])].filter(Boolean).join(" · ");
        if(fn==="keybox.xml") html+=kbLibRow(fn,(name||fn).replace(/\.xml$/i,""),(tr("kb_lib_active","Active")+(sub?(" · "+sub):"")),true,null);
        else if(fn==="keybox.xml.bak") html+=kbLibRow(fn,tr("kb_lib_backup","Backup"),sub,false,null);
        else html+=kbLibRow(fn,/^repo_\d+\.xml$/.test(fn)?"keybox.xml":fn.replace(/\.xml$/i,""),sub,false,fn); });
      if(!rows.length) html+='<div class="beta-loading">'+esc(tr("kb_lib_empty","No keybox files found"))+'</div>';
      kblibList.innerHTML='<div class="card">'+html+'</div>';
      renderKbEntries();
      openM(kblibModal);
    });
  }
  var kblibClose=document.getElementById("kblibClose"); if(kblibClose) kblibClose.addEventListener("click",function(){ closeM(kblibModal); });
  var kblibDone=document.getElementById("kblibDone"); if(kblibDone) kblibDone.addEventListener("click",function(){ closeM(kblibModal); });
  if(kblibModal) kblibModal.addEventListener("click",function(e){ if(e.target===kblibModal) closeM(kblibModal); });
  if(kblibList) kblibList.addEventListener("click",function(e){
    var del=e.target&&e.target.closest?e.target.closest("[data-del]"):null;
    if(del){ var fn=del.getAttribute("data-del"); e.stopPropagation();
      deferBg('rm -f '+shq(CFG+"/"+fn)+'; grep -vxF '+shq(fn)+' "'+AS+'/imported" > "'+AS+'/imported.tmp" 2>/dev/null || : > "'+AS+'/imported.tmp"; mv -f "'+AS+'/imported.tmp" "'+AS+'/imported" 2>/dev/null');
      toast(tr("t_kb_deleted","Keybox deleted"),2500); setTimeout(openKblib,600); return; }
    var it=e.target&&e.target.closest?e.target.closest(".appitem"):null; if(!it) return; var v=it.getAttribute("data-v");
    if(v==="__repo"){ closeM(kblibModal); openKbRepo(); return; }
    if(v==="__kbhub"){ closeM(kblibModal); kbHubOpen(); return; }
    if(v==="__auto"){ deferBg('sh '+shq(STORE)+' set custom_keybox 0; sh '+shq(STORE)+' state-del keybox_name; rm -f '+shq(KEYBOX)+'; sh "'+MOD+'/keybox_fetch.sh" >/dev/null 2>&1; . "'+MOD+'/attest.sh" 2>/dev/null; command -v teesim_gen_config >/dev/null 2>&1 && teesim_gen_config');
      var sw=document.getElementById("ckSw"); if(sw)sw.checked=false; var cp=document.getElementById("ckPick"); if(cp)cp.classList.remove("reveal"); setAutoKbDisabled(false); if(ckDel)ckDel.hidden=true; if(__lastS){ __lastS.custom_keybox="0"; __lastS.kb="0|"; __lastS.keybox_name=""; paintKbMini(__lastS); paintMfrUI(__lastS,__lastDoc); } closeM(kblibModal); ckRefresh(); setTimeout(function(){ fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); },8000); toast(tr("t_back_kb","Back to automatic keybox"),3000); return; }
    if(v==="keybox.xml") return;
    kbLibActivate(CFG+"/"+v, v==="keybox.xml.bak"?"backup":v);
  });

  // ---- keybox repo (kowx712) + custom sources (TrickyAddon-style) ----
  var KB_REPO="https://keybox.kowx712.cc", kbRepoFrame=null, kbRepoTimer=null, kbRepoInit=false;
  function kbRepoMsg(e){ if(e.origin!==KB_REPO) return; var t=e.data||{};
    if(t.type==="handshake_ack"){ if(kbRepoTimer){ clearInterval(kbRepoTimer); kbRepoTimer=null; } var l=document.getElementById("kbRepoLoading"); if(l) l.style.display="none"; }
    else if(t.type==="download"){ closeKbRepo(); kbRepoApply(t.url); }
    else if(t.type==="error"){ closeKbRepo(); toast(tr("kb_repo_err","Repo error")+(t.identity?(": "+t.identity):""),3500); } }
  function kbRepoApply(url){ if(!url||!/^https:\/\//.test(String(url))) return;
    fetch(url).then(function(r){ if(!r.ok) throw 0; return r.text(); }).then(function(txt){ txt=(txt||"").trim(); if(!txt||!/Keybox|AndroidAttestation/.test(txt)) throw 0;
      var b64=b64utf8(txt); if(!b64) throw 0;
      var tmp="/data/local/tmp/kb_repo_dl.xml";
      ksuExec("printf '%s' "+shq(b64)+" | base64 -d > "+shq(tmp)+" 2>/dev/null && chmod 644 "+shq(tmp)).then(function(r){ if(r.errno===0) kbLibActivate(tmp,"keybox.xml"); else toast(tr("kb_repo_err","Repo error"),3500); });
    }).catch(function(){ toast(tr("kb_repo_err","Repo error"),3500); }); }
  function openKbRepo(){ var ov=document.getElementById("kbRepoOverlay"),host=document.getElementById("kbRepoHost"),load=document.getElementById("kbRepoLoading"); if(!ov||!host) return;
    if(!kbRepoInit){ kbRepoInit=true; window.addEventListener("message",kbRepoMsg); }
    if(!kbRepoFrame){ kbRepoFrame=document.createElement("iframe"); kbRepoFrame.setAttribute("allow","clipboard-read; clipboard-write"); kbRepoFrame.style.cssText="width:100%;height:100%;border:0"; kbRepoFrame.addEventListener("load",function(){ if(kbRepoTimer)clearInterval(kbRepoTimer); kbRepoFrame.contentWindow.postMessage({type:"handshake"},KB_REPO); kbRepoTimer=setInterval(function(){ kbRepoFrame.contentWindow.postMessage({type:"handshake"},KB_REPO); },500); }); host.appendChild(kbRepoFrame); }
    if(load) load.style.display="";
    kbRepoFrame.src=KB_REPO+"/"+(CUR_LANG||"en");
    ov.style.display="flex"; }
  function closeKbRepo(){ var ov=document.getElementById("kbRepoOverlay"); if(!ov) return; ov.style.display="none"; if(kbRepoTimer){ clearInterval(kbRepoTimer); kbRepoTimer=null; } }
  var kbRepoCloseBtn=document.getElementById("kbRepoClose"); if(kbRepoCloseBtn) kbRepoCloseBtn.addEventListener("click",function(){ closeKbRepo(); });
  var KB_ENT_KEY="as_kb_entries";
  var KB_OBF_SRC="1dgWnocayqxU3r6vA5lCIPYfHmkV08b4tz+KMsp2NQ9LRXihODwSj7BEFJ/ZuGTe",KB_OBF_DST="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var KB_ENT_DEF=[{name:"Addon (.extra)",url:"https://raw.githubusercontent.com/KOWX712/Tricky-Addon-Update-Target-List/keybox/.extra",fmt:"xxd"}];
  function kbEntries(){ try{ var e=JSON.parse(localStorage.getItem(KB_ENT_KEY)||"null"); if(!Array.isArray(e)) throw 0; return e; }catch(x){ try{localStorage.setItem(KB_ENT_KEY,JSON.stringify(KB_ENT_DEF));}catch(y){} return KB_ENT_DEF.slice(); } }
  function kbEntriesSave(a){ try{localStorage.setItem(KB_ENT_KEY,JSON.stringify(a));}catch(x){} }
  function renderKbEntries(){ var host=document.getElementById("kbEntries"); if(!host) return;
    var list=kbEntries(), html=""; list.forEach(function(en,i){ html+='<div class="appitem" data-ei="'+i+'"><span class="appav">'+KB_ICON+'</span><span class="an"><span class="n">'+esc(en.name)+'</span><span class="p">'+esc(en.url)+'</span></span><button class="rowdel" data-edel="'+i+'">'+KB_TRASH+'</button></div>'; });
    host.innerHTML=html?('<div class="card">'+html+'</div>'):'<div class="beta-loading">'+esc(tr("kb_ent_empty","No custom sources"))+'</div>';
    var srcBtn=document.getElementById("kbEntSrc"); if(srcBtn) srcBtn.style.display=list.length?"":"none"; }
  function kbEntryFilename(en){
    var fn=String((en&&en.name)||"source").replace(/[^A-Za-z0-9._-]/g,"_");
    if(!fn) fn="source";
    if(!/\.xml$/i.test(fn)) fn+=".xml";
    if(fn.toLowerCase()==="keybox.xml") fn="imported_"+fn;
    return fn;
  }
  function kbFetchRawCmd(url,raw){
    return 'A=$(ls "'+MOD+'/bin/"*/asfetch 2>/dev/null | head -1); B=""; for b in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do [ -x "$b" ] && { B="$b"; break; }; done; '
      +'rm -f "'+raw+'"; '
      +'if [ -n "$A" ]; then "$A" -T 25 -o "'+raw+'" '+shq(url)+' 2>/dev/null; fi; '
      +'if [ ! -s "'+raw+'" ] && [ -n "$B" ]; then "$B" wget -q -T 25 -O "'+raw+'" '+shq(url)+' 2>/dev/null; fi; '
      +'if [ ! -s "'+raw+'" ]; then curl -fsSL --max-time 30 -o "'+raw+'" '+shq(url)+' 2>/dev/null; fi; ';
  }
  function kbEntryDecodeCmd(en, raw, out){
    var dl=kbFetchRawCmd(en.url,raw);
    var dec=': > "'+out+'"; if grep -qi "<AndroidAttestation" "'+raw+'" 2>/dev/null; then cp -f "'+raw+'" "'+out+'"; fi; ';
    if(en.fmt==="xxd") dec+='if [ ! -s "'+out+'" ]; then X=$(command -v xxd 2>/dev/null); [ -z "$X" ] && X="$B xxd"; $X -r -p "'+raw+'" 2>/dev/null | base64 -d > "'+out+'" 2>/dev/null; if ! grep -qi "<AndroidAttestation" "'+out+'" 2>/dev/null; then : > "'+out+'"; fi; fi; ';
    dec+='if [ ! -s "'+out+'" ]; then base64 -d "'+raw+'" > "'+out+'" 2>/dev/null; fi; ';
    dec+='if ! grep -qi "<AndroidAttestation" "'+out+'" 2>/dev/null; then tr -d \'[:space:]\' < "'+raw+'" 2>/dev/null | tr \''+KB_OBF_SRC+'\' \''+KB_OBF_DST+'\' | base64 -d > "'+out+'" 2>/dev/null; if ! grep -qi "<AndroidAttestation" "'+out+'" 2>/dev/null; then : > "'+out+'"; fi; fi; ';
    return dl+dec+'if ! grep -qi "<AndroidAttestation" "'+out+'"; then echo DL_BAD; exit 1; fi; ';
  }
  function kbEntryApply(en,dispName){
    if(!en||!/^https:\/\//.test(String(en.url||""))){ toast(tr("kb_ent_bad","Name and https URL required"),3500); return; }
    var fn=kbEntryFilename(en);
    var raw="/data/local/tmp/as_kb_raw", out="/data/local/tmp/as_kb_out";
    var cmd=kbEntryDecodeCmd(en,raw,out)+'cp -f '+shq(out)+' '+shq(CFG+"/"+fn)+' && chmod 600 '+shq(CFG+"/"+fn)+' && ( grep -qxF '+shq(fn)+' '+shq(AS+"/imported")+' 2>/dev/null || printf \'%s\\n\' '+shq(fn)+' >> '+shq(AS+"/imported")+' ) && echo DL_OK';
    toast(tr("t_applying","Applying")+" "+(dispName||en.name)+"…",4000);
    ksuExec(cmd).then(function(r){ if((r.stdout||"").indexOf("DL_OK")>=0){ kbLibActivate(CFG+"/"+fn,dispName||fn); } else toast(tr("kb_ent_fail","Download/apply failed"),3500); });
  }
  function kbEntToggleForm(show){ var f=document.getElementById("kbEntForm"); if(f) f.style.display=show?"":"none"; }
  var kbEntAddBtn=document.getElementById("kbEntAdd"); if(kbEntAddBtn) kbEntAddBtn.addEventListener("click",function(){ kbEntToggleForm(true); var n=document.getElementById("kbEntName"); if(n) n.focus(); });
  var kbEntSrcBtn=document.getElementById("kbEntSrc"); if(kbEntSrcBtn) kbEntSrcBtn.addEventListener("click",function(){ closeM(kblibModal); kbSrcOpen(); });
  var kbEntCancelBtn=document.getElementById("kbEntCancel"); if(kbEntCancelBtn) kbEntCancelBtn.addEventListener("click",function(){ kbEntToggleForm(false); });
  var kbEntSaveBtn=document.getElementById("kbEntSave"); if(kbEntSaveBtn) kbEntSaveBtn.addEventListener("click",function(){
    var nm=(document.getElementById("kbEntName").value||"").trim(), url=(document.getElementById("kbEntUrl").value||"").trim(), fmt=document.getElementById("kbEntFmt").value;
    if(!nm||!/^https:\/\//.test(url)){ toast(tr("kb_ent_bad","Name and https URL required"),3500); return; }
    var a=kbEntries(), idx=-1; a.forEach(function(e,i){ if(e.name===nm) idx=i; });
    var en={name:nm,url:url,fmt:fmt==="xxd"?"xxd":"plain"}; if(idx>=0) a[idx]=en; else a.push(en);
    kbEntriesSave(a); kbEntToggleForm(false); renderKbEntries(); toast(tr("kb_ent_saved","Source saved"),2500); });
  var kbEntExportBtn=document.getElementById("kbEntExport"); if(kbEntExportBtn) kbEntExportBtn.addEventListener("click",function(){
    var e=kbEntries(); if(!e.length){ toast(tr("kb_ent_exp_empty","No custom sources to export"),3000); return; }
    var d=new Date(), nm="alwaysstrong_keybox_sources_"+d.getFullYear()+String(d.getMonth()+1).padStart(2,"0")+String(d.getDate()).padStart(2,"0")+".json";
    var txt=JSON.stringify({metadata:"alwaysstrong_custom_keybox_config",version:1,entries:e},null,2);
    var path="/storage/emulated/0/Download/"+nm;
    var b64=b64utf8(txt); if(!b64){ toast(tr("kb_ent_exp_err","Export failed"),3500); return; }
    ksuExec("printf '%s' "+shq(b64)+" | base64 -d > "+shq(path)+" 2>/dev/null").then(function(r){ toast(r.errno===0?(tr("kb_ent_exp_ok","Exported:")+" "+nm):tr("kb_ent_exp_err","Export failed"),3500); }); });
  var kbEntImportBtn=document.getElementById("kbEntImport"); if(kbEntImportBtn) kbEntImportBtn.addEventListener("click",function(){ closeM(kblibModal); fmOpen("kbjson"); });
  var kbEntriesHost=document.getElementById("kbEntries");
  if(kbEntriesHost) kbEntriesHost.addEventListener("click",function(e){
    var del=e.target&&e.target.closest?e.target.closest("[data-edel]"):null;
    if(del){ var a=kbEntries(); a.splice(parseInt(del.getAttribute("data-edel"),10),1); kbEntriesSave(a); renderKbEntries(); toast(tr("t_kb_deleted","Keybox deleted"),2500); return; }
    var it=e.target&&e.target.closest?e.target.closest(".appitem"):null; if(it){ var idx=parseInt(it.getAttribute("data-ei"),10); closeM(kblibModal); kbSrcOpen(idx); }
  });

  var kbSrcOverlay=document.getElementById("kbSrcOverlay"),kbSrcBody=document.getElementById("kbSrcBody"),kbSrcSub=document.getElementById("kbSrcSub");
  var kbSrcItems=[],kbSrcToken=0,kbSrcSeq=0,kbSrcScope=null;
  function kbSrcVerdict(m){
    m=m||{};
    if(m.kb_invalid==="1"||m.kb_valid==="0") return {cls:"bad",label:tr("kbsrc_invalid","Invalid"),note:m.kb_invalid_reason||""};
    if(m.kb_revoked==="1") return {cls:"bad",label:tr("kbsrc_revoked","Revoked"),note:tr("kbsrc_revoked_n","Reported as revoked")};
    if(m.kb_expired==="1") return {cls:"bad",label:tr("kbsrc_expired","Expired"),note:tr("kbsrc_expired_n","Certificate expired")};
    if(m.kb_approved==="0") return {cls:"bad",label:tr("kbsrc_unapproved","Not approved"),note:""};
    if(m.kb_valid!=="1") return {cls:"warn",label:tr("kbsrc_unchecked","Unverified"),note:""};
    if(m.kb_approved==="unknown") return {cls:"warn",label:tr("kbsrc_valid","Valid"),note:tr("kbsrc_unknown_n","Approval status unknown")};
    return {cls:"ok",label:tr("kbsrc_valid","Valid"),note:""};
  }
  function kbSrcRow(k,v){ return '<div class="kbSrcRow"><span>'+esc(k)+'</span><b>'+esc(v)+'</b></div>'; }
  function kbSrcCard(it,i){
    var en=it.entry||{},h='<div class="kbSrcCard" data-kbs="'+i+'">';
    h+='<div class="kbSrcTop"><div class="kbSrcName">'+esc(en.name||"")+'</div>';
    if(it.state==="loading") h+='<span class="badge warn">'+esc(tr("kbsrc_checking","Checking…"))+'</span>';
    else if(it.state==="error") h+='<span class="badge bad">'+esc(tr("kbsrc_error","Error"))+'</span>';
    else { var v=kbSrcVerdict(it.m); h+='<span class="badge'+(v.cls==="ok"?"":" "+v.cls)+'">'+esc(v.label)+'</span>'; }
    h+='</div><div class="kbSrcUrl">'+esc(en.url||"")+'</div>';
    var foot="";
    if(it.state==="loading") h+='<div class="beta-loading"><span class="spin"></span><span>'+esc(tr("kbsrc_fetching","Fetching keybox…"))+'</span></div>';
    else if(it.state==="error"){
      h+='<div class="kbSrcRows">'+kbSrcRow(tr("kbsrc_status","Status"),it.err||tr("kb_ent_fail","Download failed"))+'</div>';
      foot='<button class="pill" data-kbs-retry="'+i+'">'+esc(tr("kbsrc_retry","Retry"))+'</button>';
    } else {
      var m=it.m||{},v2=kbSrcVerdict(m);
      var exp=/^\d{4}-\d{2}-\d{2}/.test(m.kb_expires_at||"")?m.kb_expires_at:(/^\d{4}-\d{2}-\d{2}$/.test(m.kb_expires||"")?m.kb_expires:"—");
      h+='<div class="kbSrcRows">'+kbSrcRow(tr("kbsrc_devid","Device ID"),m.kb_device_id||"—")+kbSrcRow(tr("kbsrc_expires","Expires"),exp)+kbSrcRow(tr("kbsrc_algo","Algorithm"),m.kb_algo||"—")+(v2.note?kbSrcRow(tr("kbsrc_details","Details"),v2.note):"")+'</div>';
      if(m.kb_valid!=="0"&&m.kb_invalid!=="1") foot='<button class="pill solid" data-kbs-apply="'+i+'">'+esc(tr("pak_apply","Apply"))+'</button>';
    }
    if(foot) h+='<div class="kbSrcFoot">'+foot+'</div>';
    return h+'</div>';
  }
  function renderKbSrc(){
    if(!kbSrcBody) return;
    var sc=kbSrcBody.scrollTop;
    if(!kbSrcItems.length){
      kbSrcBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading">'+esc(tr("kb_ent_empty","No custom sources"))+'</div><p class="sd" style="text-align:center;margin:0 14px 14px">'+esc(tr("kbsrc_empty_hint","Add a custom source in Keybox library first."))+'</p></div>';
    } else {
      var h="";
      kbSrcItems.forEach(function(it,i){ h+=kbSrcCard(it,i); });
      kbSrcBody.innerHTML='<div class="kbSrcGrid">'+h+'</div>';
    }
    kbSrcBody.scrollTop=sc;
  }
  function kbSrcSummary(){
    if(!kbSrcSub) return;
    var ok=0;
    kbSrcItems.forEach(function(it){ if(it.state==="done"&&it.m&&it.m.kb_valid!=="0"&&it.m.kb_invalid!=="1") ok++; });
    kbSrcSub.textContent=ok+"/"+kbSrcItems.length+" "+tr("kbsrc_valid_n","valid");
  }
  function kbSrcInspectAt(i){
    var it=kbSrcItems[i];
    if(!it) return Promise.resolve();
    it.state="loading"; it.err=""; it.m={}; renderKbSrc();
    var sid=++kbSrcSeq,base="/data/local/tmp/as_kbsrc",raw=base+"/raw_"+sid,out=base+"/src_"+sid+".xml";
    var cmd='mkdir -p '+shq(base)+' 2>/dev/null; '+kbEntryDecodeCmd(it.entry,raw,out)+'echo DL_OK';
    return ksuExec(cmd).then(function(r){
      var so=r.stdout||"";
      if(so.indexOf("DL_OK")<0){
        it.state="error";
        it.err=(so.indexOf("DL_BAD")>=0)?tr("kbsrc_bad","Not a valid keybox"):tr("kbsrc_dl_fail","Download failed");
        renderKbSrc(); return;
      }
      return ksuExec('sh '+shq(MOD+"/doctor.sh")+' inspect '+shq(out)+' 2>/dev/null; rm -f '+shq(raw)+' '+shq(out)).then(function(r2){
        var m={};
        (r2.stdout||"").split("\n").forEach(function(l){ var p=l.indexOf("="); if(p>0) m[l.slice(0,p).trim()]=l.slice(p+1).trim(); });
        if(!m.kb_valid){ it.state="error"; it.err=tr("kbsrc_inspect_fail","Inspection failed"); it.m={}; }
        else { it.state="done"; it.m=m; }
        renderKbSrc();
      });
    }).catch(function(){ it.state="error"; it.err=tr("kbsrc_inspect_fail","Inspection failed"); it.m={}; renderKbSrc(); });
  }
  function kbSrcRunAll(entries){
    var token=++kbSrcToken;
    kbSrcItems=(entries||[]).map(function(en){ return {entry:en,state:"loading",m:{},err:""}; });
    renderKbSrc();
    if(!kbSrcItems.length){ if(kbSrcSub) kbSrcSub.textContent=tr("kb_ent_empty","No custom sources"); return; }
    var done=0,total=kbSrcItems.length;
    function progress(){ if(token===kbSrcToken&&kbSrcSub) kbSrcSub.textContent=tr("kbsrc_inspecting","Inspecting")+" "+done+"/"+total+"…"; }
    progress();
    var chain=Promise.resolve();
    kbSrcItems.forEach(function(en,i){
      chain=chain.then(function(){
        if(token!==kbSrcToken) return;
        return kbSrcInspectAt(i).then(function(){ if(token!==kbSrcToken) return; done++; progress(); });
      });
    });
    chain.then(function(){ if(token!==kbSrcToken) return; kbSrcSummary(); });
  }
  function kbSrcOpen(onlyIdx){
    if(!kbSrcOverlay) return;
    var all=kbEntries(), entries=all;
    if(typeof onlyIdx==="number"&&all[onlyIdx]) entries=[all[onlyIdx]];
    kbSrcScope=entries.slice();
    kbSrcOverlay.style.display="flex";
    if(kbSrcSub) kbSrcSub.textContent=tr("kbsrc_s","Keyboxes from custom sources");
    kbSrcRunAll(entries);
  }
  function kbSrcClose(){ kbSrcToken++; if(kbSrcOverlay) kbSrcOverlay.style.display="none"; }
  function kbSrcRetry(i){
    if(!kbSrcItems[i]) return;
    if(kbSrcSub) kbSrcSub.textContent=tr("kbsrc_inspecting","Inspecting")+" 1/1…";
    kbSrcInspectAt(i).then(kbSrcSummary);
  }
  var kbSrcBackBtn=document.getElementById("kbSrcBack"); if(kbSrcBackBtn) kbSrcBackBtn.addEventListener("click",kbSrcClose);
  var kbSrcRefreshBtn=document.getElementById("kbSrcRefresh"); if(kbSrcRefreshBtn) kbSrcRefreshBtn.addEventListener("click",function(){ kbSrcRunAll(kbSrcScope&&kbSrcScope.length?kbSrcScope:kbEntries()); });
  if(kbSrcBody) kbSrcBody.addEventListener("click",function(e){
    var ap=e.target&&e.target.closest?e.target.closest("[data-kbs-apply]"):null;
    if(ap){ var i=parseInt(ap.getAttribute("data-kbs-apply"),10),it=kbSrcItems[i]; if(it&&it.entry){ kbSrcClose(); kbEntryApply(it.entry); } return; }
    var rt=e.target&&e.target.closest?e.target.closest("[data-kbs-retry]"):null;
    if(rt) kbSrcRetry(parseInt(rt.getAttribute("data-kbs-retry"),10));
  });

  // ---- Keybox Hub (keybox.hzzmonet.io.vn) ----
  var KB_HUB_BASE="https://keybox.hzzmonet.io.vn",KB_HUB_API=KB_HUB_BASE+"/api/status",KB_HUB_KEYS=KB_HUB_BASE+"/api/keys";
  var kbHubOverlay=document.getElementById("kbHubOverlay"),kbHubBody=document.getElementById("kbHubBody"),kbHubSub=document.getElementById("kbHubSub");
  var kbHubData=null,kbHubItems=[],kbHubToken=0,kbHubFilter="all",kbHubQuery="";
  function kbHubDate(s){ if(!s) return "—"; try{ var d=new Date(s); return isNaN(d.getTime())?"—":d.toLocaleDateString(); }catch(e){ return "—"; } }
  function kbHubDateTime(s){ if(!s) return "—"; try{ var d=new Date(s); return isNaN(d.getTime())?"—":d.toLocaleString(); }catch(e){ return "—"; } }
  function kbHubStatus(k){
    if(k&&k.is_softbanned) return {ok:false,cls:"warn",label:tr("kbhub_softban","Softban")};
    var st=String(k&&k.status||"").toLowerCase();
    if(st==="strong") return {ok:true,cls:"",label:tr("kbhub_strong","Strong")};
    if(st==="device") return {ok:true,cls:"warn",label:tr("kbhub_device","Device")};
    if(!st) return {ok:false,cls:"warn",label:tr("kbhub_unknown","Unknown")};
    return {ok:false,cls:"bad",label:st.charAt(0).toUpperCase()+st.slice(1)};
  }
  function kbHubAlgo(k){ var a=k&&(k.algorithms||k.algorithm); if(Array.isArray(a)) return a.filter(Boolean).join(", ")||"—"; return (typeof a==="string"&&a)||"—"; }
  function kbHubMerge(k,s){
    var m={},a; if(k) for(a in k) if(Object.prototype.hasOwnProperty.call(k,a)) m[a]=k[a];
    if(s) for(a in s) if(Object.prototype.hasOwnProperty.call(s,a)) m[a]=s[a];
    return m;
  }
  function kbHubItemsFrom(d,kd){
    var map={},out=[];
    if(kd&&Array.isArray(kd.keys)) kd.keys.forEach(function(x){ if(x&&x.id!=null) map[String(x.id)]=x; });
    var src=d&&Array.isArray(d.keyboxes)?d.keyboxes:[];
    src.forEach(function(x){ if(!x||typeof x!=="object") return; out.push(kbHubMerge(map[String(x.id)],x)); });
    if(!out.length&&kd&&Array.isArray(kd.keys)) kd.keys.forEach(function(x){ if(x&&typeof x==="object"&&String(x.status||"").toLowerCase()!=="banned") out.push(x); });
    return out;
  }
  function kbHubCard(k,i){
    var st=kbHubStatus(k),dev=String(k.device_id||"").trim(),nm=String(k.name||"").trim();
    var title=(nm&&nm!=="Unknown"&&nm!==dev)?nm:("Keybox #"+k.id);
    var meta=["#"+k.id]; if(k.manufacturer) meta.push(k.manufacturer); if(k.is_rkp||k.profile==="rkp") meta.push("RKP");
    var url=String(k.download_url||"");
    var h='<div class="kbSrcCard" data-kbhub="'+i+'">';
    h+='<div class="kbSrcTop"><div class="kbSrcName">'+esc(title)+'</div><span class="badge'+(st.cls?" "+st.cls:"")+'">'+esc(st.label)+'</span></div>';
    h+='<div class="kbSrcUrl">'+esc(meta.join(" · "))+'</div>';
    var rows=kbSrcRow(tr("kbsrc_devid","Device ID"),dev||"—");
    var serial=String(k.primary_serial||"").trim();
    if(!serial&&Array.isArray(k.serials)&&k.serials.length) serial=String(k.serials[0]||"").trim();
    if(serial) rows+=kbSrcRow(tr("kbhub_serial","Serial"),serial);
    if(k.source) rows+=kbSrcRow(tr("kbhub_source","Source"),k.source);
    rows+=kbSrcRow(tr("kbhub_uploaded","Uploaded"),kbHubDate(k.uploaded_at));
    rows+=kbSrcRow(tr("kbsrc_algo","Algorithm"),kbHubAlgo(k));
    if(typeof k.report_count==="number"&&k.report_count>0) rows+=kbSrcRow(tr("kbhub_reports","Reports"),String(k.report_count));
    h+='<div class="kbSrcRows">'+rows+'</div>';
    if(st.ok&&/^https:\/\//.test(url)) h+='<div class="kbSrcFoot"><button class="pill solid" data-kbhub-apply="'+i+'">'+esc(tr("pak_apply","Apply"))+'</button></div>';
    return h+'</div>';
  }
  function kbHubDlTile(kind,label,sub,url,on){
    return '<div class="kbHubDlTile"><div class="h">'+esc(label)+'</div><div class="s">'+esc(sub)+'</div><button class="pill'+(on?' solid':'')+'"'+(on?' data-kbhub-dl="'+kind+'" data-kbhub-url="'+esc(url)+'"':' disabled')+'>'+esc(on?tr("pak_apply","Apply"):tr("kbhub_na","N/A"))+'</button></div>';
  }
  function kbHubOverview(d){
    var st=String(d&&d.status||"").toLowerCase();
    var strong=d&&typeof d.strong_count==="number"?d.strong_count:kbHubItems.filter(function(k){ return String(k.status||"").toLowerCase()==="strong"; }).length;
    var dev=d&&typeof d.device_count==="number"?d.device_count:kbHubItems.filter(function(k){ return String(k.status||"").toLowerCase()==="device"; }).length;
    var total=d&&typeof d.total_keys==="number"?d.total_keys:kbHubItems.length;
    var rkp=d&&typeof d.total_rkp_valid==="number"?d.total_rkp_valid:kbHubItems.filter(function(k){ return k.is_rkp||k.profile==="rkp"; }).length;
    var hw=d&&typeof d.total_hw_valid==="number"?d.total_hw_valid:kbHubItems.filter(function(k){ return k.profile==="hw"||k.type==="hw"; }).length;
    var cdn=(d&&d.cdn_downloads)||{};
    var uBest=String(cdn.default||KB_HUB_BASE+"/api/download"),uRkp=String(cdn.rkp||KB_HUB_BASE+"/api/download?profile=rkp"),uHw=String(cdn.hw||KB_HUB_BASE+"/api/download?profile=hw");
    var statusTxt=st==="strong"?tr("kbhub_ov_strong","Strong integrity ready"):st==="device"?tr("kbhub_ov_device","Device integrity fallback available"):tr("kbhub_ov_none","No valid keyboxes available");
    var bcls=st==="strong"?"":(st==="device"?" warn":" bad");
    var blabel=st==="strong"?tr("kbhub_strong","Strong"):st==="device"?tr("kbhub_device","Device"):tr("kbhub_unknown","Unknown");
    var up=d&&d.last_updated?kbHubDateTime(d.last_updated):"—",sc=d&&d.last_looted_at?kbHubDateTime(d.last_looted_at):"—";
    var bestSub=strong>0?strong+" "+tr("kbhub_strong","Strong"):(dev>0?dev+" "+tr("kbhub_device","Device"):tr("kbhub_none","None"));
    var rkpSub=rkp>0?rkp+" "+tr("kbhub_valid","valid"):tr("kbhub_none","None");
    var hwSub=hw>0?hw+" "+tr("kbhub_valid","valid"):tr("kbhub_none","None");
    var h='<div class="card kbHubOverview">';
    h+='<div class="kbHubHead"><div class="kbHubHeadTxt"><div class="kbHubKicker">'+esc(tr("kbhub_overview","Overview"))+'</div><div class="kbHubStatus">'+esc(statusTxt)+'</div></div><span class="badge'+(bcls?" "+bcls:"")+'">'+esc(blabel)+'</span></div>';
    h+='<div class="kbHubMetrics">';
    h+='<div class="kbHubMetric"><b>'+strong+'</b><span>'+esc(tr("kbhub_strong","Strong"))+'</span></div>';
    h+='<div class="kbHubMetric"><b>'+dev+'</b><span>'+esc(tr("kbhub_device","Device"))+'</span></div>';
    h+='<div class="kbHubMetric"><b>'+total+'</b><span>'+esc(tr("kbhub_total","Total"))+'</span></div>';
    h+='</div>';
    h+='<div class="kbHubMeta">'+esc(tr("kbhub_updated","Updated")+": "+up+" · "+tr("kbhub_scanned","Last scan")+": "+sc)+'</div>';
    h+='<div class="kbHubToolsRow"><div class="kbHubKicker">'+esc(tr("kbhub_dl","Download keybox"))+'</div><button class="pill" data-kbhub-site="1">'+esc(tr("kbhub_site","Open website"))+'</button></div>';
    h+='<div class="kbHubDlGrid">';
    h+=kbHubDlTile("best",tr("kbhub_best","Best"),bestSub,uBest,(strong+dev)>0&&/^https:\/\//.test(uBest));
    h+=kbHubDlTile("rkp","RKP",rkpSub,uRkp,rkp>0&&/^https:\/\//.test(uRkp));
    h+=kbHubDlTile("hw","HW",hwSub,uHw,hw>0&&/^https:\/\//.test(uHw));
    h+='</div>';
    h+='<button class="kbHubCommBtn" data-kbhub-comm="1"><span class="txt"><b>'+esc(tr("kbhub_comm","Community sources"))+'</b><small>'+esc(tr("kbhub_comm_s","URLs, results and quick add as source"))+'</small></span><span class="arr">›</span></button>';
    h+='</div>';
    return h;
  }
  function kbHubSummary(d){
    if(!kbHubSub) return;
    var n=kbHubItems.length,strong=0,dev=0;
    kbHubItems.forEach(function(k){ var s=String(k.status||"").toLowerCase(); if(s==="strong") strong++; else if(s==="device") dev++; });
    if(d&&typeof d.strong_count==="number") strong=d.strong_count;
    if(d&&typeof d.device_count==="number") dev=d.device_count;
    var parts=[n+" "+(n===1?tr("kbhub_key","keybox"):tr("kbhub_keys","keyboxes"))];
    if(strong) parts.push(strong+" "+tr("kbhub_strong","Strong"));
    if(dev) parts.push(dev+" "+tr("kbhub_device","Device"));
    kbHubSub.textContent=parts.join(" · ");
  }
  function kbHubFiltered(){
    var q=kbHubQuery.toLowerCase(),out=[];
    kbHubItems.forEach(function(k,idx){
      var s=String(k.status||"").toLowerCase(),rkp=!!(k.is_rkp||k.profile==="rkp");
      if(kbHubFilter==="strong"&&s!=="strong") return;
      if(kbHubFilter==="device"&&s!=="device") return;
      if(kbHubFilter==="rkp"&&!rkp) return;
      if(q){
        var hay=[k.id,k.device_id,k.name,k.source,k.manufacturer,k.algorithm,k.algorithms,k.primary_serial,k.serials].map(function(v){ return Array.isArray(v)?v.join(" "):String(v==null?"":v); }).join(" ").toLowerCase();
        if(hay.indexOf(q)<0) return;
      }
      out.push({k:k,idx:idx});
    });
    return out;
  }
  function kbHubRenderList(){
    var host=document.getElementById("kbHubList"); if(!host) return;
    var list=kbHubFiltered(),meta=document.getElementById("kbHubListMeta");
    if(meta) meta.textContent=list.length+" / "+kbHubItems.length+" "+tr("kbhub_keys","keyboxes");
    if(!list.length){
      host.innerHTML='<div class="card kbSrcEmpty kbHubEmpty"><div class="beta-loading" style="justify-content:center">'+esc(tr("kbhub_nomatch","No keyboxes match your filters"))+'</div><div class="kbSrcFoot"><button class="pill" data-kbhub-clear="1">'+esc(tr("kbhub_clear","Clear filters"))+'</button></div></div>';
      return;
    }
    var h=""; list.forEach(function(x){ h+=kbHubCard(x.k,x.idx); });
    host.innerHTML='<div class="kbSrcGrid">'+h+'</div>';
  }
  function kbHubSetFilter(f){
    kbHubFilter=f;
    if(kbHubBody) qa("[data-kbhub-filter]",kbHubBody).forEach(function(b){ b.classList.toggle("solid",b.getAttribute("data-kbhub-filter")===f); });
    kbHubRenderList();
  }
  function kbHubClearFilters(){
    kbHubQuery="";kbHubFilter="all";
    var inp=document.getElementById("kbHubSearch"); if(inp) inp.value="";
    if(kbHubBody) qa("[data-kbhub-filter]",kbHubBody).forEach(function(b){ b.classList.toggle("solid",b.getAttribute("data-kbhub-filter")==="all"); });
    kbHubRenderList();
  }
  function kbHubRender(d){
    if(!kbHubBody) return;
    kbHubData=d||{};
    var h='<div class="kbHubWrap">'+kbHubOverview(d);
    if(!kbHubItems.length){
      h+='<div class="card kbSrcEmpty"><div class="beta-loading" style="justify-content:center">'+esc(tr("kbhub_empty","No keyboxes available right now"))+'</div><div class="kbSrcFoot" style="justify-content:center"><button class="pill" data-kbhub-retry="1">'+esc(tr("kbsrc_retry","Retry"))+'</button></div></div></div>';
      kbHubBody.innerHTML=h;
      kbHubSummary(d);
      return;
    }
    h+='<div class="card kbHubTools">';
    h+='<input class="inp kbHubSearch" id="kbHubSearch" placeholder="'+esc(tr("kbhub_search","Search ID, device, source…"))+'" value="'+esc(kbHubQuery)+'" autocomplete="off" spellcheck="false">';
    h+='<div class="kbHubFilters">';
    [["all",tr("kbhub_all","All")],["strong",tr("kbhub_strong","Strong")],["device",tr("kbhub_device","Device")],["rkp","RKP"]].forEach(function(f){ h+='<button class="pill'+(kbHubFilter===f[0]?" solid":"")+'" data-kbhub-filter="'+f[0]+'">'+esc(f[1])+'</button>'; });
    h+='</div><div class="kbHubListMeta" id="kbHubListMeta"></div></div>';
    h+='<div id="kbHubList"></div></div>';
    kbHubBody.innerHTML=h;
    kbHubRenderList();
    kbHubSummary(d);
  }
  function kbHubLoad(){
    var token=++kbHubToken;
    if(kbHubSub) kbHubSub.textContent=tr("kbhub_loading","Loading Keybox Hub…");
    if(kbHubBody) kbHubBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading"><span class="spin"></span><span>'+esc(tr("kbhub_loading","Loading Keybox Hub…"))+'</span></div></div>';
    var ts=Date.now();
    function getJson(url){ return fetch(url+(url.indexOf("?")>=0?"&":"?")+"ts="+ts,{cache:"no-store"}).then(function(r){ if(!r.ok) throw 0; return r.json(); }); }
    Promise.all([getJson(KB_HUB_API),getJson(KB_HUB_KEYS).catch(function(){ return null; })]).then(function(res){
      if(token!==kbHubToken) return;
      var d=res[0]||{},arr=kbHubItemsFrom(d,res[1]);
      arr.sort(function(a,b){
        var sa=String(a.status||"").toLowerCase()==="strong"?0:1,sb=String(b.status||"").toLowerCase()==="strong"?0:1;
        if(sa!==sb) return sa-sb;
        return (Date.parse(b.uploaded_at||"")||0)-(Date.parse(a.uploaded_at||"")||0);
      });
      kbHubItems=arr; kbHubRender(d);
    }).catch(function(){
      if(token!==kbHubToken) return;
      kbHubData=null;kbHubItems=[];
      if(kbHubBody) kbHubBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading"><span>'+esc(tr("kbhub_fail","Could not load Keybox Hub"))+'</span></div><div class="kbSrcFoot" style="justify-content:center"><button class="pill" data-kbhub-retry="1">'+esc(tr("kbsrc_retry","Retry"))+'</button></div></div>';
      if(kbHubSub) kbHubSub.textContent=tr("kbhub_fail","Could not load Keybox Hub");
    });
  }
  function kbHubOpen(){ if(!kbHubOverlay) return; kbHubOverlay.style.display="flex"; kbHubLoad(); }
  function kbHubClose(){ kbHubToken++; if(kbHubOverlay) kbHubOverlay.style.display="none"; }
  function kbHubApplyAt(i){
    var k=kbHubItems[i]; if(!k) return;
    var url=String(k.download_url||""); if(!/^https:\/\//.test(url)){ toast(tr("kb_ent_fail","Download/apply failed"),3500); return; }
    kbHubClose();
    kbEntryApply({name:"keybox_hub_"+k.id,url:url,fmt:"plain"},"Keybox Hub #"+k.id);
  }
  function kbHubApplyProfile(kind,url){
    if(!/^https:\/\//.test(String(url||""))){ toast(tr("kb_ent_fail","Download/apply failed"),3500); return; }
    var label=kind==="best"?tr("kbhub_best","Best"):(kind==="rkp"?"RKP":"HW");
    kbHubClose();
    kbEntryApply({name:"keybox_hub_"+kind,url:url,fmt:"plain"},"Keybox Hub "+label);
  }
  function kbHubOpenSite(){
    var url=KB_HUB_BASE+"/";
    ksuExec("am start -a android.intent.action.VIEW -d "+shq(url)+" >/dev/null 2>&1; echo AM_RC=$?").then(function(r){
      if((r.stdout||"").indexOf("AM_RC=0")<0){
        try{ if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(url); }catch(e){}
        toast(tr("kbhub_site_fail","Could not open browser; link copied"),3500);
      }
    });
  }
  var kbHubBackBtn=document.getElementById("kbHubBack"); if(kbHubBackBtn) kbHubBackBtn.addEventListener("click",kbHubClose);
  var kbHubRefreshBtn=document.getElementById("kbHubRefresh"); if(kbHubRefreshBtn) kbHubRefreshBtn.addEventListener("click",function(){ kbHubLoad(); });
  if(kbHubBody) kbHubBody.addEventListener("click",function(e){
    var t=e.target;
    var ap=t&&t.closest?t.closest("[data-kbhub-apply]"):null;
    if(ap){ kbHubApplyAt(parseInt(ap.getAttribute("data-kbhub-apply"),10)); return; }
    var dl=t&&t.closest?t.closest("[data-kbhub-dl]"):null;
    if(dl){ kbHubApplyProfile(dl.getAttribute("data-kbhub-dl"),dl.getAttribute("data-kbhub-url")); return; }
    var ft=t&&t.closest?t.closest("[data-kbhub-filter]"):null;
    if(ft){ kbHubSetFilter(ft.getAttribute("data-kbhub-filter")); return; }
    var cl=t&&t.closest?t.closest("[data-kbhub-clear]"):null;
    if(cl){ kbHubClearFilters(); return; }
    var site=t&&t.closest?t.closest("[data-kbhub-site]"):null;
    if(site){ kbHubOpenSite(); return; }
    var cm=t&&t.closest?t.closest("[data-kbhub-comm]"):null;
    if(cm){ kbCommOpen(); return; }
    var rt=t&&t.closest?t.closest("[data-kbhub-retry]"):null;
    if(rt) kbHubLoad();
  });
  if(kbHubBody) kbHubBody.addEventListener("input",function(e){
    if(e.target&&e.target.id==="kbHubSearch"){ kbHubQuery=String(e.target.value||"").trim(); kbHubRenderList(); }
  });

  // ---- Keybox Hub community sources ----
  var KB_HUB_SOURCES=KB_HUB_BASE+"/api/sources";
  var kbCommOverlay=document.getElementById("kbHubCommOverlay"),kbCommBody=document.getElementById("kbHubCommBody"),kbCommSub=document.getElementById("kbHubCommSub");
  var kbCommItems=[],kbCommToken=0,kbCommSeq=0,kbCommDone={};
  function kbCommCopy(t){
    function done(){ toast(tr("kbhub_comm_copied","URL copied"),2000); }
    function fallback(){ var ta=document.createElement("textarea"); ta.value=t; ta.style.position="fixed"; ta.style.opacity="0"; document.body.appendChild(ta); ta.select(); try{ document.execCommand("copy"); done(); }catch(e){} document.body.removeChild(ta); }
    try{ if(navigator.clipboard&&navigator.clipboard.writeText){ navigator.clipboard.writeText(t).then(done,fallback); return; } }catch(e){}
    fallback();
  }
  function kbCommIsCatalog(url){
    var p=String(url||"").split(/[?#]/)[0].toLowerCase();
    return /\/catalog(\.json)?\/?$/.test(p)||/\.json$/.test(p);
  }
  function kbCommType(s){
    var t=String(s&&s.type||"");
    if(t==="raw_url") return "raw_url";
    if(t==="telegram_channel") return "Telegram";
    return tr("kbhub_comm_t_cat","Catalog");
  }
  function kbCommCanAdd(s){
    if(!s||String(s.type||"")==="telegram_channel") return false;
    return /^https:\/\//.test(String(s.url||""));
  }
  function kbCommHasUrl(url){ var u=String(url||""); return kbEntries().some(function(e){ return e&&e.url===u; }); }
  function kbCommUniqueName(a,base){
    var names={}; a.forEach(function(e){ if(e&&e.name) names[e.name]=1; });
    base=String(base||"source").trim()||"source";
    if(!names[base]) return base;
    var i=2; while(names[base+" ("+i+")"]) i++;
    return base+" ("+i+")";
  }
  function kbCommFetchText(url){
    var base="/data/local/tmp/as_kbcomm",sid=++kbCommSeq,raw=base+"/cat_"+sid;
    var cmd="mkdir -p "+shq(base)+" 2>/dev/null; trap 'rm -f "+raw+"' EXIT; "+kbFetchRawCmd(url,raw)+"if [ ! -s "+shq(raw)+" ]; then echo KBC_FETCH_FAIL; exit 1; fi; echo KBC_FETCH_OK; cat "+shq(raw);
    return ksuExec(cmd).then(function(r){
      var so=r.stdout||"",marker="KBC_FETCH_OK",i=so.indexOf(marker);
      if(i<0) throw new Error("fetch");
      return so.slice(i+marker.length).replace(/^\r?\n/,"");
    });
  }
  function kbCommCheckCandidate(url){
    var base="/data/local/tmp/as_kbcomm",sid=++kbCommSeq,raw=base+"/cand_"+sid+".raw",out=base+"/cand_"+sid+".xml";
    var cmd="mkdir -p "+shq(base)+" 2>/dev/null; trap 'rm -f "+raw+" "+out+"' EXIT; "+kbEntryDecodeCmd({url:url,fmt:"plain"},raw,out)+"echo KBC_CAND_OK; rm -f "+shq(raw)+" "+shq(out);
    return ksuExec(cmd).then(function(r){ return (r.stdout||"").indexOf("KBC_CAND_OK")>=0; }).catch(function(){ return false; });
  }
  function kbCommCatalog(url){
    return kbCommFetchText(url).then(function(txt){
      var d; try{ d=JSON.parse(txt); }catch(e){ throw new Error("json"); }
      if(!d||!Array.isArray(d.entries)) throw new Error("json");
      var origin="https://rawbin.dpejoh.com";
      try{ origin=new URL(url).origin; }catch(e){}
      var entries=d.entries.filter(function(e){ return e&&e.revoked===false&&e.source&&e.version; });
      if(!entries.length) return [];
      return new Promise(function(resolve){
        var idx=0,running=0,out=[];
        function finish(){ out.sort(function(a,b){ return a.order-b.order; }); resolve(out.map(function(c){ return {label:c.label,url:c.url}; })); }
        function pump(){
          while(running<3&&idx<entries.length){
            var ord=idx,e=entries[idx++]; running++;
            (function(ord,e){
              var label=String(e.source)+"/"+String(e.version),cu=origin+"/key/"+encodeURIComponent(String(e.source))+"/"+encodeURIComponent(String(e.version));
              kbCommCheckCandidate(cu).then(function(ok){
                if(ok) out.push({label:label,url:cu,order:ord});
              }).then(function(){ running--; pump(); });
            })(ord,e);
          }
          if(running===0&&idx>=entries.length) finish();
        }
        pump();
      });
    });
  }
  function kbCommStatusBadge(s){
    var st=String(s&&s.last_status||"");
    return /^OK\b/i.test(st)?{cls:"",label:"OK"}:(st?{cls:"bad",label:"KO"}:{cls:"warn",label:"—"});
  }
  function kbCommCard(s,i){
    var st=kbCommStatusBadge(s),url=String(s&&s.url||""),added=!!kbCommDone[url];
    if(!added&&!kbCommIsCatalog(url)&&kbCommHasUrl(url)) added=true;
    var h='<div class="kbSrcCard" data-kbcomm="'+i+'">';
    h+='<div class="kbSrcTop"><div class="kbSrcName">'+esc(s&&s.name||"—")+'</div><span class="badge'+(st.cls?" "+st.cls:"")+'">'+esc(st.label)+'</span></div>';
    h+='<div class="kbSrcUrl">'+esc(url)+'</div><div class="kbSrcRows">';
    h+=kbSrcRow(tr("kbhub_comm_type","Type"),kbCommType(s));
    h+=kbSrcRow(tr("kbhub_comm_result","Last result"),String(s&&s.last_status||"—"));
    h+=kbSrcRow(tr("kbhub_comm_checked","Last checked"),kbHubDateTime(s&&s.last_fetched_at));
    h+='</div><div class="kbSrcFoot">';
    h+='<button class="pill" data-kbcomm-copy="'+i+'">'+esc(tr("kbhub_comm_copy","Copy URL"))+'</button>';
    if(added) h+='<button class="pill" disabled>'+esc(tr("kbhub_comm_added","Added"))+'</button>';
    else if(kbCommCanAdd(s)) h+='<button class="pill solid" data-kbcomm-add="'+i+'">'+esc(tr("kbhub_comm_add","Add source"))+'</button>';
    else h+='<button class="pill" disabled>'+esc(tr("kbhub_comm_copy_only","Copy only"))+'</button>';
    h+='</div></div>';
    return h;
  }
  function kbCommRender(){
    if(!kbCommBody) return;
    if(kbCommSub) kbCommSub.textContent=kbCommItems.length+" "+tr("kbhub_comm_n","sources");
    if(!kbCommItems.length){
      kbCommBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading" style="justify-content:center">'+esc(tr("kbhub_comm_empty","No sources available"))+'</div></div>';
      return;
    }
    var h='<p class="kbHubCommNote">'+esc(tr("kbhub_comm_note","Copy the URL or add it to custom sources (Keybox → Source keyboxes)."))+'</p><div class="kbSrcGrid">';
    kbCommItems.forEach(function(s,i){ h+=kbCommCard(s,i); });
    h+='</div>';
    kbCommBody.innerHTML=h;
  }
  function kbCommLoad(){
    var token=++kbCommToken;
    if(!kbCommOverlay) return;
    if(kbCommSub) kbCommSub.textContent=tr("kbhub_comm_loading","Loading sources…");
    if(kbCommBody) kbCommBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading"><span class="spin"></span><span>'+esc(tr("kbhub_comm_loading","Loading sources…"))+'</span></div></div>';
    fetch(KB_HUB_SOURCES+"?ts="+Date.now(),{cache:"no-store"}).then(function(r){ if(!r.ok) throw 0; return r.json(); }).then(function(d){
      if(token!==kbCommToken) return;
      kbCommItems=(d&&Array.isArray(d.sources))?d.sources:[];
      kbCommRender();
    }).catch(function(){
      if(token!==kbCommToken) return;
      kbCommItems=[];
      if(kbCommSub) kbCommSub.textContent=tr("kbhub_comm_fail","Could not load sources");
      if(kbCommBody) kbCommBody.innerHTML='<div class="card kbSrcEmpty"><div class="beta-loading" style="justify-content:center">'+esc(tr("kbhub_comm_fail","Could not load sources"))+'</div><div class="kbSrcFoot" style="justify-content:center"><button class="pill" data-kbcomm-retry="1">'+esc(tr("kbsrc_retry","Retry"))+'</button></div></div>';
    });
  }
  function kbCommOpen(){ if(!kbCommOverlay) return; kbCommOverlay.style.display="flex"; kbCommLoad(); }
  function kbCommClose(){ kbCommToken++; if(kbCommOverlay) kbCommOverlay.style.display="none"; }
  function kbCommMarkAdded(btn){ if(!btn) return; btn.disabled=true; btn.className="pill"; btn.textContent=tr("kbhub_comm_added","Added"); btn.removeAttribute("data-kbcomm-add"); }
  function kbCommAddRaw(src,btn){
    if(!src||!kbCommCanAdd(src)) return;
    if(kbCommHasUrl(src.url)){ kbCommDone[src.url]=true; kbCommMarkAdded(btn); toast(tr("kbhub_comm_exists","Source already added"),2500); return; }
    var a=kbEntries(); a.push({name:kbCommUniqueName(a,src.name||"community"),url:src.url,fmt:"plain"});
    kbEntriesSave(a); kbCommDone[src.url]=true; if(typeof renderKbEntries==="function") renderKbEntries(); kbCommMarkAdded(btn);
    toast(tr("kbhub_comm_saved","Source added"),3000);
  }
  function kbCommAddCatalog(src,btn){
    if(!src||!btn||btn.disabled) return;
    btn.disabled=true; btn.textContent=tr("kbhub_comm_add_busy","Adding…");
    kbCommCatalog(src.url).then(function(cands){
      if(!cands.length){ btn.disabled=false; btn.textContent=tr("kbhub_comm_add","Add source"); toast(tr("kbhub_comm_resolve_fail","Could not read catalog"),3500); return; }
      var a=kbEntries(),urls={};
      a.forEach(function(e){ if(e&&e.url) urls[e.url]=1; });
      var added=0,existing=0;
      cands.forEach(function(c){
        if(urls[c.url]){ existing++; return; }
        var nm=(src.name||"community")+" · "+c.label;
        a.push({name:kbCommUniqueName(a,nm),url:c.url,fmt:"plain"}); urls[c.url]=1; added++;
      });
      if(added) kbEntriesSave(a);
      if(typeof renderKbEntries==="function" && added) renderKbEntries();
      kbCommDone[src.url]=true;
      kbCommMarkAdded(btn);
      if(added) toast(tr("kbhub_comm_added_n","Added {n} sources").replace("{n}",String(added))+(existing?(" · "+existing+" "+tr("kbhub_comm_exists_n","already present")):""),3500);
      else toast(tr("kbhub_comm_exists","Source already added"),3000);
    }).catch(function(){
      btn.disabled=false; btn.textContent=tr("kbhub_comm_add","Add source");
      toast(tr("kbhub_comm_resolve_fail","Could not read catalog"),3500);
    });
  }
  var kbCommBackBtn=document.getElementById("kbHubCommBack"); if(kbCommBackBtn) kbCommBackBtn.addEventListener("click",kbCommClose);
  var kbCommRefreshBtn=document.getElementById("kbHubCommRefresh"); if(kbCommRefreshBtn) kbCommRefreshBtn.addEventListener("click",kbCommLoad);
  if(kbCommBody) kbCommBody.addEventListener("click",function(e){
    var t=e.target;
    var cp=t&&t.closest?t.closest("[data-kbcomm-copy]"):null;
    if(cp){ var ci=parseInt(cp.getAttribute("data-kbcomm-copy"),10),cs=kbCommItems[ci]; if(cs&&cs.url) kbCommCopy(cs.url); return; }
    var ad=t&&t.closest?t.closest("[data-kbcomm-add]"):null;
    if(ad){ var ai=parseInt(ad.getAttribute("data-kbcomm-add"),10),as=kbCommItems[ai]; if(as){ if(kbCommIsCatalog(as.url)) kbCommAddCatalog(as,ad); else kbCommAddRaw(as,ad); } return; }
    var rt=t&&t.closest?t.closest("[data-kbcomm-retry]"):null;
    if(rt) kbCommLoad();
  });

  // ---- add-package dialog ----
  var pkgModal=document.getElementById("pkgModal"),pkgInput=document.getElementById("pkgInput");
  function pkgSubmit(){ var v=(pkgInput.value||"").trim(); if(!isPkg(v)){ toast(tr("pak_add_bad","Enter a valid package name"),3000); return; } closeM(pkgModal); addCustomPkg(v); }
  document.getElementById("pkgClose").addEventListener("click",function(){ closeM(pkgModal); });
  document.getElementById("pkgCancel").addEventListener("click",function(){ closeM(pkgModal); });
  document.getElementById("pkgOk").addEventListener("click",pkgSubmit);
  pkgModal.addEventListener("click",function(e){ if(e.target===pkgModal) closeM(pkgModal); });
  pkgInput.addEventListener("keydown",function(e){ if(e.key==="Enter") pkgSubmit(); });

  // ---- boot hash (TrickyAddon-style) ----
  var bootHashModal=document.getElementById("bootHashModal"), bootHashInp=document.getElementById("bootHashInp");
  function bootHashNorm(v){ return (v||"").replace(/\s+/g,"").toLowerCase(); }
  function bootHashSave(v){
    if(v&&(!/^[0-9a-f]{64}$/.test(v)||!/[^0]/.test(v))){ toast(tr("boothash_bad","Use 64 hex chars, or empty for auto"),3500); return; }
    deferBg('export PATH="$PATH:/data/adb/ksu/bin:/data/adb/ap/bin:/data/adb/magisk"; sh '+shq(STORE)+' set boot_hash '+shq(v)+'; resetprop -n ro.boot.vbmeta.digest '+shq(v)+'; . "'+MOD+'/attest.sh" 2>/dev/null; command -v teesim_gen_config >/dev/null 2>&1 && teesim_gen_config');
    if(bootHashInp) bootHashInp.value=v; toast(tr("boothash_saved","Boot hash saved"),2500); }
  var bootHashRowEl=document.getElementById("bootHashRow");
  if(bootHashRowEl) bootHashRowEl.addEventListener("click",function(){ openM(bootHashModal);
    ksuExec("resetprop ro.boot.vbmeta.digest 2>/dev/null").then(function(r){ var c=document.getElementById("bootHashCur"); if(c) c.textContent=tr("boothash_cur","Current:")+" "+((r.stdout||"").trim()||"—"); }); });
  var bootHashCloseBtn=document.getElementById("bootHashClose"); if(bootHashCloseBtn) bootHashCloseBtn.addEventListener("click",function(){ closeM(bootHashModal); });
  if(bootHashModal) bootHashModal.addEventListener("click",function(e){ if(e.target===bootHashModal) closeM(bootHashModal); });
  if(bootHashInp){ bootHashInp.addEventListener("input",function(){ bootHashInp.value=bootHashNorm(bootHashInp.value); });
    bootHashInp.addEventListener("keydown",function(e){ if(e.key==="Enter"){ bootHashSave(bootHashNorm(bootHashInp.value)); closeM(bootHashModal); } }); }
  var bootHashSaveBtn=document.getElementById("bootHashSave"); if(bootHashSaveBtn) bootHashSaveBtn.addEventListener("click",function(){ bootHashSave(bootHashNorm(bootHashInp.value)); closeM(bootHashModal); });
  var bootHashClearBtn=document.getElementById("bootHashClear"); if(bootHashClearBtn) bootHashClearBtn.addEventListener("click",function(){ bootHashSave(""); closeM(bootHashModal); });

  if(appsModal) appsModal.addEventListener("click",function(e){ if(e.target===appsModal){ if(menu) menu.hidden=true; closeM(appsModal); } });

  // ---- check interval editor ----
  var ivModal=document.getElementById("ivModal"),ivInput=document.getElementById("ivInput");
  var ivRow=dkRow("check every interval"); if(ivRow) ivRow.addEventListener("click",function(){ if(ivInput) ivInput.value=curInterval; repairModePaint(); openM(ivModal); });
  document.getElementById("ivClose").addEventListener("click",function(){ closeM(ivModal); });
  ivModal.addEventListener("click",function(e){ if(e.target===ivModal) closeM(ivModal); });
  qa("#ivPresets .pill").forEach(function(b){ b.addEventListener("click",function(){ ivInput.value=b.dataset.min; }); });
  var curRepairMode="both";
  function repairModePaint(){ qa(".repair-mode").forEach(function(b){ b.classList.toggle("solid",b.dataset.rm===curRepairMode); }); }
  qa(".repair-mode").forEach(function(b){ b.addEventListener("click",function(){ curRepairMode=b.dataset.rm; repairModePaint(); }); });
  function ivSave(){ var m=parseInt(ivInput.value,10); if(!isFinite(m)||m<1) m=60; curInterval=m; ivInput.value=m;
    var iv=q('[data-k="check every interval"] .val'); if(iv) iv.textContent=fmtMins(m)+" · "+(curRepairMode==="interval"?tr("rm_interval","Every interval"):(curRepairMode==="loss"?tr("rm_loss","On loss"):tr("rm_both","Both")));
    setting("interval_sec",m*60); setting("check_mode",curRepairMode); flushNow(); if(__lastS) __lastS.check_mode=curRepairMode; }
  document.getElementById("ivDone").addEventListener("click",function(){ ivSave(); closeM(ivModal); });
  ivInput.addEventListener("keydown",function(e){ if(e.key==="Enter"){ ivSave(); closeM(ivModal); } });

  // ---- file picker (keybox / fingerprint import) ----
  var fmModal=document.getElementById("fmModal"),fmList=document.getElementById("fmList"),fmPathEl=document.getElementById("fmPath"),fmTitle=document.getElementById("fmTitle");
  var FM_START="/storage/emulated/0",fmPath=FM_START,fmMode="ck",fmImportCb=null;
  // last folder (survives reboots: stored in the module state file, loaded on init)
  var fmSaved="", fmItems=[];
  // sort field + direction + .xml-only filter, remembered per viewer in localStorage
  var fmSortKey=(function(){ try{ var s=localStorage.getItem("fm_skey"); return /^(name|date|size|type)$/.test(s||"")?s:"name"; }catch(e){ return "name"; } })();
  var fmSortDir=(function(){ try{ var s=localStorage.getItem("fm_sdir"); return (s==="asc"||s==="desc")?s:"asc"; }catch(e){ return "asc"; } })();
  var fmXml=(function(){ try{ return localStorage.getItem("fm_xml")!=="0"; }catch(e){ return true; } })();
  function fmExts(){ if(fmMode==="pif") return [".json",".prop"]; if(fmMode==="kbjson") return [".xml",".json"]; return [".xml"]; }
  function fmMatchExt(nm){ nm=String(nm).toLowerCase(); var e=fmExts(); for(var i=0;i<e.length;i++){ if(nm.slice(-e[i].length)===e[i]) return true; } return false; }
  function fmExtOf(n){ n=String(n); var i=n.lastIndexOf("."); return i>0?n.slice(i+1).toLowerCase():""; }
  function fmCmp(a,b){ var r;
    if(fmSortKey==="date") r=a.mtime-b.mtime;
    else if(fmSortKey==="size") r=a.size-b.size;
    else if(fmSortKey==="type") r=fmExtOf(a.name).localeCompare(fmExtOf(b.name));
    else r=a.name.localeCompare(b.name);
    if(!r && fmSortKey!=="name") r=a.name.localeCompare(b.name);
    return fmSortDir==="desc"?-r:r; }
  var DIR_SVG='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-8l-2-2H4a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1z"/></svg>';
  var FILE_SVG='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3v4a1 1 0 0 0 1 1h4"/><path d="M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2z"/></svg>';
  function fmtSize(n){ if(n<1024) return n+" B"; if(n<1048576) return Math.round(n/1024)+" KB"; return (n/1048576).toFixed(1)+" MB"; }
  function fmtDate(t){ if(!t) return ""; try{ return new Date(t*1000).toISOString().slice(0,10); }catch(e){ return ""; } }
  function fmCrumb(){ var parts=fmPath.split("/").filter(Boolean),acc=""; var segs=parts.map(function(seg){ acc+="/"+seg; return '<span class="fmseg" data-p="'+esc(acc)+'" style="cursor:pointer">'+esc(seg)+'</span>'; }); fmPathEl.innerHTML=segs.length?segs.join(' <span style="opacity:.45">&rsaquo;</span> '):'<span class="fmseg" data-p="/">/</span>'; fmPathEl.scrollLeft=fmPathEl.scrollWidth; }
  function fetchDir(path){ return ksuExec("cd "+shq(path)+" 2>/dev/null && stat -c '%F\t%s\t%Y\t%n' * 2>/dev/null").then(function(r){ var items=[]; (r.stdout||"").split("\n").forEach(function(l){ if(!l) return; var p=l.split("\t"); if(p.length<4) return; var isDir=p[0]==="directory"; if(!isDir&&p[0].indexOf("regular")<0) return; items.push({dir:isDir,size:parseInt(p[1],10)||0,mtime:parseInt(p[2],10)||0,name:p.slice(3).join("\t")}); }); return items; }); }
  var BACK_SVG='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>';
  var fmShortEl=document.getElementById("fmShort");
  var FM_SHORTS=[{l:"Internal storage",p:"/sdcard"},{l:"Download",p:"/sdcard/Download"}];
  function fmShorts(){ var cur=fmPath; var sh=FM_SHORTS.filter(function(s){ return s.p!==cur; }); if(!sh.length){ fmShortEl.style.display="none"; return; } fmShortEl.style.display="flex"; fmShortEl.innerHTML=sh.map(function(s){ return '<button class="fmsc" data-fp="'+esc(s.p)+'">'+esc(s.l)+'</button>'; }).join(""); }
  fmShortEl.addEventListener("click",function(e){ var b=e.target.closest(".fmsc"); if(!b) return; fmPath=b.getAttribute("data-fp"); fmNav(); });
  function fmRender(items){ fmCrumb(); fmShorts(); var dirs=items.filter(function(i){ return i.dir; }).sort(fmCmp); var files=items.filter(function(i){ return !i.dir && (!fmXml || fmMatchExt(i.name)); }).sort(fmCmp); var html=""; if(fmPath!=="/") html+='<div class="appitem" data-dir="1" data-name=".."><span class="appav">'+BACK_SVG+'</span><span class="an"><span class="n">..</span></span></div>'; dirs.concat(files).forEach(function(it){ var sub=it.dir?fmtDate(it.mtime):(fmtSize(it.size)+" · "+fmtDate(it.mtime)); html+='<div class="appitem" data-dir="'+(it.dir?1:0)+'" data-name="'+esc(it.name)+'"><span class="appav">'+(it.dir?DIR_SVG:FILE_SVG)+'</span><span class="an"><span class="n">'+esc(it.name)+'</span><span class="p">'+esc(sub)+'</span></span></div>'; }); if(!dirs.length&&!files.length&&fmPath==="/") html='<div class="empty" style="display:block">'+esc(tr("fm_empty","Empty folder"))+'</div>'; fmList.innerHTML='<div class="card">'+html+'</div>'; fmList.scrollTop=0; }
  // remember the folder across reboots (debounced; detached root write)
  var _fmPathT=null;
  function fmSavePath(){ if(_fmPathT) clearTimeout(_fmPathT); _fmPathT=setTimeout(function(){ fmSaved=fmPath; deferBg("sh "+shq(STORE)+" state-set fm_path "+shq(fmPath)); },300); }
  function fmNav(){ fmSavePath(); fetchDir(fmPath).then(function(items){ fmItems=items; fmRender(items); }); }
  function fmBack(){ if(fmPath==="/") return; fmPath=fmPath.replace(/\/[^/]*$/,"")||"/"; fmNav(); }
  // ---- sort + filter popups (dropdowns) ----
  var FM_ASC='<path d="M7 20V7m0 0-4 4m4-4 4 4"/><path d="M14 8h6M14 13h4M14 18h2"/>';
  var FM_DESC='<path d="M7 4v13m0 0-4-4m4 4 4-4"/><path d="M14 8h6M14 13h4M14 18h2"/>';
  var CARET_UP='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>';
  var CARET_DN='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  var fmSortMenu=document.getElementById("fmSortMenu"), fmFilterMenu=document.getElementById("fmFilterMenu");
  function fmSyncSort(){ var ico=document.getElementById("fmSortIco"); if(ico) ico.innerHTML=(fmSortDir==="asc")?FM_ASC:FM_DESC;
    qa("button[data-k]",fmSortMenu).forEach(function(b){ var on=b.dataset.k===fmSortKey; b.classList.toggle("on",on);
      var d=b.querySelector(".fmdir"); if(d) d.innerHTML=on?((fmSortDir==="asc")?CARET_UP:CARET_DN):""; }); }
  function fmSyncFilter(){ var lb=document.getElementById("fmFLbl"); if(lb) lb.textContent=fmExts().join("/");
    var fb=document.getElementById("fmFilterBtn"); if(fb) fb.style.color=fmXml?"var(--accent)":"";
    qa("button[data-f]",fmFilterMenu).forEach(function(b){ var on=(b.dataset.f==="ext")===fmXml; b.classList.toggle("on",on);
      var c=b.querySelector(".fmck"); if(c) c.innerHTML=on?CHK2:""; }); }
  function fmCloseMenus(){ if(fmSortMenu) fmSortMenu.hidden=true; if(fmFilterMenu) fmFilterMenu.hidden=true; }
  function fmOpen(mode){ fmMode=(typeof mode==="string")?mode:"ck"; fmTitle.textContent=(fmMode==="pif")?tr("fm_sel_fp","Select fingerprint"):(fmMode==="kbjson"?tr("kb_ent_imp","Import keybox (.xml) / sources (.json)"):tr("fm_sel_kb","Select keybox")); fmCloseMenus(); fmSyncSort(); fmSyncFilter(); fmPath=fmSaved||FM_START; openM(fmModal); fmList.innerHTML='<div class="card"><div class="empty" style="display:block">…</div></div>'; fmNav(); }
  // header icons: tap to drop each popup (only one open at a time)
  var fmSortBtn=document.getElementById("fmSortBtn"); if(fmSortBtn) fmSortBtn.addEventListener("click",function(e){ e.stopPropagation(); if(fmFilterMenu) fmFilterMenu.hidden=true; if(fmSortMenu) fmSortMenu.hidden=!fmSortMenu.hidden; });
  var fmFilterBtn=document.getElementById("fmFilterBtn"); if(fmFilterBtn) fmFilterBtn.addEventListener("click",function(e){ e.stopPropagation(); if(fmSortMenu) fmSortMenu.hidden=true; if(fmFilterMenu) fmFilterMenu.hidden=!fmFilterMenu.hidden; });
  // sort: tap a field to sort by it; tap the active field again to flip direction
  if(fmSortMenu) qa("button[data-k]",fmSortMenu).forEach(function(b){ b.addEventListener("click",function(){
    var k=b.dataset.k; if(k===fmSortKey) fmSortDir=(fmSortDir==="asc")?"desc":"asc"; else fmSortKey=k;
    try{ localStorage.setItem("fm_skey",fmSortKey); localStorage.setItem("fm_sdir",fmSortDir); }catch(e){}
    fmSyncSort(); fmRender(fmItems); }); });
  // filter: only this mode's extension, or all files
  if(fmFilterMenu) qa("button[data-f]",fmFilterMenu).forEach(function(b){ b.addEventListener("click",function(){
    fmXml=(b.dataset.f==="ext"); try{ localStorage.setItem("fm_xml",fmXml?"1":"0"); }catch(e){}
    fmSyncFilter(); fmFilterMenu.hidden=true; fmRender(fmItems); }); });
  document.addEventListener("click",function(e){ if((fmSortMenu&&!fmSortMenu.hidden)||(fmFilterMenu&&!fmFilterMenu.hidden)){ if(!e.target.closest("#fmSortMenu")&&!e.target.closest("#fmFilterMenu")&&!e.target.closest("#fmSortBtn")&&!e.target.closest("#fmFilterBtn")) fmCloseMenus(); } });
  document.getElementById("fmUp").addEventListener("click",fmBack);
  document.getElementById("fmClose").addEventListener("click",function(){ closeM(fmModal); });
  fmModal.addEventListener("click",function(e){ if(e.target===fmModal) closeM(fmModal); });
  fmPathEl.addEventListener("click",function(e){ var s=e.target.closest(".fmseg"); if(s&&s.getAttribute("data-p")!==fmPath){ fmPath=s.getAttribute("data-p"); fmNav(); } });
  fmList.addEventListener("click",function(e){ var it=e.target.closest(".appitem"); if(!it) return; var name=it.getAttribute("data-name"); if(name===".."){ fmBack(); return; } var np=(fmPath==="/"?"":fmPath)+"/"+name; if(it.getAttribute("data-dir")==="1"){ fmPath=np; fmNav(); } else fmChoose(np,name); });
  function kbImportLocalXml(path,name){
    ksuExec("cat "+shq(path)).then(function(r){
      var txt=r.stdout||"";
      if(!/^\s*</.test(txt)||!/AndroidAttestation|Keybox/i.test(txt)){ toast(tr("ck_bad","Not a valid keybox"),3500); closeM(fmModal); return; }
      var fn=name.replace(/[^A-Za-z0-9._-]/g,"_"); if(!/\.xml$/i.test(fn)) fn+=".xml"; if(fn.toLowerCase()==="keybox.xml") fn="imported_"+fn;
      var MAN=AS+"/imported";
      ksuExec("mkdir -p "+shq(CFG)+" && cp -f "+shq(path)+" "+shq(CFG+"/"+fn)+" && chmod 600 "+shq(CFG+"/"+fn)+" && ( grep -qxF "+shq(fn)+" "+shq(MAN)+" 2>/dev/null || printf '%s\\n' "+shq(fn)+" >> "+shq(MAN)+" )").then(function(w){
        if(w.errno!==0){ toast(tr("kb_ent_imp_err","Import failed"),3500); closeM(fmModal); return; }
        closeM(fmModal); kbLibActivate(CFG+"/"+fn,fn);
      });
    });
  }
  function fmChoose(path,name){
    if(fmMode==="kbjson"){
      ksuExec("cat "+shq(path)).then(function(r){ var raw=r.stdout||""; var txt=raw.replace(/^\uFEFF/,"").replace(/^\s+/,"");
        if(txt.charAt(0)==="<"){ kbImportLocalXml(path,name); return; }
        try{ var t=JSON.parse(txt); if(!t||t.metadata!=="alwaysstrong_custom_keybox_config"||!Array.isArray(t.entries)) throw 0;
          var map=new Map(kbEntries().map(function(e){ return [e.name,e]; }));
          t.entries.forEach(function(e){ if(e&&e.name&&e.url&&/^https:\/\//.test(String(e.url))) map.set(String(e.name),{name:String(e.name),url:String(e.url),fmt:e.fmt==="xxd"?"xxd":"plain"}); });
          kbEntriesSave(Array.from(map.values())); renderKbEntries(); closeM(fmModal); toast(tr("kb_ent_imp_ok","Sources imported"),3000);
        }catch(x){ toast(tr("kb_ent_imp_err","Import failed"),3500); closeM(fmModal); } });
      return;
    }
    if(fmMode==="pif"){
      ksuExec("head -c 256 "+shq(path)+" 2>/dev/null | tr -d ' \\t\\r\\n' | cut -c1").then(function(a){ var first=(a.stdout||"").trim();
        ksuExec("grep -q '^FINGERPRINT=' "+shq(path)+" && echo 1 || echo 0").then(function(b){ var hasFp=(b.stdout||"").trim()==="1";
          if(first!=="{"&&!hasFp){ toast(tr("imp_none","Not a pif.json / pif.prop file"),4000); closeM(fmModal); return; }
          closeM(fmModal);
          ksuExec("grep -m1 '^MODEL=' "+shq(path)+" 2>/dev/null | cut -d= -f2- | tr -d '\"\\r'").then(function(mr){ var mdl=(mr.stdout||"").trim(); setHeroModel(mdl); setImpRowSel(mdl,name); });
          var fp=dkInput("fingerprint pixel refresh"); if(fp) fp.checked=false;
          if(impDel) impDel.hidden=false;
          // Honest Applying -> Applied/Failed (applyPif); local file, so ~17s (14 polls).
          applyPif("sh "+shq(MOD+"/import_pif.sh")+" "+shq(path), name, 56, "", name);
        }); });
      return;
    }
    ksuExec("head -c 4096 "+shq(path)+" 2>/dev/null | grep -qi -e Keybox -e AndroidAttestation && echo ok || echo bad").then(function(c){
      if((c.stdout||"").trim()!=="ok"){ toast(tr("ck_bad","Not a valid keybox"),3500); closeM(fmModal); return; }
      if(fmMode==="import"){
        var fn=name.replace(/[^A-Za-z0-9._-]/g,"_"); if(!/\.xml$/i.test(fn)) fn+=".xml"; if(fn.toLowerCase()==="keybox.xml") fn="imported_"+fn;
        var MAN=AS+"/imported";
        ksuExec("mkdir -p "+shq(CFG)+" && cp -f "+shq(path)+" "+shq(CFG+"/"+fn)+" && chmod 600 "+shq(CFG+"/"+fn)+" && ( grep -qxF "+shq(fn)+" "+shq(MAN)+" 2>/dev/null || printf '%s\\n' "+shq(fn)+" >> "+shq(MAN)+" )").then(function(){ closeM(fmModal); var cb=fmImportCb; fmImportCb=null; if(cb) cb(fn); toast(tr("t_kb_imported","Keybox imported:")+" "+fn.replace(/\.xml$/i,""),3000); });
        return;
      }
      ksuExec("mkdir -p "+shq(CFG)+" && cp -f "+shq(KEYBOX)+" "+shq(KEYBOX+".bak")+" 2>/dev/null; cp -f "+shq(path)+" "+shq(KEYBOX)+" && chmod 600 "+shq(KEYBOX)+" && sh "+shq(STORE)+" state-set keybox_name "+shq(name)).then(function(){ closeM(fmModal);
        var h=q('#ckPick .txt .h'), s=q('#ckPick .txt .s'); if(h) h.textContent=name.replace(/\.xml$/i,""); if(s) s.textContent=tr("ck_selk","Selected keybox");
        if(ckDel) ckDel.hidden=false; if(__lastS){ __lastS.custom_keybox="1"; __lastS.kb="1|"; __lastS.keybox_name=name; paintKbMini(__lastS); paintMfrUI(__lastS,__lastDoc); } ckRefresh(); fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); toast(tr("t_kb_selected","Keybox selected:")+" "+name,3000); });
    });
  }
  function ckRefresh(){ ksuExec("if [ -s "+shq(KEYBOX)+" ]; then echo \"$(wc -c < "+shq(KEYBOX)+")|$(sed -n 's/^keybox_name=//p' "+shq(AS+"/state")+" 2>/dev/null | head -1)\"; else echo '0|'; fi").then(function(r){ var parts=(r.stdout||"0|").trim().split("|"); var bytes=parseInt(parts[0],10)||0; var nm=parts[1]||""; var s=q('#ckPick .txt .s'),h=q('#ckPick .txt .h'); if(bytes>0&&h&&s){ h.textContent=(nm||"keybox.xml").replace(/\.xml$/i,""); s.textContent=tr("ck_selk","Selected keybox"); } if(bytes>0&&ckDel) ckDel.hidden=false; }); }

  // custom-keybox file pick (Keybox card row)
  var ckPickRow=document.getElementById("ckPick"); if(ckPickRow) ckPickRow.addEventListener("click",function(){ openKblib(); });
  function miniTap(el,fn){ if(!el) return; el.addEventListener("click",fn); el.addEventListener("keydown",function(e){ if(e.key==="Enter"||e.key===" "){ e.preventDefault(); fn(); } }); }
  miniTap(document.getElementById("miniKb"),function(){ openKblib(); });
  miniTap(document.getElementById("miniFp"),function(){
    var at=q('.tab[data-pg="pgAdv"]'); if(at&&!at.classList.contains("on")) at.click();
    if(betaHead&&!betaHead.classList.contains("open")) betaHead.click();
    setTimeout(function(){ if(betaHead&&betaHead.scrollIntoView) betaHead.scrollIntoView({behavior:"smooth",block:"start"}); },80);
  });

  // import fingerprint (Advanced)
  var importRow=dkRow("import fingerprint pif json prop"); if(importRow) importRow.addEventListener("click",function(){ fmOpen("pif"); });

  // reset to defaults (Advanced)
  var rstModal=document.getElementById("rstModal");
  var resetRow=dkRow("reset defaults"); if(resetRow) resetRow.addEventListener("click",function(){ openM(rstModal); });
  document.getElementById("rstClose").addEventListener("click",function(){ closeM(rstModal); });
  document.getElementById("rstCancel").addEventListener("click",function(){ closeM(rstModal); });
  rstModal.addEventListener("click",function(e){ if(e.target===rstModal) closeM(rstModal); });
  document.getElementById("rstOk").addEventListener("click",function(){ var ok=document.getElementById("rstOk"); ok.disabled=true;
    ksuExec('sh '+shq(MOD+"/reset_defaults.sh")+' 2>&1').then(function(r){ closeM(rstModal); ok.disabled=false;
      if(r.errno===0&&/OK/.test(r.stdout||"")){ toast(tr("rst_done","Defaults restored, Action running"),2500); setTimeout(function(){ location.reload(); },1200); }
      else toast(tr("rst_fail","Reset failed, run reset_defaults.sh via root shell"),3500); }); });


  // ---- i18n: translate the UI labels; English keeps the mock text ----
  var AS_I={
    en:{t_kb_deleted:"Keybox deleted",fm_s_name:"Name",fm_s_date:"Date",fm_s_size:"Size",fm_s_type:"Type",fm_all:"All files",u_min:"min",u_h:"h",v_auto:"auto",spoofing:"Spoofing",kb_auto:"Auto check",t_applied:"Applied ✅",t_applying:"Applying",t_back_kb:"Back to automatic keybox",t_back_fp:"Back to automatic fingerprint",t_applied_next:"Applied on next refresh",t_log_timeout:"Log collection timed out",t_kb_imported:"Keybox imported:",t_kb_selected:"Keybox selected:",ck_selk:"Selected keybox",t_no_apps:"No apps",fm_sel_fp:"Select fingerprint",fm_sel_kb:"Select keybox",wv_run:"Run",wv_running:"Running…",wv_tap_again:"Tap again",wv_perm:"PERMANENT and cannot be reverted. Tap again to confirm.",wv_installed:"L1 keybox installed. Reinstall Netflix to apply.",wv_failed:"Failed, see logs",wv_ok:"Widevine L1 keybox installed",wv_fail_toast:"Widevine fix failed",wv_unsup:"Not supported on this device",wv_unsup2:"KmInstallKeybox not present, this device is not supported",sec_auto:"Automatic",sec_set:"Settings",sec_comm:"Community & support",sec_fpsrc:"Fingerprint source",sec_media:"Media",sec_target:"Targeting",wv_t:"Widevine L1 fix",wv_s:"Qualcomm only · tap to restore L1",at_t:"Auto targeting",at_s:"Add newly installed apps to the target list automatically",iv_title:"Check interval",iv_desc:"How often DoctorStrong re-checks the keybox and fingerprint.",iv_min:"Minutes",done:"Done",cfg_mode:"Attestation mode",cfg_auto_s:"Let the keystore decide",cfg_gen_s:"Build the whole certificate chain",cfg_hack_s:"Patch only the leaf certificate",cfg_default:"Default",kbp_sel:"Select",add:"Add",pkg_desc:"Add a package that isn't listed, by its application id.",fm_title:"Select file",beta_t:"Beta fingerprints",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Fill from fingerprint",patch_desc:"The attested patch follows the fingerprint. Override a partition only if an app needs it.",spp_s2:"Set the system patch to the attested value",tgt_s:"Apps, mode, keybox & security patch",logs_s:"Save a diagnostic bundle",comm_s1:"Telegram channel · keyboxes & updates",comm_s2:"Telegram · news & support",coffee_t:"Buy me a coffee",coffee_s:"Support development",lang_title:"Language",auto:"Configuration",fp_t:"Fingerprint",fp_s:"Automatic Pixel Canary refresh",kb_t:"Keybox",kb_s:"Auto check, writes only if newer",status:"Keybox status",ind_t:"Status indicator",ind_s:"Show status prefix in description",rs_t:"Block ROM spoof",rs_s:"Disable PixelProps / pihooks engines",int_t:"Check every",donate:"Donate",ckbx:"Custom keybox",ck_t:"Custom keybox",ck_s:"Use your own keybox, auto-fetch off",ck_pick:"Select keybox file",ck_none:"No file selected",ck_have:"keybox.xml",ck_bad:"Not a valid keybox",ck_sel:"Selected keybox:",fm_new:"Newest",fm_old:"Oldest",fm_empty:"Empty folder",fm_cancel:"Cancel",pak:"Target apps",pak_t:"Target apps",pak_s:"Choose apps, mode & keybox",pak_search:"Search apps",pak_default:"Default keybox",pak_import:"Import keybox file…",pak_mode:"Mode",pak_auto:"Auto",pak_auto_s:"Let DoctorStrong decide",pak_gen:"Generate",pak_gen_s:"Generate the full cert chain (!)",pak_hack:"Hack",pak_hack_s:"Hack the leaf cert (?)",pak_keybox:"Keybox",pak_apply:"Apply",pak_ok:"OK",logs:"Collect logs",logs_run:"Collecting…",logs_done:"Saved:",logs_fail:"Failed, run via root shell",logs_slow:"Still running, check /sdcard",tab_main:"Configuration",tab_adv:"Advanced",adv:"Advanced",spoofvars:"Spoof variables",pak_menu:"Menu",pak_selall:"Select all",pak_unnec:"Deselect unnecessary",pak_add_dlg:"Add custom package",pak_add_ph2:"package.name",pak_selall_done:"All apps selected",pak_unnec_done:"Deselected unnecessary apps",adv_note:"These are for edge cases. Leave them default unless an app needs it, the defaults are what pass STRONG.",theme:"Theme",th_sys:"System",th_light:"Light",th_dark:"Dark",ind_fetch:"Fetching status…",ind_ok:"Status indicator restored",ind_fail:"Status not fetched, no connection? The hourly check adds it back",spf_t:"Spoof system props",spf_s:"Turn off if a wallet/bank app fails",imp_t:"Import fingerprint",imp_s:"Load a pif.json or pif.prop file",hrm_t:"Hide ROM identity",hrm_s:"Also hides ROM version & fast-charge toggle",spp_t:"Spoof security patch",spp_s:"Also write the patch to the device props (Settings & apps); off keeps the real date",patch:"Security patch",psys_t:"System",pven_t:"Vendor",pboot_t:"Boot",patch_note:"Leave a field empty for the automatic latest date. Format YYYY-MM-DD.",patch_bad:"Use YYYY-MM-DD, or leave empty for automatic",getp_t:"Get security patch",getp_s:"Fill the fields from the active fingerprint",getp_ok:"Security patch set:",getp_none:"No patch in the active fingerprint, set one first",applied:"Applied, restarting Play Integrity",imp_run:"Importing…",imp_ok:"Fingerprint imported",imp_bad:"Import failed",imp_none:"Not a pif.json / pif.prop file",pak_add:"Add custom package",pak_add_ph:"com.example.app",pak_add_bad:"Enter a valid package name",rst:"Reset",rst_t:"Reset to defaults",rst_s:"Undo every toggle here and re-run Action",rst_dlg:"Reset to defaults?",rst_body:"All toggles, spoof variables, the check interval and custom packages go back to the fresh-install defaults, and the fetched fingerprint replaces an imported one. Your keybox and per-app keybox assignments are kept. Action then runs again.",rst_ok:"Reset",rst_done:"Defaults restored, Action running",rst_fail:"Reset failed, run reset_defaults.sh via root shell"},
    tr:{t_kb_deleted:"Keybox silindi",fm_s_name:"Ad",fm_s_date:"Tarih",fm_s_size:"Boyut",fm_s_type:"Tür",fm_all:"Tüm dosyalar",u_min:"dk",u_h:"sa",v_auto:"oto",spoofing:"Taklit",kb_auto:"Otomatik kontrol",t_applied:"Uygulandı ✅",t_applying:"Uygulanıyor",t_back_kb:"Otomatik keybox'a dönüldü",t_back_fp:"Otomatik fingerprint'e dönüldü",t_applied_next:"Sonraki yenilemede uygulanır",t_log_timeout:"Log toplama zaman aşımına uğradı",t_kb_imported:"Keybox içe aktarıldı:",t_kb_selected:"Keybox seçildi:",ck_selk:"Seçili keybox",t_no_apps:"Uygulama yok",fm_sel_fp:"Fingerprint seç",fm_sel_kb:"Keybox seç",wv_run:"Çalıştır",wv_running:"Çalışıyor…",wv_tap_again:"Tekrar dokun",wv_perm:"KALICIDIR ve geri alınamaz. Onaylamak için tekrar dokun.",wv_installed:"L1 keybox kuruldu. Uygulamak için Netflix'i yeniden kur.",wv_failed:"Başarısız, loglara bak",wv_ok:"Widevine L1 keybox kuruldu",wv_fail_toast:"Widevine düzeltmesi başarısız",wv_unsup:"Bu cihazda desteklenmiyor",wv_unsup2:"KmInstallKeybox yok, bu cihaz desteklenmiyor",sec_auto:"Otomatik",sec_set:"Ayarlar",sec_comm:"Topluluk & destek",sec_fpsrc:"Fingerprint kaynağı",sec_media:"Medya",sec_target:"Hedefleme",wv_t:"Widevine L1 düzeltmesi",wv_s:"Yalnızca Qualcomm · L1 için dokun",at_t:"Otomatik hedefleme",at_s:"Yeni kurulan uygulamaları hedef listesine otomatik ekle",iv_title:"Kontrol aralığı",iv_desc:"DoctorStrong'un keybox ve fingerprint'i ne sıklıkla yeniden kontrol edeceği.",iv_min:"Dakika",done:"Tamam",cfg_mode:"Attestation modu",cfg_auto_s:"Kararı keystore versin",cfg_gen_s:"Tüm sertifika zincirini oluştur",cfg_hack_s:"Yalnızca leaf sertifikayı yamala",cfg_default:"Varsayılan",kbp_sel:"Seç",add:"Ekle",pkg_desc:"Listede olmayan bir paketi uygulama kimliğiyle ekle.",fm_title:"Dosya seç",beta_t:"Beta fingerprint'ler",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Fingerprint'ten doldur",patch_desc:"Doğrulanan yama fingerprint'i izler. Bir bölümü yalnızca bir uygulama gerektirirse geçersiz kıl.",spp_s2:"Sistem yamasını attested değere eşitle",tgt_s:"Uygulama, mod, keybox & güvenlik yaması",logs_s:"Tanılama paketi kaydet",comm_s1:"Telegram kanalı · keybox'lar & güncellemeler",comm_s2:"Telegram · haber & destek",coffee_t:"Bana kahve ısmarla",coffee_s:"Geliştirmeyi destekle",lang_title:"Dil",auto:"Yapılandırma",fp_t:"Fingerprint",fp_s:"Otomatik Pixel Canary yenileme",kb_t:"Keybox",kb_s:"Otomatik kontrol, sadece yeniyse yazar",status:"Keybox durumu",ind_t:"Durum göstergesi",ind_s:"Açıklamada durum öneki göster",rs_t:"ROM spoofunu engelle",rs_s:"PixelProps / pihooks motorlarını kapat",int_t:"Kontrol aralığı",donate:"Bağış",ckbx:"Özel keybox",ck_t:"Özel keybox",ck_s:"Kendi keyboxını kullan, oto çekme kapalı",ck_pick:"Keybox dosyası seç",ck_none:"Dosya seçilmedi",ck_have:"keybox.xml",ck_bad:"Geçerli keybox değil",ck_sel:"Seçili keybox:",fm_new:"En yeni",fm_old:"En eski",fm_empty:"Boş klasör",fm_cancel:"İptal",pak:"Hedef uygulamalar",pak_t:"Hedef uygulamalar",pak_s:"Uygulama, mod & keybox seç",pak_search:"Uygulama ara",pak_default:"Varsayılan keybox",pak_import:"Keybox dosyası içe aktar…",pak_mode:"Mod",pak_auto:"Oto",pak_auto_s:"DoctorStrong karar versin",pak_gen:"Üret (Generate)",pak_gen_s:"Tüm sertifika zincirini üret (!)",pak_hack:"Hack",pak_hack_s:"Leaf sertifikayı değiştir (?)",pak_keybox:"Keybox",pak_apply:"Uygula",pak_ok:"Tamam",logs:"Log topla",logs_run:"Toplanıyor…",logs_done:"Kaydedildi:",logs_fail:"Başarısız, root shell'den çalıştır",logs_slow:"Hâlâ çalışıyor, /sdcard klasörüne bak",tab_main:"Yapılandırma",tab_adv:"Gelişmiş",adv:"Gelişmiş",spoofvars:"Spoof değişkenleri",pak_menu:"Menü",pak_selall:"Tümünü seç",pak_unnec:"Gereksizleri kaldır",pak_add_dlg:"Özel paket ekle",pak_add_ph2:"paket.adi",pak_selall_done:"Tüm uygulamalar seçildi",pak_unnec_done:"Gereksiz uygulamalar kaldırıldı",adv_note:"Bunlar istisnai durumlar içindir. Bir uygulama gerektirmedikçe varsayılan bırakın, STRONG'u geçiren varsayılanlardır.",theme:"Tema",th_sys:"Sistem",th_light:"Açık",th_dark:"Koyu",ind_fetch:"Durum alınıyor…",ind_ok:"Durum göstergesi geri geldi",ind_fail:"Durum alınamadı, internet yok mu? Saatlik kontrol geri ekler",spf_t:"Sistem proplarını spoofla",spf_s:"Cüzdan/banka uygulaman çalışmıyorsa kapat",imp_t:"Fingerprint içe aktar",imp_s:"pif.json veya pif.prop dosyası yükle",hrm_t:"ROM kimliğini gizle",hrm_s:"ROM sürümünü ve hızlı şarj anahtarını da gizler",spp_t:"Güvenlik yamasını spoofla",spp_s:"Yamayı cihaz özelliklerine de yazar (Ayarlar & uygulamalar); kapalıyken gerçek tarih kalır",patch:"Güvenlik yaması",psys_t:"System",pven_t:"Vendor",pboot_t:"Boot",patch_note:"Otomatik en güncel tarih için alanı boş bırakın. Biçim: YYYY-AA-GG.",patch_bad:"YYYY-AA-GG kullanın veya otomatik için boş bırakın",getp_t:"Güvenlik yamasını al",getp_s:"Alanları aktif fingerprint'ten doldur",getp_ok:"Güvenlik yaması:",getp_none:"Aktif fingerprint'te yama yok, önce fingerprint ayarla",applied:"Uygulandı, Play Integrity yeniden başlatılıyor",imp_run:"İçe aktarılıyor…",imp_ok:"Fingerprint içe aktarıldı",imp_bad:"İçe aktarma başarısız",imp_none:"pif.json / pif.prop dosyası değil",pak_add:"Özel paket ekle",pak_add_ph:"com.example.app",pak_add_bad:"Geçerli bir paket adı gir",rst:"Sıfırla",rst_t:"Varsayılanlara dön",rst_s:"Buradaki tüm ayarları geri al ve Action'ı yeniden çalıştır",rst_dlg:"Varsayılanlara dönülsün mü?",rst_body:"Tüm anahtarlar, spoof değişkenleri, kontrol aralığı ve özel paketler ilk kurulum değerlerine döner; indirilen fingerprint içe aktarılanın yerini alır. Keybox'ın ve uygulama başına keybox atamaların korunur. Ardından Action yeniden çalışır.",rst_ok:"Sıfırla",rst_done:"Varsayılanlar geri yüklendi, Action çalışıyor",rst_fail:"Sıfırlama başarısız, reset_defaults.sh'ı root kabuğundan çalıştır"},
    ru:{t_kb_deleted:"Keybox удалён",fm_s_name:"Имя",fm_s_date:"Дата",fm_s_size:"Размер",fm_s_type:"Тип",fm_all:"Все файлы",u_min:"мин",u_h:"ч",v_auto:"авто",spoofing:"Подмена",kb_auto:"Автопроверка",t_applied:"Применено ✅",t_applying:"Применение",t_back_kb:"Возврат к автоматическому keybox",t_back_fp:"Возврат к автоматическому fingerprint",t_applied_next:"Применится при следующем обновлении",t_log_timeout:"Сбор логов превысил время ожидания",t_kb_imported:"Keybox импортирован:",t_kb_selected:"Keybox выбран:",ck_selk:"Выбранный keybox",t_no_apps:"Нет приложений",fm_sel_fp:"Выбрать fingerprint",fm_sel_kb:"Выбрать keybox",wv_run:"Запустить",wv_running:"Выполняется…",wv_tap_again:"Нажмите ещё раз",wv_perm:"НЕОБРАТИМО, отменить нельзя. Нажмите ещё раз для подтверждения.",wv_installed:"L1 keybox установлен. Переустановите Netflix для применения.",wv_failed:"Ошибка, см. логи",wv_ok:"Widevine L1 keybox установлен",wv_fail_toast:"Исправление Widevine не удалось",wv_unsup:"Не поддерживается на этом устройстве",wv_unsup2:"KmInstallKeybox отсутствует, устройство не поддерживается",sec_auto:"Автоматически",sec_set:"Настройки",sec_comm:"Сообщество и поддержка",sec_fpsrc:"Источник fingerprint",sec_media:"Медиа",sec_target:"Таргетинг",wv_t:"Исправление Widevine L1",wv_s:"Только Qualcomm · нажмите для восстановления L1",at_t:"Авто-таргетинг",at_s:"Автоматически добавлять новые приложения в список целей",iv_title:"Интервал проверки",iv_desc:"Как часто DoctorStrong перепроверяет keybox и fingerprint.",iv_min:"Минуты",done:"Готово",cfg_mode:"Режим аттестации",cfg_auto_s:"Пусть решает keystore",cfg_gen_s:"Построить всю цепочку сертификатов",cfg_hack_s:"Патчить только листовой сертификат",cfg_default:"По умолчанию",kbp_sel:"Выбрать",add:"Добавить",pkg_desc:"Добавьте пакет, которого нет в списке, по его app id.",fm_title:"Выбрать файл",beta_t:"Бета-fingerprint'ы",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Заполнить из fingerprint",patch_desc:"Аттестованный патч следует за fingerprint. Переопределяйте раздел только если это нужно приложению.",spp_s2:"Записать системный патч как аттестованный",tgt_s:"Приложения, режим, keybox и патч",logs_s:"Сохранить диагностический пакет",comm_s1:"Telegram-канал · keybox'ы и обновления",comm_s2:"Telegram · новости и поддержка",coffee_t:"Купи мне кофе",coffee_s:"Поддержать разработку",lang_title:"Язык",auto:"Автообновление",fp_t:"Fingerprint",fp_s:"Ежечасно с Pixel Canary",kb_t:"Keybox",kb_s:"Ежечасно проверка, запись только если новее",status:"Статус keybox",ind_t:"Индикатор",ind_s:"Показывать префикс в описании",rs_t:"Блок ROM-спуфа",rs_s:"Отключить PixelProps / pihooks",int_t:"Интервал",donate:"Поддержать",ckbx:"Свой keybox",ck_t:"Свой keybox",ck_s:"Использовать свой keybox, автозагрузка выключена",ck_pick:"Выбрать файл keybox",ck_none:"Файл не выбран",ck_have:"keybox.xml",ck_bad:"Недействительный keybox",ck_sel:"Выбранный keybox:",fm_new:"Сначала новые",fm_old:"Сначала старые",fm_empty:"Пустая папка",fm_cancel:"Отмена",pak:"Целевые приложения",pak_t:"Целевые приложения",pak_s:"Приложения, режим и keybox",pak_search:"Поиск приложений",pak_default:"Keybox по умолчанию",pak_import:"Импорт файла keybox…",pak_mode:"Режим",pak_auto:"Авто",pak_auto_s:"Пусть решает DoctorStrong",pak_gen:"Генерация",pak_gen_s:"Сгенерировать всю цепочку сертификатов (!)",pak_hack:"Hack",pak_hack_s:"Подменить листовой сертификат (?)",pak_keybox:"Keybox",pak_apply:"Применить",pak_ok:"ОК",logs:"Собрать логи",logs_run:"Сбор…",logs_done:"Сохранено:",logs_fail:"Ошибка, запустите через root shell",logs_slow:"Ещё выполняется, см. /sdcard",tab_main:"Настройки",tab_adv:"Дополнительно",adv:"Дополнительно",spoofvars:"Переменные spoof",pak_menu:"Меню",pak_selall:"Выбрать все",pak_unnec:"Снять ненужные",pak_add_dlg:"Добавить пакет",pak_add_ph2:"имя.пакета",pak_selall_done:"Все приложения выбраны",pak_unnec_done:"Ненужные приложения сняты",adv_note:"Это для особых случаев. Оставьте значения по умолчанию, пока приложению не нужно иное, именно они дают STRONG.",theme:"Тема",th_sys:"Системная",th_light:"Светлая",th_dark:"Тёмная",ind_fetch:"Получение статуса…",ind_ok:"Индикатор статуса восстановлен",ind_fail:"Статус не получен, нет сети? Ежечасная проверка вернёт его",spf_t:"Подменять системные props",spf_s:"Выключите, если кошелёк или банк не работает",imp_t:"Импорт fingerprint",imp_s:"Загрузить файл pif.json или pif.prop",hrm_t:"Скрыть идентичность ROM",hrm_s:"Также скрывает версию ROM и переключатель быстрой зарядки",spp_t:"Подменять патч безопасности",spp_s:"Держит дату системного патча равной аттестованной, при выключении после перезагрузки вернётся реальная",applied:"Применено, перезапуск Play Integrity",imp_run:"Импорт…",imp_ok:"Fingerprint импортирован",imp_bad:"Импорт не удался",imp_none:"Это не файл pif.json / pif.prop",pak_add:"Добавить пакет",pak_add_ph:"com.example.app",pak_add_bad:"Введите корректное имя пакета",rst:"Сброс",rst_t:"Сбросить настройки",rst_s:"Отменить все переключатели и снова запустить Action",rst_dlg:"Сбросить настройки?",rst_body:"Все переключатели, spoof-переменные, интервал проверки и пользовательские пакеты вернутся к значениям по умолчанию, а загруженный fingerprint заменит импортированный. Keybox и назначения keybox для приложений сохраняются. Затем Action запустится снова.",rst_ok:"Сбросить",rst_done:"Настройки сброшены, Action выполняется",rst_fail:"Сброс не удался, запустите reset_defaults.sh из root-shell"},
    es:{t_kb_deleted:"Keybox eliminado",fm_s_name:"Nombre",fm_s_date:"Fecha",fm_s_size:"Tamaño",fm_s_type:"Tipo",fm_all:"Todos los archivos",u_min:"min",u_h:"h",v_auto:"auto",spoofing:"Simulando",kb_auto:"Comprobación automática",t_applied:"Aplicado ✅",t_applying:"Aplicando",t_back_kb:"Vuelta al keybox automático",t_back_fp:"Vuelta al fingerprint automático",t_applied_next:"Se aplica en la próxima actualización",t_log_timeout:"La recogida de registros expiró",t_kb_imported:"Keybox importado:",t_kb_selected:"Keybox seleccionado:",ck_selk:"Keybox seleccionado",t_no_apps:"Sin apps",fm_sel_fp:"Seleccionar fingerprint",fm_sel_kb:"Seleccionar keybox",wv_run:"Ejecutar",wv_running:"Ejecutando…",wv_tap_again:"Toca otra vez",wv_perm:"PERMANENTE y no se puede revertir. Toca otra vez para confirmar.",wv_installed:"Keybox L1 instalado. Reinstala Netflix para aplicar.",wv_failed:"Falló, mira los registros",wv_ok:"Keybox Widevine L1 instalado",wv_fail_toast:"El arreglo de Widevine falló",wv_unsup:"No compatible con este dispositivo",wv_unsup2:"KmInstallKeybox no está presente; este dispositivo no es compatible",sec_auto:"Automático",sec_set:"Ajustes",sec_comm:"Comunidad y soporte",sec_fpsrc:"Fuente del fingerprint",sec_media:"Multimedia",sec_target:"Segmentación",wv_t:"Arreglo de Widevine L1",wv_s:"Solo Qualcomm · toca para restaurar L1",at_t:"Segmentación automática",at_s:"Añadir automáticamente las apps recién instaladas a la lista de objetivos",iv_title:"Intervalo de comprobación",iv_desc:"Con qué frecuencia DoctorStrong revisa el keybox y el fingerprint.",iv_min:"Minutos",done:"Hecho",cfg_mode:"Modo de atestación",cfg_auto_s:"Deja que decida el keystore",cfg_gen_s:"Construir toda la cadena de certificados",cfg_hack_s:"Parchear solo el certificado hoja",cfg_default:"Predeterminado",kbp_sel:"Seleccionar",add:"Añadir",pkg_desc:"Añade un paquete que no esté en la lista, por su id de aplicación.",fm_title:"Seleccionar archivo",beta_t:"Fingerprints beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Rellenar desde el fingerprint",patch_desc:"El parche atestiguado sigue al fingerprint. Anula una partición solo si una app lo necesita.",spp_s2:"Igualar la atestación al fingerprint",tgt_s:"Apps, modo, keybox y parche",logs_s:"Guardar un paquete de diagnóstico",comm_s1:"Canal de Telegram · keyboxes y novedades",comm_s2:"Telegram · noticias y soporte",coffee_t:"Invítame a un café",coffee_s:"Apoyar el desarrollo",lang_title:"Idioma",auto:"Actualización automática",fp_t:"Fingerprint",fp_s:"Refresco horario desde Pixel Canary",kb_t:"Keybox",kb_s:"Comprobación horaria, escribe solo si es nuevo",status:"Estado del keybox",ind_t:"Indicador",ind_s:"Mostrar prefijo de estado en la descripción",rs_t:"Bloquear ROM spoof",rs_s:"Desactivar PixelProps / pihooks",int_t:"Intervalo",donate:"Donar",ckbx:"Keybox propio",ck_t:"Keybox propio",ck_s:"Usa tu propio keybox, descarga automática desactivada",ck_pick:"Elegir archivo keybox",ck_none:"Ningún archivo seleccionado",ck_have:"keybox.xml",ck_bad:"No es un keybox válido",ck_sel:"Keybox seleccionado:",fm_new:"Más nuevos",fm_old:"Más antiguos",fm_empty:"Carpeta vacía",fm_cancel:"Cancelar",pak:"Apps objetivo",pak_t:"Apps objetivo",pak_s:"Elige apps, modo y keybox",pak_search:"Buscar apps",pak_default:"Keybox predeterminado",pak_import:"Importar archivo keybox…",pak_mode:"Modo",pak_auto:"Auto",pak_auto_s:"Que decida DoctorStrong",pak_gen:"Generar",pak_gen_s:"Generar toda la cadena de certificados (!)",pak_hack:"Hack",pak_hack_s:"Modificar el certificado hoja (?)",pak_keybox:"Keybox",pak_apply:"Aplicar",pak_ok:"OK",logs:"Recoger registros",logs_run:"Recogiendo…",logs_done:"Guardado:",logs_fail:"Falló, ejecuta desde una shell root",logs_slow:"Aún en curso, mira en /sdcard",tab_main:"Configuración",tab_adv:"Avanzado",adv:"Avanzado",spoofvars:"Variables de spoof",pak_menu:"Menú",pak_selall:"Seleccionar todo",pak_unnec:"Quitar las innecesarias",pak_add_dlg:"Añadir paquete",pak_add_ph2:"nombre.paquete",pak_selall_done:"Todas las apps seleccionadas",pak_unnec_done:"Apps innecesarias deseleccionadas",adv_note:"Esto es para casos límite. Déjalo como está salvo que una app lo necesite, los valores predeterminados son los que pasan STRONG.",theme:"Tema",th_sys:"Sistema",th_light:"Claro",th_dark:"Oscuro",ind_fetch:"Obteniendo estado…",ind_ok:"Indicador de estado restaurado",ind_fail:"Estado no obtenido, ¿sin conexión? La comprobación horaria lo devuelve",spf_t:"Falsear props del sistema",spf_s:"Desactívalo si falla una app de banco o cartera",imp_t:"Importar fingerprint",imp_s:"Carga un archivo pif.json o pif.prop",hrm_t:"Ocultar identidad de la ROM",hrm_s:"También oculta la versión de la ROM y la carga rápida",spp_t:"Falsear parche de seguridad",spp_s:"Mantiene la fecha del parche igual a la atestiguada, al desactivarlo vuelve la real tras reiniciar",applied:"Aplicado, reiniciando Play Integrity",imp_run:"Importando…",imp_ok:"Fingerprint importado",imp_bad:"Fallo al importar",imp_none:"No es un archivo pif.json / pif.prop",pak_add:"Añadir paquete",pak_add_ph:"com.example.app",pak_add_bad:"Escribe un nombre de paquete válido",rst:"Restablecer",rst_t:"Restablecer valores predeterminados",rst_s:"Deshacer todos los ajustes de aquí y volver a ejecutar Action",rst_dlg:"¿Restablecer valores predeterminados?",rst_body:"Todos los interruptores, las variables de spoof, el intervalo de comprobación y los paquetes personalizados vuelven a los valores de instalación, y el fingerprint descargado reemplaza al importado. Tu keybox y las asignaciones por app se conservan. Después Action se ejecuta de nuevo.",rst_ok:"Restablecer",rst_done:"Valores restablecidos, Action en marcha",rst_fail:"Fallo al restablecer, ejecuta reset_defaults.sh desde una shell root"},
    pt:{t_kb_deleted:"Keybox excluído",fm_s_name:"Nome",fm_s_date:"Data",fm_s_size:"Tamanho",fm_s_type:"Tipo",fm_all:"Todos os arquivos",u_min:"min",u_h:"h",v_auto:"auto",spoofing:"A simular",kb_auto:"Verificação automática",t_applied:"Aplicado ✅",t_applying:"A aplicar",t_back_kb:"De volta ao keybox automático",t_back_fp:"De volta ao fingerprint automático",t_applied_next:"Aplicado na próxima atualização",t_log_timeout:"A recolha de logs expirou",t_kb_imported:"Keybox importado:",t_kb_selected:"Keybox selecionado:",ck_selk:"Keybox selecionado",t_no_apps:"Sem apps",fm_sel_fp:"Selecionar fingerprint",fm_sel_kb:"Selecionar keybox",wv_run:"Executar",wv_running:"A executar…",wv_tap_again:"Toque de novo",wv_perm:"PERMANENTE e não pode ser revertido. Toque de novo para confirmar.",wv_installed:"Keybox L1 instalado. Reinstala o Netflix para aplicar.",wv_failed:"Falhou, veja os logs",wv_ok:"Keybox Widevine L1 instalado",wv_fail_toast:"A correção do Widevine falhou",wv_unsup:"Não suportado neste dispositivo",wv_unsup2:"KmInstallKeybox ausente; este dispositivo não é suportado",sec_auto:"Automático",sec_set:"Definições",sec_comm:"Comunidade e suporte",sec_fpsrc:"Fonte do fingerprint",sec_media:"Multimédia",sec_target:"Segmentação",wv_t:"Correção Widevine L1",wv_s:"Apenas Qualcomm · toque para restaurar L1",at_t:"Segmentação automática",at_s:"Adicionar automaticamente apps recém-instaladas à lista de alvos",iv_title:"Intervalo de verificação",iv_desc:"Com que frequência o DoctorStrong verifica o keybox e o fingerprint.",iv_min:"Minutos",done:"Concluído",cfg_mode:"Modo de atestação",cfg_auto_s:"Deixe o keystore decidir",cfg_gen_s:"Construir toda a cadeia de certificados",cfg_hack_s:"Corrigir apenas o certificado folha",cfg_default:"Padrão",kbp_sel:"Selecionar",add:"Adicionar",pkg_desc:"Adicione um pacote que não está na lista, pelo seu id de aplicação.",fm_title:"Selecionar ficheiro",beta_t:"Fingerprints beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Preencher a partir do fingerprint",patch_desc:"O patch atestado segue o fingerprint. Substitua uma partição só se uma app precisar.",spp_s2:"Igualar a atestação ao fingerprint",tgt_s:"Apps, modo, keybox e patch",logs_s:"Guardar um pacote de diagnóstico",comm_s1:"Canal do Telegram · keyboxes e novidades",comm_s2:"Telegram · novidades e suporte",coffee_t:"Paga-me um café",coffee_s:"Apoiar o desenvolvimento",lang_title:"Idioma",auto:"Atualização automática",fp_t:"Fingerprint",fp_s:"Atualização horária do Pixel Canary",kb_t:"Keybox",kb_s:"Verificação horária, grava só se for novo",status:"Status do keybox",ind_t:"Indicador",ind_s:"Mostrar prefixo de status na descrição",rs_t:"Bloquear ROM spoof",rs_s:"Desativar PixelProps / pihooks",int_t:"Intervalo",donate:"Doar",ckbx:"Keybox próprio",ck_t:"Keybox próprio",ck_s:"Usa o teu keybox, download automático desligado",ck_pick:"Escolher ficheiro keybox",ck_none:"Nenhum ficheiro selecionado",ck_have:"keybox.xml",ck_bad:"Keybox inválido",ck_sel:"Keybox selecionado:",fm_new:"Mais recentes",fm_old:"Mais antigos",fm_empty:"Pasta vazia",fm_cancel:"Cancelar",pak:"Apps alvo",pak_t:"Apps alvo",pak_s:"Escolhe apps, modo e keybox",pak_search:"Procurar apps",pak_default:"Keybox padrão",pak_import:"Importar ficheiro keybox…",pak_mode:"Modo",pak_auto:"Auto",pak_auto_s:"Deixa o DoctorStrong decidir",pak_gen:"Gerar",pak_gen_s:"Gerar toda a cadeia de certificados (!)",pak_hack:"Hack",pak_hack_s:"Alterar o certificado folha (?)",pak_keybox:"Keybox",pak_apply:"Aplicar",pak_ok:"OK",logs:"Coletar logs",logs_run:"Coletando…",logs_done:"Salvo:",logs_fail:"Falhou, execute via shell root",logs_slow:"Ainda em execução, veja /sdcard",tab_main:"Configuração",tab_adv:"Avançado",adv:"Avançado",spoofvars:"Variáveis de spoof",pak_menu:"Menu",pak_selall:"Selecionar tudo",pak_unnec:"Remover as desnecessárias",pak_add_dlg:"Adicionar pacote",pak_add_ph2:"nome.pacote",pak_selall_done:"Todas as apps selecionadas",pak_unnec_done:"Apps desnecessárias removidas",adv_note:"Isto é para casos raros. Deixa nos valores padrão a não ser que uma app precise, são os padrões que passam STRONG.",theme:"Tema",th_sys:"Sistema",th_light:"Claro",th_dark:"Escuro",ind_fetch:"A obter estado…",ind_ok:"Indicador de estado reposto",ind_fail:"Estado não obtido, sem ligação? A verificação horária repõe-o",spf_t:"Falsificar props do sistema",spf_s:"Desliga se uma app de banco ou carteira falhar",imp_t:"Importar fingerprint",imp_s:"Carrega um ficheiro pif.json ou pif.prop",hrm_t:"Ocultar identidade da ROM",hrm_s:"Oculta também a versão da ROM e o carregamento rápido",spp_t:"Falsificar patch de segurança",spp_s:"Mantém a data do patch igual à atestada, desligado mostra a real após reiniciar",applied:"Aplicado, a reiniciar o Play Integrity",imp_run:"A importar…",imp_ok:"Fingerprint importado",imp_bad:"Falha ao importar",imp_none:"Não é um ficheiro pif.json / pif.prop",pak_add:"Adicionar pacote",pak_add_ph:"com.example.app",pak_add_bad:"Escreve um nome de pacote válido",rst:"Redefinir",rst_t:"Restaurar padrões",rst_s:"Desfazer todos os ajustes daqui e executar o Action novamente",rst_dlg:"Restaurar padrões?",rst_body:"Todos os interruptores, variáveis de spoof, o intervalo de verificação e os pacotes personalizados voltam aos padrões de instalação, e o fingerprint baixado substitui um importado. Seu keybox e as atribuições por app são mantidos. Em seguida o Action roda de novo.",rst_ok:"Redefinir",rst_done:"Padrões restaurados, Action em execução",rst_fail:"Falha ao redefinir, execute reset_defaults.sh em um shell root"},
    de:{t_kb_deleted:"Keybox gelöscht",fm_s_name:"Name",fm_s_date:"Datum",fm_s_size:"Größe",fm_s_type:"Typ",fm_all:"Alle Dateien",u_min:"Min",u_h:"Std",v_auto:"auto",spoofing:"Tarnt als",kb_auto:"Auto-Prüfung",t_applied:"Übernommen ✅",t_applying:"Wird übernommen",t_back_kb:"Zurück zur automatischen Keybox",t_back_fp:"Zurück zum automatischen Fingerprint",t_applied_next:"Wird bei der nächsten Aktualisierung übernommen",t_log_timeout:"Log-Sammlung hat das Zeitlimit überschritten",t_kb_imported:"Keybox importiert:",t_kb_selected:"Keybox ausgewählt:",ck_selk:"Gewählte Keybox",t_no_apps:"Keine Apps",fm_sel_fp:"Fingerprint wählen",fm_sel_kb:"Keybox wählen",wv_run:"Ausführen",wv_running:"Läuft…",wv_tap_again:"Nochmal tippen",wv_perm:"DAUERHAFT und nicht umkehrbar. Zum Bestätigen nochmal tippen.",wv_installed:"L1-Keybox installiert. Netflix neu installieren, um es anzuwenden.",wv_failed:"Fehlgeschlagen, siehe Logs",wv_ok:"Widevine-L1-Keybox installiert",wv_fail_toast:"Widevine-Fix fehlgeschlagen",wv_unsup:"Auf diesem Gerät nicht unterstützt",wv_unsup2:"KmInstallKeybox nicht vorhanden, dieses Gerät wird nicht unterstützt",sec_auto:"Automatisch",sec_set:"Einstellungen",sec_comm:"Community & Support",sec_fpsrc:"Fingerprint-Quelle",sec_media:"Medien",sec_target:"Zielauswahl",wv_t:"Widevine-L1-Fix",wv_s:"Nur Qualcomm · zum Wiederherstellen von L1 tippen",at_t:"Auto-Zielauswahl",at_s:"Neu installierte Apps automatisch zur Zielliste hinzufügen",iv_title:"Prüfintervall",iv_desc:"Wie oft DoctorStrong Keybox und Fingerprint erneut prüft.",iv_min:"Minuten",done:"Fertig",cfg_mode:"Attestierungsmodus",cfg_auto_s:"Den Keystore entscheiden lassen",cfg_gen_s:"Ganze Zertifikatskette erstellen",cfg_hack_s:"Nur das Leaf-Zertifikat patchen",cfg_default:"Standard",kbp_sel:"Auswählen",add:"Hinzufügen",pkg_desc:"Ein nicht gelistetes Paket über seine App-ID hinzufügen.",fm_title:"Datei wählen",beta_t:"Beta-Fingerprints",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Aus Fingerprint füllen",patch_desc:"Der attestierte Patch folgt dem Fingerprint. Eine Partition nur überschreiben, wenn eine App es braucht.",spp_s2:"Attestierung an den Fingerprint angleichen",tgt_s:"Apps, Modus, Keybox & Patch",logs_s:"Ein Diagnosepaket speichern",comm_s1:"Telegram-Kanal · Keyboxes & Updates",comm_s2:"Telegram · News & Support",coffee_t:"Spendier mir einen Kaffee",coffee_s:"Entwicklung unterstützen",lang_title:"Sprache",auto:"Auto-Update",fp_t:"Fingerprint",fp_s:"Stündliche Pixel-Canary-Aktualisierung",kb_t:"Keybox",kb_s:"Stündlich prüfen, nur bei Neuerem schreiben",status:"Keybox-Status",ind_t:"Statusanzeige",ind_s:"Statuspräfix in der Beschreibung",rs_t:"ROM-Spoof blockieren",rs_s:"PixelProps / pihooks deaktivieren",int_t:"Intervall",donate:"Spenden",ckbx:"Eigene Keybox",ck_t:"Eigene Keybox",ck_s:"Eigene Keybox verwenden, Auto-Download aus",ck_pick:"Keybox-Datei wählen",ck_none:"Keine Datei gewählt",ck_have:"keybox.xml",ck_bad:"Keine gültige Keybox",ck_sel:"Gewählte Keybox:",fm_new:"Neueste",fm_old:"Älteste",fm_empty:"Leerer Ordner",fm_cancel:"Abbrechen",pak:"Ziel-Apps",pak_t:"Ziel-Apps",pak_s:"Apps, Modus & Keybox wählen",pak_search:"Apps suchen",pak_default:"Standard-Keybox",pak_import:"Keybox-Datei importieren…",pak_mode:"Modus",pak_auto:"Auto",pak_auto_s:"DoctorStrong entscheiden lassen",pak_gen:"Erzeugen",pak_gen_s:"Ganze Zertifikatskette erzeugen (!)",pak_hack:"Hack",pak_hack_s:"Leaf-Zertifikat verändern (?)",pak_keybox:"Keybox",pak_apply:"Übernehmen",pak_ok:"OK",logs:"Logs sammeln",logs_run:"Sammle…",logs_done:"Gespeichert:",logs_fail:"Fehlgeschlagen, per Root-Shell ausführen",logs_slow:"Läuft noch, siehe /sdcard",tab_main:"Konfiguration",tab_adv:"Erweitert",adv:"Erweitert",spoofvars:"Spoof-Variablen",pak_menu:"Menü",pak_selall:"Alle auswählen",pak_unnec:"Unnötige abwählen",pak_add_dlg:"Paket hinzufügen",pak_add_ph2:"paket.name",pak_selall_done:"Alle Apps ausgewählt",pak_unnec_done:"Unnötige Apps abgewählt",adv_note:"Das ist für Sonderfälle. Lass die Standardwerte, solange keine App etwas anderes braucht, sie sind es, die STRONG bestehen.",theme:"Design",th_sys:"System",th_light:"Hell",th_dark:"Dunkel",ind_fetch:"Status wird geholt…",ind_ok:"Statusanzeige wiederhergestellt",ind_fail:"Status nicht geholt, keine Verbindung? Die stündliche Prüfung holt ihn nach",spf_t:"System-Props spoofen",spf_s:"Aus, wenn eine Wallet- oder Banking-App streikt",imp_t:"Fingerprint importieren",imp_s:"Eine pif.json- oder pif.prop-Datei laden",hrm_t:"ROM-Identität verbergen",hrm_s:"Verbirgt auch ROM-Version und Schnellladeschalter",spp_t:"Sicherheitspatch spoofen",spp_s:"Hält das System-Patchdatum gleich dem attestierten, aus zeigt nach einem Neustart das echte",applied:"Übernommen, Play Integrity wird neu gestartet",imp_run:"Importiere…",imp_ok:"Fingerprint importiert",imp_bad:"Import fehlgeschlagen",imp_none:"Keine pif.json- / pif.prop-Datei",pak_add:"Paket hinzufügen",pak_add_ph:"com.example.app",pak_add_bad:"Gib einen gültigen Paketnamen ein",rst:"Zurücksetzen",rst_t:"Auf Standard zurücksetzen",rst_s:"Alle Schalter hier zurücknehmen und Action erneut ausführen",rst_dlg:"Auf Standard zurücksetzen?",rst_body:"Alle Schalter, Spoof-Variablen, das Prüfintervall und eigene Pakete kehren zu den Installationsstandards zurück, der geladene Fingerprint ersetzt einen importierten. Deine Keybox und die Keybox-Zuweisungen pro App bleiben erhalten. Danach läuft Action erneut.",rst_ok:"Zurücksetzen",rst_done:"Standards wiederhergestellt, Action läuft",rst_fail:"Zurücksetzen fehlgeschlagen, reset_defaults.sh in einer Root-Shell ausführen"},
    fr:{t_kb_deleted:"Keybox supprimé",fm_s_name:"Nom",fm_s_date:"Date",fm_s_size:"Taille",fm_s_type:"Type",fm_all:"Tous les fichiers",u_min:"min",u_h:"h",v_auto:"auto",spoofing:"Imitation",kb_auto:"Vérif. auto",t_applied:"Appliqué ✅",t_applying:"Application",t_back_kb:"Retour au keybox automatique",t_back_fp:"Retour au fingerprint automatique",t_applied_next:"Appliqué à la prochaine actualisation",t_log_timeout:"La collecte des journaux a expiré",t_kb_imported:"Keybox importé :",t_kb_selected:"Keybox sélectionné :",ck_selk:"Keybox sélectionné",t_no_apps:"Aucune appli",fm_sel_fp:"Choisir un fingerprint",fm_sel_kb:"Choisir un keybox",wv_run:"Lancer",wv_running:"En cours…",wv_tap_again:"Touchez encore",wv_perm:"PERMANENT et irréversible. Touchez encore pour confirmer.",wv_installed:"Keybox L1 installé. Réinstallez Netflix pour appliquer.",wv_failed:"Échec, voir les journaux",wv_ok:"Keybox Widevine L1 installé",wv_fail_toast:"Le correctif Widevine a échoué",wv_unsup:"Non pris en charge sur cet appareil",wv_unsup2:"KmInstallKeybox absent, cet appareil n'est pas pris en charge",sec_auto:"Automatique",sec_set:"Paramètres",sec_comm:"Communauté & support",sec_fpsrc:"Source du fingerprint",sec_media:"Média",sec_target:"Ciblage",wv_t:"Correctif Widevine L1",wv_s:"Qualcomm uniquement · touchez pour restaurer L1",at_t:"Ciblage automatique",at_s:"Ajouter automatiquement les applis nouvellement installées à la liste des cibles",iv_title:"Intervalle de vérification",iv_desc:"À quelle fréquence DoctorStrong revérifie le keybox et le fingerprint.",iv_min:"Minutes",done:"Terminé",cfg_mode:"Mode d'attestation",cfg_auto_s:"Laisser le keystore décider",cfg_gen_s:"Construire toute la chaîne de certificats",cfg_hack_s:"Modifier seulement le certificat feuille",cfg_default:"Par défaut",kbp_sel:"Sélectionner",add:"Ajouter",pkg_desc:"Ajoutez un paquet absent de la liste, par son id d'application.",fm_title:"Choisir un fichier",beta_t:"Fingerprints beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Remplir depuis le fingerprint",patch_desc:"Le correctif attesté suit le fingerprint. Ne remplacez une partition que si une appli l'exige.",spp_s2:"Aligner l'attestation sur le fingerprint",tgt_s:"Applis, mode, keybox & correctif",logs_s:"Enregistrer un lot de diagnostic",comm_s1:"Canal Telegram · keyboxes & mises à jour",comm_s2:"Telegram · actus & support",coffee_t:"Offre-moi un café",coffee_s:"Soutenir le développement",lang_title:"Langue",auto:"Mise à jour auto",fp_t:"Fingerprint",fp_s:"Rafraîchissement horaire depuis Pixel Canary",kb_t:"Keybox",kb_s:"Vérification horaire, écrit seulement si plus récent",status:"Statut keybox",ind_t:"Indicateur",ind_s:"Afficher le préfixe d'état",rs_t:"Bloquer le spoof ROM",rs_s:"Désactiver PixelProps / pihooks",int_t:"Intervalle",donate:"Faire un don",ckbx:"Keybox personnelle",ck_t:"Keybox personnelle",ck_s:"Utiliser votre keybox, téléchargement auto désactivé",ck_pick:"Choisir un fichier keybox",ck_none:"Aucun fichier sélectionné",ck_have:"keybox.xml",ck_bad:"Keybox invalide",ck_sel:"Keybox sélectionnée :",fm_new:"Plus récents",fm_old:"Plus anciens",fm_empty:"Dossier vide",fm_cancel:"Annuler",pak:"Applis ciblées",pak_t:"Applis ciblées",pak_s:"Choisir applis, mode et keybox",pak_search:"Rechercher des applis",pak_default:"Keybox par défaut",pak_import:"Importer un fichier keybox…",pak_mode:"Mode",pak_auto:"Auto",pak_auto_s:"Laisser DoctorStrong décider",pak_gen:"Générer",pak_gen_s:"Générer toute la chaîne de certificats (!)",pak_hack:"Hack",pak_hack_s:"Modifier le certificat feuille (?)",pak_keybox:"Keybox",pak_apply:"Appliquer",pak_ok:"OK",logs:"Collecter les journaux",logs_run:"Collecte…",logs_done:"Enregistré :",logs_fail:"Échec, lancez via un shell root",logs_slow:"Toujours en cours, voir /sdcard",tab_main:"Configuration",tab_adv:"Avancé",adv:"Avancé",spoofvars:"Variables de spoof",pak_menu:"Menu",pak_selall:"Tout sélectionner",pak_unnec:"Décocher les inutiles",pak_add_dlg:"Ajouter un paquet",pak_add_ph2:"nom.du.paquet",pak_selall_done:"Toutes les applis sélectionnées",pak_unnec_done:"Applis inutiles décochées",adv_note:"C'est pour les cas particuliers. Laissez les valeurs par défaut sauf si une appli l'exige, ce sont elles qui passent STRONG.",theme:"Thème",th_sys:"Système",th_light:"Clair",th_dark:"Sombre",ind_fetch:"Récupération du statut…",ind_ok:"Indicateur de statut rétabli",ind_fail:"Statut non récupéré, pas de connexion ? La vérification horaire le remet",spf_t:"Falsifier les props système",spf_s:"Désactivez si une appli bancaire ou de paiement échoue",imp_t:"Importer un fingerprint",imp_s:"Charger un fichier pif.json ou pif.prop",hrm_t:"Masquer l'identité de la ROM",hrm_s:"Masque aussi la version de la ROM et la charge rapide",spp_t:"Falsifier le correctif de sécurité",spp_s:"Garde la date du correctif égale à celle attestée, désactivé, la vraie revient après un redémarrage",applied:"Appliqué, redémarrage de Play Integrity",imp_run:"Importation…",imp_ok:"Fingerprint importé",imp_bad:"Échec de l'import",imp_none:"Ce n'est pas un fichier pif.json / pif.prop",pak_add:"Ajouter un paquet",pak_add_ph:"com.example.app",pak_add_bad:"Saisissez un nom de paquet valide",rst:"Réinitialiser",rst_t:"Rétablir les valeurs par défaut",rst_s:"Annuler tous les réglages ici et relancer Action",rst_dlg:"Rétablir les valeurs par défaut ?",rst_body:"Tous les interrupteurs, les variables de spoof, l'intervalle de vérification et les paquets personnalisés reviennent aux valeurs d'installation, et le fingerprint téléchargé remplace celui importé. Votre keybox et les attributions par application sont conservées. Action est ensuite relancé.",rst_ok:"Réinitialiser",rst_done:"Valeurs rétablies, Action en cours",rst_fail:"Échec, lancez reset_defaults.sh depuis un shell root"},
    it:{kbhub_t:"Keybox Hub",kbhub_s:"Keybox Strong da keybox.hzzmonet.io.vn",kbhub_loading:"Caricamento Keybox Hub…",kbhub_fail:"Impossibile caricare Keybox Hub",kbhub_empty:"Nessuna keybox disponibile al momento",kbhub_strong:"Strong",kbhub_device:"Device",kbhub_unknown:"Sconosciuto",kbhub_source:"Origine",kbhub_uploaded:"Caricata",kbhub_keys:"keybox",kbhub_key:"keybox",kbhub_overview:"Panoramica",kbhub_ov_strong:"Keybox Strong disponibili",kbhub_ov_device:"Disponibili solo keybox Device",kbhub_ov_none:"Nessuna keybox valida disponibile",kbhub_updated:"Aggiornato",kbhub_scanned:"Ultima scansione",kbhub_total:"Totale",kbhub_dl:"Scarica keybox",kbhub_best:"Migliore",kbhub_valid:"validi",kbhub_na:"N/D",kbhub_none:"Nessuna",kbhub_site:"Apri sito",kbhub_site_fail:"Impossibile aprire il browser; link copiato",kbhub_search:"Cerca ID, dispositivo, origine…",kbhub_all:"Tutti",kbhub_nomatch:"Nessuna keybox corrisponde ai filtri",kbhub_clear:"Azzera filtri",kbhub_serial:"Seriale",kbhub_reports:"Segnalazioni",kbhub_softban:"Softban",kbhub_comm:"Community sources",kbhub_comm_s:"URL, risultati e aggiunta rapida come fonte",kbhub_comm_n:"fonti",kbhub_comm_loading:"Caricamento fonti…",kbhub_comm_fail:"Impossibile caricare le fonti",kbhub_comm_empty:"Nessuna fonte disponibile",kbhub_comm_type:"Tipo",kbhub_comm_t_cat:"Catalogo",kbhub_comm_result:"Ultimo risultato",kbhub_comm_checked:"Ultimo controllo",kbhub_comm_copy:"Copia URL",kbhub_comm_add:"Aggiungi fonte",kbhub_comm_added:"Aggiunta",kbhub_comm_add_busy:"Aggiunta…",kbhub_comm_copy_only:"Solo copia",kbhub_comm_saved:"Fonte aggiunta",kbhub_comm_exists:"Fonte già presente",kbhub_comm_exists_n:"già presenti",kbhub_comm_added_n:"Aggiunte {n} fonti",kbhub_comm_resolve_fail:"Impossibile leggere il catalogo",kbhub_comm_copied:"URL copiato",kbhub_comm_note:"Copia l'URL o aggiungilo alle fonti personalizzate (Keybox → Source keyboxes).",t_kb_deleted:"Keybox eliminato",fm_s_name:"Nome",fm_s_date:"Data",fm_s_size:"Dimensione",fm_s_type:"Tipo",fm_all:"Tutti i file",u_min:"min",u_h:"h",v_auto:"auto",spoofing:"Spoofing",kb_auto:"Controllo automatico",t_applied:"Applicato ✅",t_applying:"Applicazione",t_back_kb:"Tornato al keybox automatico",t_back_fp:"Tornato al fingerprint automatico",t_applied_next:"Applicato al prossimo aggiornamento",t_log_timeout:"Raccolta log scaduta",t_kb_imported:"Keybox importato:",t_kb_selected:"Keybox selezionato:",ck_selk:"Keybox selezionata",t_no_apps:"Nessuna app",fm_sel_fp:"Seleziona fingerprint",fm_sel_kb:"Seleziona keybox",wv_run:"Esegui",wv_running:"In esecuzione…",wv_tap_again:"Tocca di nuovo",wv_perm:"PERMANENTE e non reversibile. Tocca di nuovo per confermare.",wv_installed:"Keybox L1 installato. Reinstalla Netflix per applicare.",wv_failed:"Non riuscito, vedi i log",wv_ok:"Keybox Widevine L1 installato",wv_fail_toast:"Correzione Widevine non riuscita",wv_unsup:"Non supportato su questo dispositivo",wv_unsup2:"KmInstallKeybox assente, dispositivo non supportato",sec_auto:"Automatico",sec_set:"Impostazioni",sec_comm:"Community e supporto",sec_fpsrc:"Origine del fingerprint",sec_media:"Media",sec_target:"Targeting",wv_t:"Correzione Widevine L1",wv_s:"Solo Qualcomm · tocca per ripristinare L1",at_t:"Targeting automatico",at_s:"Aggiungi automaticamente le app appena installate alla lista dei bersagli",iv_title:"Intervallo di controllo",iv_desc:"Con quale frequenza DoctorStrong ricontrolla keybox e fingerprint.",iv_min:"Minuti",done:"Fatto",cfg_mode:"Modalità di attestazione",cfg_auto_s:"Lascia decidere al keystore",cfg_gen_s:"Costruisci l'intera catena di certificati",cfg_hack_s:"Modifica solo il certificato foglia",cfg_default:"Predefinito",kbp_sel:"Seleziona",add:"Aggiungi",pkg_desc:"Aggiungi un pacchetto non elencato tramite il suo id applicazione.",fm_title:"Seleziona file",beta_t:"Fingerprint beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Compila dal fingerprint",patch_desc:"La patch attestata segue il fingerprint. Sovrascrivi una partizione solo se un'app lo richiede.",spp_s2:"Allinea l'attestazione al fingerprint",tgt_s:"App, modalità, keybox e patch",logs_s:"Salva un pacchetto diagnostico",comm_s1:"Canale Telegram · keybox e aggiornamenti",comm_s2:"Telegram · novità e supporto",coffee_t:"Offrimi un caffè",coffee_s:"Sostieni lo sviluppo",lang_title:"Lingua",auto:"Aggiornamento automatico",fp_t:"Fingerprint",fp_s:"Aggiornamento orario da Pixel Canary",kb_t:"Keybox",kb_s:"Controllo orario, scrive solo se più recente",status:"Stato keybox",ind_t:"Indicatore",ind_s:"Mostra prefisso di stato",rs_t:"Blocca spoof ROM",rs_s:"Disattiva PixelProps / pihooks",int_t:"Intervallo",donate:"Dona",ckbx:"Keybox personale",ck_t:"Keybox personale",ck_s:"Usa la tua keybox, download automatico disattivato",ck_pick:"Scegli file keybox",ck_none:"Nessun file selezionato",ck_have:"keybox.xml",ck_bad:"Keybox non valida",ck_sel:"Keybox selezionata:",fm_new:"Più recenti",fm_old:"Più vecchi",fm_empty:"Cartella vuota",fm_cancel:"Annulla",pak:"App bersaglio",pak_t:"App bersaglio",pak_s:"Scegli app, modo e keybox",pak_search:"Cerca app",pak_default:"Keybox predefinita",pak_import:"Importa file keybox…",pak_mode:"Modo",pak_auto:"Auto",pak_auto_s:"Lascia decidere ad DoctorStrong",pak_gen:"Genera",pak_gen_s:"Genera l'intera catena di certificati (!)",pak_hack:"Hack",pak_hack_s:"Modifica il certificato foglia (?)",pak_keybox:"Keybox",pak_apply:"Applica",pak_ok:"OK",logs:"Raccogli log",logs_run:"Raccolta…",logs_done:"Salvato:",logs_fail:"Non riuscito, esegui da shell root",logs_slow:"Ancora in corso, controlla /sdcard",tab_main:"Configurazione",tab_adv:"Avanzate",adv:"Avanzate",spoofvars:"Variabili di spoof",pak_menu:"Menu",pak_selall:"Seleziona tutto",pak_unnec:"Deseleziona le superflue",pak_add_dlg:"Aggiungi pacchetto",pak_add_ph2:"nome.pacchetto",pak_selall_done:"Tutte le app selezionate",pak_unnec_done:"App superflue deselezionate",adv_note:"Sono per casi particolari. Lasciale ai valori predefiniti finché un'app non richiede altro, sono i predefiniti a passare STRONG.",theme:"Tema",th_sys:"Sistema",th_light:"Chiaro",th_dark:"Scuro",ind_fetch:"Recupero stato…",ind_ok:"Indicatore di stato ripristinato",ind_fail:"Stato non recuperato, nessuna connessione? Il controllo orario lo rimette",spf_t:"Falsifica le props di sistema",spf_s:"Disattiva se un'app bancaria o wallet non funziona",imp_t:"Importa fingerprint",imp_s:"Carica un file pif.json o pif.prop",hrm_t:"Nascondi identità ROM",hrm_s:"Nasconde anche versione ROM e ricarica rapida",spp_t:"Falsifica la patch di sicurezza",spp_s:"Tiene la data della patch di sistema uguale a quella attestata, disattivata mostra quella reale dopo un riavvio",applied:"Applicato, riavvio di Play Integrity",imp_run:"Importazione…",imp_ok:"Fingerprint importato",imp_bad:"Importazione non riuscita",imp_none:"Non è un file pif.json / pif.prop",pak_add:"Aggiungi pacchetto",pak_add_ph:"com.example.app",pak_add_bad:"Inserisci un nome pacchetto valido",rst:"Ripristino",rst_t:"Ripristina predefiniti",rst_s:"Annulla tutte le impostazioni qui e riesegui Action",rst_dlg:"Ripristinare i predefiniti?",rst_body:"Tutti gli interruttori, le variabili spoof, l'intervallo di controllo e i pacchetti personalizzati tornano ai valori di installazione e il fingerprint scaricato sostituisce quello importato. La keybox e le assegnazioni per app restano. Poi Action viene rieseguito.",rst_ok:"Ripristina",rst_done:"Predefiniti ripristinati, Action in esecuzione",rst_fail:"Ripristino fallito, esegui reset_defaults.sh da una shell root"},
    id:{t_kb_deleted:"Keybox dihapus",fm_s_name:"Nama",fm_s_date:"Tanggal",fm_s_size:"Ukuran",fm_s_type:"Tipe",fm_all:"Semua file",u_min:"mnt",u_h:"jam",v_auto:"otomatis",spoofing:"Menyamar",kb_auto:"Cek otomatis",t_applied:"Diterapkan ✅",t_applying:"Menerapkan",t_back_kb:"Kembali ke keybox otomatis",t_back_fp:"Kembali ke fingerprint otomatis",t_applied_next:"Diterapkan saat penyegaran berikutnya",t_log_timeout:"Pengumpulan log kehabisan waktu",t_kb_imported:"Keybox diimpor:",t_kb_selected:"Keybox dipilih:",ck_selk:"Keybox terpilih",t_no_apps:"Tidak ada aplikasi",fm_sel_fp:"Pilih fingerprint",fm_sel_kb:"Pilih keybox",wv_run:"Jalankan",wv_running:"Berjalan…",wv_tap_again:"Ketuk lagi",wv_perm:"PERMANEN dan tidak bisa dibatalkan. Ketuk lagi untuk konfirmasi.",wv_installed:"Keybox L1 terpasang. Pasang ulang Netflix untuk menerapkan.",wv_failed:"Gagal, lihat log",wv_ok:"Keybox Widevine L1 terpasang",wv_fail_toast:"Perbaikan Widevine gagal",wv_unsup:"Tidak didukung di perangkat ini",wv_unsup2:"KmInstallKeybox tidak ada, perangkat ini tidak didukung",sec_auto:"Otomatis",sec_set:"Pengaturan",sec_comm:"Komunitas & dukungan",sec_fpsrc:"Sumber fingerprint",sec_media:"Media",sec_target:"Penargetan",wv_t:"Perbaikan Widevine L1",wv_s:"Hanya Qualcomm · ketuk untuk memulihkan L1",at_t:"Penargetan otomatis",at_s:"Tambahkan aplikasi yang baru dipasang ke daftar target secara otomatis",iv_title:"Interval pemeriksaan",iv_desc:"Seberapa sering DoctorStrong memeriksa ulang keybox dan fingerprint.",iv_min:"Menit",done:"Selesai",cfg_mode:"Mode atestasi",cfg_auto_s:"Biar keystore yang memutuskan",cfg_gen_s:"Bangun seluruh rantai sertifikat",cfg_hack_s:"Tambal hanya sertifikat leaf",cfg_default:"Bawaan",kbp_sel:"Pilih",add:"Tambah",pkg_desc:"Tambahkan paket yang tidak terdaftar lewat id aplikasinya.",fm_title:"Pilih berkas",beta_t:"Fingerprint beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Isi dari fingerprint",patch_desc:"Patch yang diatestasi mengikuti fingerprint. Timpa partisi hanya jika ada aplikasi yang memerlukannya.",spp_s2:"Samakan atestasi dengan fingerprint",tgt_s:"Aplikasi, mode, keybox & patch",logs_s:"Simpan paket diagnostik",comm_s1:"Kanal Telegram · keybox & pembaruan",comm_s2:"Telegram · berita & dukungan",coffee_t:"Traktir saya kopi",coffee_s:"Dukung pengembangan",lang_title:"Bahasa",auto:"Pembaruan otomatis",fp_t:"Fingerprint",fp_s:"Penyegaran tiap jam dari Pixel Canary",kb_t:"Keybox",kb_s:"Cek tiap jam, hanya tulis jika lebih baru",status:"Status keybox",ind_t:"Indikator",ind_s:"Tampilkan awalan status di deskripsi",rs_t:"Blokir spoof ROM",rs_s:"Nonaktifkan PixelProps / pihooks",int_t:"Interval",donate:"Donasi",ckbx:"Keybox sendiri",ck_t:"Keybox sendiri",ck_s:"Pakai keybox milikmu, unduh otomatis mati",ck_pick:"Pilih berkas keybox",ck_none:"Belum ada berkas dipilih",ck_have:"keybox.xml",ck_bad:"Bukan keybox yang valid",ck_sel:"Keybox terpilih:",fm_new:"Terbaru",fm_old:"Terlama",fm_empty:"Folder kosong",fm_cancel:"Batal",pak:"Aplikasi target",pak_t:"Aplikasi target",pak_s:"Pilih aplikasi, mode & keybox",pak_search:"Cari aplikasi",pak_default:"Keybox bawaan",pak_import:"Impor berkas keybox…",pak_mode:"Mode",pak_auto:"Otomatis",pak_auto_s:"Biar DoctorStrong yang memutuskan",pak_gen:"Generate",pak_gen_s:"Bangun seluruh rantai sertifikat (!)",pak_hack:"Hack",pak_hack_s:"Ubah sertifikat leaf (?)",pak_keybox:"Keybox",pak_apply:"Terapkan",pak_ok:"OK",logs:"Kumpulkan log",logs_run:"Mengumpulkan…",logs_done:"Disimpan:",logs_fail:"Gagal, jalankan lewat root shell",logs_slow:"Masih berjalan, cek /sdcard",tab_main:"Konfigurasi",tab_adv:"Lanjutan",adv:"Lanjutan",spoofvars:"Variabel spoof",pak_menu:"Menu",pak_selall:"Pilih semua",pak_unnec:"Hapus yang tak perlu",pak_add_dlg:"Tambah paket",pak_add_ph2:"nama.paket",pak_selall_done:"Semua aplikasi dipilih",pak_unnec_done:"Aplikasi yang tak perlu dilepas",adv_note:"Ini untuk kasus khusus. Biarkan bawaannya kecuali ada aplikasi yang butuh, nilai bawaan itulah yang lolos STRONG.",theme:"Tema",th_sys:"Sistem",th_light:"Terang",th_dark:"Gelap",ind_fetch:"Mengambil status…",ind_ok:"Indikator status dipulihkan",ind_fail:"Status gagal diambil, tidak ada koneksi? Pemeriksaan tiap jam akan mengembalikannya",spf_t:"Spoof props sistem",spf_s:"Matikan jika aplikasi dompet/bank gagal",imp_t:"Impor fingerprint",imp_s:"Muat berkas pif.json atau pif.prop",hrm_t:"Sembunyikan identitas ROM",hrm_s:"Menyembunyikan juga versi ROM dan sakelar pengisian cepat",spp_t:"Spoof patch keamanan",spp_s:"Menjaga tanggal patch sistem sama dengan yang diatestasi, jika mati, tanggal asli kembali setelah reboot",applied:"Diterapkan, memulai ulang Play Integrity",imp_run:"Mengimpor…",imp_ok:"Fingerprint diimpor",imp_bad:"Impor gagal",imp_none:"Bukan berkas pif.json / pif.prop",pak_add:"Tambah paket",pak_add_ph:"com.example.app",pak_add_bad:"Masukkan nama paket yang valid",rst:"Reset",rst_t:"Kembalikan ke bawaan",rst_s:"Batalkan semua pengaturan di sini dan jalankan Action lagi",rst_dlg:"Kembalikan ke bawaan?",rst_body:"Semua sakelar, variabel spoof, interval pemeriksaan dan paket kustom kembali ke nilai bawaan instalasi, dan fingerprint yang diunduh menggantikan yang diimpor. Keybox dan penetapan keybox per aplikasi tetap dipertahankan. Setelah itu Action dijalankan lagi.",rst_ok:"Reset",rst_done:"Bawaan dipulihkan, Action berjalan",rst_fail:"Reset gagal, jalankan reset_defaults.sh lewat shell root"},
    vi:{t_kb_deleted:"Đã xóa keybox",fm_s_name:"Tên",fm_s_date:"Ngày",fm_s_size:"Kích thước",fm_s_type:"Loại",fm_all:"Tất cả tệp",u_min:"phút",u_h:"giờ",v_auto:"tự động",spoofing:"Giả lập",kb_auto:"Tự kiểm tra",t_applied:"Đã áp dụng ✅",t_applying:"Đang áp dụng",t_back_kb:"Trở lại keybox tự động",t_back_fp:"Trở lại fingerprint tự động",t_applied_next:"Áp dụng ở lần làm mới sau",t_log_timeout:"Thu thập nhật ký đã hết thời gian",t_kb_imported:"Đã nhập keybox:",t_kb_selected:"Đã chọn keybox:",ck_selk:"Keybox đã chọn",t_no_apps:"Không có ứng dụng",fm_sel_fp:"Chọn fingerprint",fm_sel_kb:"Chọn keybox",wv_run:"Chạy",wv_running:"Đang chạy…",wv_tap_again:"Chạm lần nữa",wv_perm:"VĨNH VIỄN và không thể hoàn tác. Chạm lần nữa để xác nhận.",wv_installed:"Đã cài keybox L1. Cài lại Netflix để áp dụng.",wv_failed:"Thất bại, xem nhật ký",wv_ok:"Đã cài keybox Widevine L1",wv_fail_toast:"Sửa Widevine thất bại",wv_unsup:"Không hỗ trợ trên thiết bị này",wv_unsup2:"Không có KmInstallKeybox, thiết bị này không được hỗ trợ",sec_auto:"Tự động",sec_set:"Cài đặt",sec_comm:"Cộng đồng & hỗ trợ",sec_fpsrc:"Nguồn fingerprint",sec_media:"Phương tiện",sec_target:"Nhắm mục tiêu",wv_t:"Sửa Widevine L1",wv_s:"Chỉ Qualcomm · chạm để khôi phục L1",at_t:"Tự động nhắm mục tiêu",at_s:"Tự động thêm ứng dụng mới cài vào danh sách mục tiêu",iv_title:"Khoảng kiểm tra",iv_desc:"Tần suất DoctorStrong kiểm tra lại keybox và fingerprint.",iv_min:"Phút",done:"Xong",cfg_mode:"Chế độ chứng thực",cfg_auto_s:"Để keystore quyết định",cfg_gen_s:"Dựng toàn bộ chuỗi chứng chỉ",cfg_hack_s:"Chỉ vá chứng chỉ lá",cfg_default:"Mặc định",kbp_sel:"Chọn",add:"Thêm",pkg_desc:"Thêm gói không có trong danh sách bằng app id của nó.",fm_title:"Chọn tệp",beta_t:"Fingerprint beta",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"Điền từ fingerprint",patch_desc:"Bản vá được chứng thực theo fingerprint. Chỉ ghi đè một phân vùng khi ứng dụng cần.",spp_s2:"Khớp chứng thực với fingerprint",tgt_s:"Ứng dụng, chế độ, keybox & bản vá",logs_s:"Lưu gói chẩn đoán",comm_s1:"Kênh Telegram · keybox & cập nhật",comm_s2:"Telegram · tin tức & hỗ trợ",coffee_t:"Mời tôi một ly cà phê",coffee_s:"Hỗ trợ phát triển",lang_title:"Ngôn ngữ",auto:"Tự cập nhật",fp_t:"Fingerprint",fp_s:"Làm mới mỗi giờ từ Pixel Canary",kb_t:"Keybox",kb_s:"Kiểm tra mỗi giờ, chỉ ghi khi mới hơn",status:"Trạng thái keybox",ind_t:"Chỉ báo",ind_s:"Hiện tiền tố trạng thái trong mô tả",rs_t:"Chặn giả mạo ROM",rs_s:"Vô hiệu hóa PixelProps / pihooks",int_t:"Khoảng kiểm tra",donate:"Quyên góp",ckbx:"Keybox riêng",ck_t:"Keybox riêng",ck_s:"Dùng keybox của bạn, tắt tải tự động",ck_pick:"Chọn tệp keybox",ck_none:"Chưa chọn tệp",ck_have:"keybox.xml",ck_bad:"Không phải keybox hợp lệ",ck_sel:"Keybox đã chọn:",fm_new:"Mới nhất",fm_old:"Cũ nhất",fm_empty:"Thư mục trống",fm_cancel:"Hủy",pak:"Ứng dụng mục tiêu",pak_t:"Ứng dụng mục tiêu",pak_s:"Chọn ứng dụng, chế độ & keybox",pak_search:"Tìm ứng dụng",pak_default:"Keybox mặc định",pak_import:"Nhập tệp keybox…",pak_mode:"Chế độ",pak_auto:"Tự động",pak_auto_s:"Để DoctorStrong quyết định",pak_gen:"Tạo mới",pak_gen_s:"Tạo toàn bộ chuỗi chứng chỉ (!)",pak_hack:"Hack",pak_hack_s:"Sửa chứng chỉ lá (?)",pak_keybox:"Keybox",pak_apply:"Áp dụng",pak_ok:"OK",logs:"Thu thập nhật ký",logs_run:"Đang thu thập…",logs_done:"Đã lưu:",logs_fail:"Thất bại, chạy qua root shell",logs_slow:"Vẫn đang chạy, kiểm tra /sdcard",tab_main:"Cấu hình",tab_adv:"Nâng cao",adv:"Nâng cao",spoofvars:"Biến spoof",pak_menu:"Menu",pak_selall:"Chọn tất cả",pak_unnec:"Bỏ chọn ứng dụng không cần",pak_add_dlg:"Thêm gói",pak_add_ph2:"ten.goi",pak_selall_done:"Đã chọn tất cả ứng dụng",pak_unnec_done:"Đã bỏ chọn ứng dụng không cần",adv_note:"Dành cho trường hợp đặc biệt. Cứ để mặc định trừ khi một ứng dụng cần khác, chính mặc định mới đạt STRONG.",theme:"Giao diện",th_sys:"Hệ thống",th_light:"Sáng",th_dark:"Tối",ind_fetch:"Đang lấy trạng thái…",ind_ok:"Đã khôi phục chỉ báo trạng thái",ind_fail:"Không lấy được trạng thái, mất mạng? Lần kiểm tra mỗi giờ sẽ thêm lại",spf_t:"Giả mạo props hệ thống",spf_s:"Tắt nếu ứng dụng ví/ngân hàng lỗi",imp_t:"Nhập fingerprint",imp_s:"Tải tệp pif.json hoặc pif.prop",hrm_t:"Ẩn danh tính ROM",hrm_s:"Ẩn cả phiên bản ROM và công tắc sạc nhanh",spp_t:"Giả mạo bản vá bảo mật",spp_s:"Giữ ngày bản vá hệ thống bằng ngày được chứng thực, tắt thì ngày thật trở lại sau khi khởi động lại",applied:"Đã áp dụng, khởi động lại Play Integrity",imp_run:"Đang nhập…",imp_ok:"Đã nhập fingerprint",imp_bad:"Nhập thất bại",imp_none:"Không phải tệp pif.json / pif.prop",pak_add:"Thêm gói",pak_add_ph:"com.example.app",pak_add_bad:"Nhập tên gói hợp lệ",rst:"Đặt lại",rst_t:"Khôi phục mặc định",rst_s:"Hoàn tác mọi cài đặt ở đây và chạy lại Action",rst_dlg:"Khôi phục mặc định?",rst_body:"Mọi công tắc, biến spoof, khoảng kiểm tra và gói tùy chỉnh trở về giá trị cài đặt ban đầu, fingerprint tải về thay cho bản đã nhập. Keybox và gán keybox theo ứng dụng được giữ lại. Sau đó Action chạy lại.",rst_ok:"Đặt lại",rst_done:"Đã khôi phục mặc định, Action đang chạy",rst_fail:"Đặt lại thất bại, chạy reset_defaults.sh bằng shell root"},
    ar:{t_kb_deleted:"تم حذف الـ keybox",fm_s_name:"الاسم",fm_s_date:"التاريخ",fm_s_size:"الحجم",fm_s_type:"النوع",fm_all:"كل الملفات",u_min:"د",u_h:"س",v_auto:"تلقائي",spoofing:"انتحال",kb_auto:"فحص تلقائي",t_applied:"تم التطبيق ✅",t_applying:"جارٍ التطبيق",t_back_kb:"العودة إلى keybox التلقائي",t_back_fp:"العودة إلى fingerprint التلقائي",t_applied_next:"يُطبَّق عند التحديث التالي",t_log_timeout:"انتهت مهلة جمع السجلات",t_kb_imported:"تم استيراد keybox:",t_kb_selected:"تم اختيار keybox:",ck_selk:"الـ keybox المختار",t_no_apps:"لا توجد تطبيقات",fm_sel_fp:"اختر fingerprint",fm_sel_kb:"اختر keybox",wv_run:"تشغيل",wv_running:"يعمل…",wv_tap_again:"اضغط مجددًا",wv_perm:"دائم ولا يمكن التراجع عنه. اضغط مجددًا للتأكيد.",wv_installed:"تم تثبيت keybox L1. أعد تثبيت Netflix للتطبيق.",wv_failed:"فشل، راجع السجلات",wv_ok:"تم تثبيت keybox لـ Widevine L1",wv_fail_toast:"فشل إصلاح Widevine",wv_unsup:"غير مدعوم على هذا الجهاز",wv_unsup2:"KmInstallKeybox غير موجود، هذا الجهاز غير مدعوم",sec_auto:"تلقائي",sec_set:"الإعدادات",sec_comm:"المجتمع والدعم",sec_fpsrc:"مصدر fingerprint",sec_media:"الوسائط",sec_target:"الاستهداف",wv_t:"إصلاح Widevine L1",wv_s:"Qualcomm فقط · اضغط لاستعادة L1",at_t:"استهداف تلقائي",at_s:"إضافة التطبيقات المثبّتة حديثًا إلى قائمة الأهداف تلقائيًا",iv_title:"فترة الفحص",iv_desc:"كم مرة يعيد DoctorStrong فحص keybox وfingerprint.",iv_min:"دقائق",done:"تم",cfg_mode:"وضع الإثبات",cfg_auto_s:"دع المخزن (keystore) يقرر",cfg_gen_s:"بناء سلسلة الشهادات كاملة",cfg_hack_s:"ترقيع الشهادة الطرفية فقط",cfg_default:"الافتراضي",kbp_sel:"اختيار",add:"إضافة",pkg_desc:"أضف حزمة غير مدرجة عبر معرّف تطبيقها.",fm_title:"اختر ملفًا",beta_t:"fingerprint التجريبية",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"املأ من fingerprint",patch_desc:"الترقيع المُصدَّق يتبع fingerprint. تجاوز قسمًا فقط إذا احتاج تطبيق ذلك.",spp_s2:"طابق الإثبات مع fingerprint",tgt_s:"التطبيقات والوضع وkeybox والترقيع",logs_s:"احفظ حزمة تشخيص",comm_s1:"قناة Telegram · keyboxes وتحديثات",comm_s2:"Telegram · أخبار ودعم",coffee_t:"اشترِ لي قهوة",coffee_s:"ادعم التطوير",lang_title:"اللغة",auto:"تحديث تلقائي",fp_t:"البصمة",fp_s:"تحديث كل ساعة من Pixel Canary",kb_t:"Keybox",kb_s:"فحص كل ساعة، يكتب فقط إذا كان أحدث",status:"حالة keybox",ind_t:"مؤشر الحالة",ind_s:"عرض بادئة الحالة في الوصف",rs_t:"حظر انتحال ROM",rs_s:"تعطيل PixelProps / pihooks",int_t:"التحقق كل",donate:"تبرع",ckbx:"keybox خاص",ck_t:"keybox خاص",ck_s:"استخدم keybox الخاص بك, التنزيل التلقائي متوقف",ck_pick:"اختر ملف keybox",ck_none:"لم يتم اختيار ملف",ck_have:"keybox.xml",ck_bad:"ليس keybox صالحًا",ck_sel:"الـ keybox المختار:",fm_new:"الأحدث",fm_old:"الأقدم",fm_empty:"مجلد فارغ",fm_cancel:"إلغاء",pak:"التطبيقات المستهدفة",pak_t:"التطبيقات المستهدفة",pak_s:"اختر التطبيقات والوضع وkeybox",pak_search:"ابحث عن تطبيق",pak_default:"keybox الافتراضي",pak_import:"استيراد ملف keybox…",pak_mode:"الوضع",pak_auto:"تلقائي",pak_auto_s:"دع DoctorStrong يقرر",pak_gen:"توليد",pak_gen_s:"توليد سلسلة الشهادات كاملة (!)",pak_hack:"Hack",pak_hack_s:"تعديل الشهادة الطرفية (?)",pak_keybox:"Keybox",pak_apply:"تطبيق",pak_ok:"موافق",logs:"جمع السجلات",logs_run:"يجري الجمع…",logs_done:"تم الحفظ:",logs_fail:"فشل, شغّله عبر صدفة الجذر",logs_slow:"لا يزال يعمل, راجع /sdcard",tab_main:"الإعدادات",tab_adv:"متقدم",adv:"متقدم",spoofvars:"متغيرات spoof",pak_menu:"القائمة",pak_selall:"تحديد الكل",pak_unnec:"إلغاء غير الضروري",pak_add_dlg:"إضافة حزمة",pak_add_ph2:"اسم.الحزمة",pak_selall_done:"تم تحديد كل التطبيقات",pak_unnec_done:"تم إلغاء التطبيقات غير الضرورية",adv_note:"هذه لحالات خاصة. اتركها على الوضع الافتراضي ما لم يحتج تطبيق غير ذلك, الإعدادات الافتراضية هي التي تجتاز STRONG.",theme:"المظهر",th_sys:"النظام",th_light:"فاتح",th_dark:"داكن",ind_fetch:"جارٍ جلب الحالة…",ind_ok:"تمت استعادة مؤشر الحالة",ind_fail:"تعذر جلب الحالة, لا يوجد اتصال؟ الفحص كل ساعة سيعيدها",spf_t:"انتحال خصائص النظام",spf_s:"أوقفه إذا فشل تطبيق محفظة أو بنك",imp_t:"استيراد fingerprint",imp_s:"حمّل ملف pif.json أو pif.prop",hrm_t:"إخفاء هوية الروم",hrm_s:"يخفي أيضًا إصدار الروم ومفتاح الشحن السريع",spp_t:"انتحال ترقيع الأمان",spp_s:"يبقي تاريخ ترقيع النظام مطابقًا للمُصدَّق, عند الإيقاف يعود التاريخ الحقيقي بعد إعادة التشغيل",applied:"تم التطبيق, إعادة تشغيل Play Integrity",imp_run:"جارٍ الاستيراد…",imp_ok:"تم استيراد fingerprint",imp_bad:"فشل الاستيراد",imp_none:"ليس ملف pif.json / pif.prop",pak_add:"إضافة حزمة",pak_add_ph:"com.example.app",pak_add_bad:"أدخل اسم حزمة صالحًا",rst:"إعادة تعيين",rst_t:"استعادة الإعدادات الافتراضية",rst_s:"التراجع عن كل الإعدادات هنا وإعادة تشغيل Action",rst_dlg:"استعادة الإعدادات الافتراضية؟",rst_body:"تعود كل المفاتيح ومتغيرات spoof وفترة الفحص والحزم المخصصة إلى قيم التثبيت الأولى، ويحل fingerprint المُنزَّل محل المستورد. يُحتفظ بـ keybox وتعيينات keybox لكل تطبيق. ثم يعمل Action مجددًا.",rst_ok:"إعادة تعيين",rst_done:"تمت الاستعادة, Action يعمل",rst_fail:"فشلت الاستعادة, شغّل reset_defaults.sh من صدفة root"},
    zh:{t_kb_deleted:"已删除 keybox",fm_s_name:"名称",fm_s_date:"日期",fm_s_size:"大小",fm_s_type:"类型",fm_all:"所有文件",u_min:"分钟",u_h:"小时",v_auto:"自动",spoofing:"伪装为",kb_auto:"自动检查",t_applied:"已应用 ✅",t_applying:"正在应用",t_back_kb:"已恢复自动 keybox",t_back_fp:"已恢复自动指纹",t_applied_next:"将在下次刷新时应用",t_log_timeout:"日志收集超时",t_kb_imported:"已导入 keybox：",t_kb_selected:"已选择 keybox：",ck_selk:"已选 keybox",t_no_apps:"没有应用",fm_sel_fp:"选择指纹",fm_sel_kb:"选择 keybox",wv_run:"运行",wv_running:"运行中…",wv_tap_again:"再次点按",wv_perm:"永久且无法撤销。再次点按以确认。",wv_installed:"已安装 L1 keybox。重新安装 Netflix 以生效。",wv_failed:"失败，请查看日志",wv_ok:"已安装 Widevine L1 keybox",wv_fail_toast:"Widevine 修复失败",wv_unsup:"此设备不支持",wv_unsup2:"没有 KmInstallKeybox，此设备不受支持",sec_auto:"自动",sec_set:"设置",sec_comm:"社区与支持",sec_fpsrc:"指纹来源",sec_media:"媒体",sec_target:"目标选择",wv_t:"Widevine L1 修复",wv_s:"仅限 Qualcomm · 点按以恢复 L1",at_t:"自动目标",at_s:"自动将新安装的应用加入目标列表",iv_title:"检查间隔",iv_desc:"DoctorStrong 重新检查 keybox 和指纹的频率。",iv_min:"分钟",done:"完成",cfg_mode:"认证模式",cfg_auto_s:"交给 keystore 决定",cfg_gen_s:"构建完整证书链",cfg_hack_s:"仅修补叶证书",cfg_default:"默认",kbp_sel:"选择",add:"添加",pkg_desc:"通过应用 id 添加未列出的包。",fm_title:"选择文件",beta_t:"Beta 指纹",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"从指纹填充",patch_desc:"认证的补丁随指纹而定。仅在应用需要时才覆盖某个分区。",spp_s2:"让认证与指纹一致",tgt_s:"应用、模式、keybox 和补丁",logs_s:"保存诊断包",comm_s1:"Telegram 频道 · keybox 与更新",comm_s2:"Telegram · 新闻与支持",coffee_t:"请我喝咖啡",coffee_s:"支持开发",lang_title:"语言",auto:"自动更新",fp_t:"指纹",fp_s:"每小时从 Pixel Canary 刷新",kb_t:"Keybox",kb_s:"每小时检查，仅在更新时写入",status:"Keybox 状态",ind_t:"状态指示",ind_s:"在描述中显示状态前缀",rs_t:"屏蔽 ROM 伪装",rs_s:"禁用 PixelProps / pihooks",int_t:"检查间隔",donate:"捐赠",ckbx:"自定义 keybox",ck_t:"自定义 keybox",ck_s:"使用你自己的 keybox, 关闭自动获取",ck_pick:"选择 keybox 文件",ck_none:"未选择文件",ck_have:"keybox.xml",ck_bad:"不是有效的 keybox",ck_sel:"已选 keybox：",fm_new:"最新",fm_old:"最旧",fm_empty:"文件夹为空",fm_cancel:"取消",pak:"目标应用",pak_t:"目标应用",pak_s:"选择应用、模式与 keybox",pak_search:"搜索应用",pak_default:"默认 keybox",pak_import:"导入 keybox 文件…",pak_mode:"模式",pak_auto:"自动",pak_auto_s:"交给 DoctorStrong 决定",pak_gen:"生成",pak_gen_s:"生成完整证书链 (!)",pak_hack:"Hack",pak_hack_s:"修改叶证书 (?)",pak_keybox:"Keybox",pak_apply:"应用",pak_ok:"确定",logs:"收集日志",logs_run:"收集中…",logs_done:"已保存：",logs_fail:"失败, 请通过 root shell 运行",logs_slow:"仍在运行, 请查看 /sdcard",tab_main:"配置",tab_adv:"高级",adv:"高级",spoofvars:"Spoof 变量",pak_menu:"菜单",pak_selall:"全选",pak_unnec:"取消不必要的",pak_add_dlg:"添加自定义包名",pak_add_ph2:"包名",pak_selall_done:"已选择全部应用",pak_unnec_done:"已取消不必要的应用",adv_note:"这些用于特殊情况。除非某个应用需要，否则保持默认, 通过 STRONG 的正是默认值。",theme:"主题",th_sys:"跟随系统",th_light:"浅色",th_dark:"深色",ind_fetch:"正在获取状态…",ind_ok:"状态指示已恢复",ind_fail:"未获取到状态, 没有网络？每小时检查会补回来",spf_t:"伪装系统 props",spf_s:"若钱包/银行应用异常请关闭",imp_t:"导入指纹",imp_s:"加载 pif.json 或 pif.prop 文件",hrm_t:"隐藏 ROM 标识",hrm_s:"同时隐藏 ROM 版本与快充开关",spp_t:"伪装安全补丁",spp_s:"让系统补丁日期与认证值一致, 关闭后重启会显示真实日期",applied:"已应用, 正在重启 Play Integrity",imp_run:"正在导入…",imp_ok:"指纹已导入",imp_bad:"导入失败",imp_none:"不是 pif.json / pif.prop 文件",pak_add:"添加自定义包名",pak_add_ph:"com.example.app",pak_add_bad:"请输入有效的包名",rst:"重置",rst_t:"恢复默认设置",rst_s:"撤销此处所有设置并重新运行 Action",rst_dlg:"恢复默认设置？",rst_body:"所有开关、spoof 变量、检查间隔和自定义包都会恢复到初始安装值，下载的 fingerprint 会替换导入的。你的 keybox 和按应用的 keybox 分配会保留。随后 Action 会重新运行。",rst_ok:"重置",rst_done:"已恢复默认, Action 正在运行",rst_fail:"重置失败, 请在 root shell 中运行 reset_defaults.sh"},
    ja:{t_kb_deleted:"keybox を削除しました",fm_s_name:"名前",fm_s_date:"日付",fm_s_size:"サイズ",fm_s_type:"種類",fm_all:"すべてのファイル",u_min:"分",u_h:"時間",v_auto:"自動",spoofing:"偽装中",kb_auto:"自動チェック",t_applied:"適用しました ✅",t_applying:"適用中",t_back_kb:"自動 keybox に戻しました",t_back_fp:"自動フィンガープリントに戻しました",t_applied_next:"次回の更新で適用されます",t_log_timeout:"ログ収集がタイムアウトしました",t_kb_imported:"keybox を取り込みました:",t_kb_selected:"keybox を選択:",ck_selk:"選択中の keybox",t_no_apps:"アプリなし",fm_sel_fp:"フィンガープリントを選択",fm_sel_kb:"keybox を選択",wv_run:"実行",wv_running:"実行中…",wv_tap_again:"もう一度タップ",wv_perm:"永続的で元に戻せません。確認するにはもう一度タップ。",wv_installed:"L1 keybox をインストールしました。適用するには Netflix を再インストール。",wv_failed:"失敗、ログを確認",wv_ok:"Widevine L1 keybox をインストールしました",wv_fail_toast:"Widevine 修正に失敗",wv_unsup:"この端末では非対応",wv_unsup2:"KmInstallKeybox がなく、この端末は非対応です",sec_auto:"自動",sec_set:"設定",sec_comm:"コミュニティとサポート",sec_fpsrc:"フィンガープリントのソース",sec_media:"メディア",sec_target:"ターゲット",wv_t:"Widevine L1 修正",wv_s:"Qualcomm のみ · タップして L1 を復元",at_t:"自動ターゲット",at_s:"新しくインストールしたアプリを自動でターゲットに追加",iv_title:"チェック間隔",iv_desc:"DoctorStrong が keybox と指紋を再確認する頻度。",iv_min:"分",done:"完了",cfg_mode:"アテステーションモード",cfg_auto_s:"keystore に任せる",cfg_gen_s:"証明書チェーン全体を構築",cfg_hack_s:"リーフ証明書のみを修正",cfg_default:"既定",kbp_sel:"選択",add:"追加",pkg_desc:"一覧にないパッケージをアプリ ID で追加します。",fm_title:"ファイルを選択",beta_t:"ベータのフィンガープリント",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"フィンガープリントから入力",patch_desc:"認証されたパッチはフィンガープリントに従います。アプリが必要とする場合のみパーティションを上書きします。",spp_s2:"アテステーションをフィンガープリントに合わせる",tgt_s:"アプリ・モード・keybox・パッチ",logs_s:"診断バンドルを保存",comm_s1:"Telegram チャンネル · keybox と更新",comm_s2:"Telegram · ニュースとサポート",coffee_t:"コーヒーをおごる",coffee_s:"開発を支援",lang_title:"言語",auto:"自動更新",fp_t:"フィンガープリント",fp_s:"Pixel Canaryから毎時更新",kb_t:"Keybox",kb_s:"毎時チェック、新しい場合のみ書き込み",status:"Keybox の状態",ind_t:"ステータス表示",ind_s:"説明にステータスプレフィックスを表示",rs_t:"ROM 偽装をブロック",rs_s:"PixelProps / pihooks を無効化",int_t:"チェック間隔",donate:"寄付",ckbx:"独自のkeybox",ck_t:"独自のkeybox",ck_s:"自分のkeyboxを使う, 自動取得はオフ",ck_pick:"keyboxファイルを選択",ck_none:"ファイル未選択",ck_have:"keybox.xml",ck_bad:"有効なkeyboxではありません",ck_sel:"選択中のkeybox:",fm_new:"新しい順",fm_old:"古い順",fm_empty:"空のフォルダ",fm_cancel:"キャンセル",pak:"対象アプリ",pak_t:"対象アプリ",pak_s:"アプリ・モード・keyboxを選ぶ",pak_search:"アプリを検索",pak_default:"既定のkeybox",pak_import:"keyboxファイルを取り込む…",pak_mode:"モード",pak_auto:"自動",pak_auto_s:"DoctorStrongに任せる",pak_gen:"生成",pak_gen_s:"証明書チェーン全体を生成 (!)",pak_hack:"Hack",pak_hack_s:"リーフ証明書を書き換える (?)",pak_keybox:"Keybox",pak_apply:"適用",pak_ok:"OK",logs:"ログを収集",logs_run:"収集中…",logs_done:"保存しました:",logs_fail:"失敗, root シェルで実行してください",logs_slow:"実行中, /sdcard を確認",tab_main:"設定",tab_adv:"詳細設定",adv:"詳細設定",spoofvars:"spoof 変数",pak_menu:"メニュー",pak_selall:"すべて選択",pak_unnec:"不要なものを解除",pak_add_dlg:"パッケージを追加",pak_add_ph2:"パッケージ名",pak_selall_done:"すべてのアプリを選択しました",pak_unnec_done:"不要なアプリを解除しました",adv_note:"これは例外的なケース向けです。アプリが必要としない限り既定のままに, STRONG を通すのは既定値です。",theme:"テーマ",th_sys:"システム",th_light:"ライト",th_dark:"ダーク",ind_fetch:"状態を取得中…",ind_ok:"ステータス表示を復元しました",ind_fail:"状態を取得できません, 接続なし？毎時のチェックで戻ります",spf_t:"システムpropsを偽装",spf_s:"ウォレット/銀行アプリが失敗する場合はオフに",imp_t:"フィンガープリントを取り込む",imp_s:"pif.json または pif.prop を読み込む",hrm_t:"ROMの身元を隠す",hrm_s:"ROMバージョンと急速充電スイッチも隠します",spp_t:"セキュリティパッチを偽装",spp_s:"システムのパッチ日付を認証済みの値に合わせます, オフなら再起動後に実際の日付に戻ります",applied:"適用しました, Play Integrity を再起動中",imp_run:"取り込み中…",imp_ok:"フィンガープリントを取り込みました",imp_bad:"取り込みに失敗しました",imp_none:"pif.json / pif.prop ファイルではありません",pak_add:"パッケージを追加",pak_add_ph:"com.example.app",pak_add_bad:"有効なパッケージ名を入力してください",rst:"リセット",rst_t:"初期設定に戻す",rst_s:"ここでの設定をすべて元に戻し、Action を再実行",rst_dlg:"初期設定に戻しますか？",rst_body:"すべてのスイッチ、spoof 変数、チェック間隔、カスタムパッケージがインストール時の初期値に戻り、取得した fingerprint がインポート済みのものを置き換えます。keybox とアプリ別 keybox 割り当ては保持されます。その後 Action が再実行されます。",rst_ok:"リセット",rst_done:"初期設定に戻しました, Action 実行中",rst_fail:"リセット失敗, root シェルで reset_defaults.sh を実行してください"},
    ko:{t_kb_deleted:"keybox 삭제됨",fm_s_name:"이름",fm_s_date:"날짜",fm_s_size:"크기",fm_s_type:"유형",fm_all:"모든 파일",u_min:"분",u_h:"시간",v_auto:"자동",spoofing:"위장 중",kb_auto:"자동 확인",t_applied:"적용됨 ✅",t_applying:"적용 중",t_back_kb:"자동 keybox로 되돌림",t_back_fp:"자동 지문으로 되돌림",t_applied_next:"다음 새로고침에 적용됨",t_log_timeout:"로그 수집 시간 초과",t_kb_imported:"keybox 가져옴:",t_kb_selected:"keybox 선택됨:",ck_selk:"선택된 keybox",t_no_apps:"앱 없음",fm_sel_fp:"지문 선택",fm_sel_kb:"keybox 선택",wv_run:"실행",wv_running:"실행 중…",wv_tap_again:"다시 탭",wv_perm:"영구적이며 되돌릴 수 없습니다. 확인하려면 다시 탭하세요.",wv_installed:"L1 keybox 설치됨. 적용하려면 Netflix를 재설치하세요.",wv_failed:"실패, 로그 확인",wv_ok:"Widevine L1 keybox 설치됨",wv_fail_toast:"Widevine 수정 실패",wv_unsup:"이 기기에서 지원되지 않음",wv_unsup2:"KmInstallKeybox 없음, 이 기기는 지원되지 않음",sec_auto:"자동",sec_set:"설정",sec_comm:"커뮤니티 및 지원",sec_fpsrc:"지문 소스",sec_media:"미디어",sec_target:"대상 지정",wv_t:"Widevine L1 수정",wv_s:"Qualcomm 전용 · 탭하여 L1 복원",at_t:"자동 대상 지정",at_s:"새로 설치된 앱을 대상 목록에 자동 추가",iv_title:"확인 간격",iv_desc:"DoctorStrong이 keybox와 지문을 다시 확인하는 주기.",iv_min:"분",done:"완료",cfg_mode:"증명 모드",cfg_auto_s:"keystore가 결정하도록",cfg_gen_s:"전체 인증서 체인 구성",cfg_hack_s:"리프 인증서만 패치",cfg_default:"기본값",kbp_sel:"선택",add:"추가",pkg_desc:"목록에 없는 패키지를 앱 ID로 추가합니다.",fm_title:"파일 선택",beta_t:"베타 지문",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"지문에서 채우기",patch_desc:"증명된 패치는 지문을 따릅니다. 앱이 필요할 때만 파티션을 재정의하세요.",spp_s2:"증명을 지문에 맞추기",tgt_s:"앱, 모드, keybox 및 패치",logs_s:"진단 번들 저장",comm_s1:"Telegram 채널 · keybox 및 업데이트",comm_s2:"Telegram · 소식 및 지원",coffee_t:"커피 한 잔 사주기",coffee_s:"개발 지원",lang_title:"언어",auto:"자동 업데이트",fp_t:"지문",fp_s:"매시간 Pixel Canary에서 새로고침",kb_t:"Keybox",kb_s:"매시간 확인, 새 것일 때만 기록",status:"Keybox 상태",ind_t:"상태 표시",ind_s:"설명에 상태 접두사 표시",rs_t:"ROM 스푸핑 차단",rs_s:"PixelProps / pihooks 비활성화",int_t:"확인 간격",donate:"후원",ckbx:"사용자 keybox",ck_t:"사용자 keybox",ck_s:"내 keybox 사용, 자동 내려받기 끔",ck_pick:"keybox 파일 선택",ck_none:"선택된 파일 없음",ck_have:"keybox.xml",ck_bad:"유효한 keybox가 아님",ck_sel:"선택된 keybox:",fm_new:"최신순",fm_old:"오래된순",fm_empty:"빈 폴더",fm_cancel:"취소",pak:"대상 앱",pak_t:"대상 앱",pak_s:"앱, 모드, keybox 선택",pak_search:"앱 검색",pak_default:"기본 keybox",pak_import:"keybox 파일 가져오기…",pak_mode:"모드",pak_auto:"자동",pak_auto_s:"DoctorStrong에 맡기기",pak_gen:"생성",pak_gen_s:"인증서 체인 전체 생성 (!)",pak_hack:"Hack",pak_hack_s:"리프 인증서 변조 (?)",pak_keybox:"Keybox",pak_apply:"적용",pak_ok:"확인",logs:"로그 수집",logs_run:"수집 중…",logs_done:"저장됨:",logs_fail:"실패, 루트 셸에서 실행하세요",logs_slow:"실행 중, /sdcard 확인",tab_main:"설정",tab_adv:"고급",adv:"고급",spoofvars:"spoof 변수",pak_menu:"메뉴",pak_selall:"전체 선택",pak_unnec:"불필요한 항목 해제",pak_add_dlg:"패키지 추가",pak_add_ph2:"패키지.이름",pak_selall_done:"모든 앱을 선택했습니다",pak_unnec_done:"불필요한 앱을 해제했습니다",adv_note:"예외적인 경우를 위한 설정입니다. 앱이 요구하지 않는 한 기본값으로 두세요, STRONG을 통과시키는 것이 기본값입니다.",theme:"테마",th_sys:"시스템",th_light:"밝게",th_dark:"어둡게",ind_fetch:"상태 가져오는 중…",ind_ok:"상태 표시를 복원했습니다",ind_fail:"상태를 가져오지 못했습니다, 연결이 없나요? 매시간 확인이 다시 채웁니다",spf_t:"시스템 props 스푸핑",spf_s:"지갑/은행 앱이 실패하면 끄세요",imp_t:"지문 가져오기",imp_s:"pif.json 또는 pif.prop 파일 불러오기",hrm_t:"ROM 정체 숨기기",hrm_s:"ROM 버전과 고속 충전 스위치도 숨깁니다",spp_t:"보안 패치 스푸핑",spp_s:"시스템 패치 날짜를 인증된 값과 같게 유지, 끄면 재부팅 후 실제 날짜가 보입니다",applied:"적용됨, Play Integrity 재시작 중",imp_run:"가져오는 중…",imp_ok:"지문을 가져왔습니다",imp_bad:"가져오기 실패",imp_none:"pif.json / pif.prop 파일이 아닙니다",pak_add:"패키지 추가",pak_add_ph:"com.example.app",pak_add_bad:"올바른 패키지 이름을 입력하세요",rst:"초기화",rst_t:"기본값으로 되돌리기",rst_s:"여기의 모든 설정을 되돌리고 Action을 다시 실행",rst_dlg:"기본값으로 되돌릴까요?",rst_body:"모든 스위치, spoof 변수, 확인 간격, 사용자 패키지가 설치 초기값으로 돌아가고, 내려받은 fingerprint가 가져온 것을 대체합니다. keybox와 앱별 keybox 지정은 유지됩니다. 이후 Action이 다시 실행됩니다.",rst_ok:"초기화",rst_done:"기본값 복원됨, Action 실행 중",rst_fail:"초기화 실패, root 셸에서 reset_defaults.sh를 실행하세요"},
    hi:{t_kb_deleted:"keybox हटाया गया",fm_s_name:"नाम",fm_s_date:"तिथि",fm_s_size:"आकार",fm_s_type:"प्रकार",fm_all:"सभी फ़ाइलें",u_min:"मि",u_h:"घं",v_auto:"स्वतः",spoofing:"स्पूफ़िंग",kb_auto:"स्वतः जाँच",t_applied:"लागू हुआ ✅",t_applying:"लागू हो रहा",t_back_kb:"स्वचालित keybox पर वापस",t_back_fp:"स्वचालित fingerprint पर वापस",t_applied_next:"अगली रिफ़्रेश पर लागू",t_log_timeout:"लॉग संग्रह का समय समाप्त",t_kb_imported:"keybox आयात हुआ:",t_kb_selected:"keybox चुना गया:",ck_selk:"चुना गया keybox",t_no_apps:"कोई ऐप नहीं",fm_sel_fp:"fingerprint चुनें",fm_sel_kb:"keybox चुनें",wv_run:"चलाएँ",wv_running:"चल रहा…",wv_tap_again:"फिर टैप करें",wv_perm:"स्थायी है और वापस नहीं लिया जा सकता। पुष्टि के लिए फिर टैप करें।",wv_installed:"L1 keybox इंस्टॉल हुआ। लागू करने के लिए Netflix फिर इंस्टॉल करें।",wv_failed:"विफल, लॉग देखें",wv_ok:"Widevine L1 keybox इंस्टॉल हुआ",wv_fail_toast:"Widevine सुधार विफल",wv_unsup:"इस डिवाइस पर समर्थित नहीं",wv_unsup2:"KmInstallKeybox मौजूद नहीं, यह डिवाइस समर्थित नहीं",sec_auto:"स्वचालित",sec_set:"सेटिंग्स",sec_comm:"समुदाय और सहायता",sec_fpsrc:"फिंगरप्रिंट स्रोत",sec_media:"मीडिया",sec_target:"लक्ष्यीकरण",wv_t:"Widevine L1 सुधार",wv_s:"केवल Qualcomm · L1 बहाल करने के लिए टैप करें",at_t:"स्वतः लक्ष्यीकरण",at_s:"नई इंस्टॉल ऐप्स को लक्ष्य सूची में स्वतः जोड़ें",iv_title:"जाँच अंतराल",iv_desc:"DoctorStrong keybox और fingerprint को कितनी बार दोबारा जाँचता है।",iv_min:"मिनट",done:"हो गया",cfg_mode:"अटेस्टेशन मोड",cfg_auto_s:"keystore को तय करने दें",cfg_gen_s:"पूरी सर्टिफ़िकेट चेन बनाएँ",cfg_hack_s:"केवल लीफ़ सर्टिफ़िकेट पैच करें",cfg_default:"डिफ़ॉल्ट",kbp_sel:"चुनें",add:"जोड़ें",pkg_desc:"सूची में न होने वाला पैकेज उसकी ऐप आईडी से जोड़ें।",fm_title:"फ़ाइल चुनें",beta_t:"बीटा फिंगरप्रिंट",beta_s:"cubs · kodiak · verified STRONG",patch_fill:"fingerprint से भरें",patch_desc:"अटेस्टेड पैच fingerprint का अनुसरण करता है। किसी ऐप को ज़रूरत हो तभी किसी पार्टिशन को ओवरराइड करें।",spp_s2:"अटेस्टेशन को fingerprint से मिलाएँ",tgt_s:"ऐप्स, मोड, keybox और पैच",logs_s:"डायग्नॉस्टिक बंडल सहेजें",comm_s1:"Telegram चैनल · keybox और अपडेट",comm_s2:"Telegram · समाचार और सहायता",coffee_t:"मुझे एक कॉफ़ी पिलाएँ",coffee_s:"विकास का समर्थन करें",lang_title:"भाषा",auto:"स्वतः अपडेट",fp_t:"फिंगरप्रिंट",fp_s:"हर घंटे Pixel Canary से ताज़ा",kb_t:"Keybox",kb_s:"हर घंटे जाँच, नया होने पर ही लिखें",status:"Keybox स्थिति",ind_t:"स्थिति संकेतक",ind_s:"विवरण में स्थिति उपसर्ग दिखाएं",rs_t:"ROM स्पूफ ब्लॉक करें",rs_s:"PixelProps / pihooks बंद करें",int_t:"हर बार जाँच",donate:"दान",ckbx:"अपना keybox",ck_t:"अपना keybox",ck_s:"अपना keybox इस्तेमाल करें, ऑटो-डाउनलोड बंद",ck_pick:"keybox फ़ाइल चुनें",ck_none:"कोई फ़ाइल नहीं चुनी",ck_have:"keybox.xml",ck_bad:"यह वैध keybox नहीं है",ck_sel:"चुना गया keybox:",fm_new:"नए पहले",fm_old:"पुराने पहले",fm_empty:"खाली फ़ोल्डर",fm_cancel:"रद्द करें",pak:"लक्ष्य ऐप्स",pak_t:"लक्ष्य ऐप्स",pak_s:"ऐप, मोड और keybox चुनें",pak_search:"ऐप खोजें",pak_default:"डिफ़ॉल्ट keybox",pak_import:"keybox फ़ाइल आयात करें…",pak_mode:"मोड",pak_auto:"ऑटो",pak_auto_s:"DoctorStrong को तय करने दें",pak_gen:"जनरेट",pak_gen_s:"पूरी सर्टिफ़िकेट चेन बनाएँ (!)",pak_hack:"Hack",pak_hack_s:"लीफ़ सर्टिफ़िकेट बदलें (?)",pak_keybox:"Keybox",pak_apply:"लागू करें",pak_ok:"ठीक है",logs:"लॉग एकत्र करें",logs_run:"एकत्र हो रहा…",logs_done:"सहेजा गया:",logs_fail:"विफल, रूट शेल से चलाएँ",logs_slow:"अभी भी चल रहा, /sdcard देखें",tab_main:"कॉन्फ़िगरेशन",tab_adv:"उन्नत",adv:"उन्नत",spoofvars:"spoof वेरिएबल",pak_menu:"मेन्यू",pak_selall:"सभी चुनें",pak_unnec:"अनावश्यक हटाएँ",pak_add_dlg:"पैकेज जोड़ें",pak_add_ph2:"पैकेज.नाम",pak_selall_done:"सभी ऐप चुने गए",pak_unnec_done:"अनावश्यक ऐप हटाए गए",adv_note:"ये विशेष स्थितियों के लिए हैं। जब तक कोई ऐप न कहे, डिफ़ॉल्ट ही रहने दें, STRONG डिफ़ॉल्ट मानों से ही पास होता है।",theme:"थीम",th_sys:"सिस्टम",th_light:"हल्का",th_dark:"गहरा",ind_fetch:"स्थिति ली जा रही…",ind_ok:"स्थिति संकेतक वापस आ गया",ind_fail:"स्थिति नहीं मिली, कनेक्शन नहीं? हर घंटे की जाँच इसे वापस जोड़ देगी",spf_t:"सिस्टम props स्पूफ़ करें",spf_s:"वॉलेट/बैंक ऐप फेल हो तो बंद करें",imp_t:"फिंगरप्रिंट आयात करें",imp_s:"pif.json या pif.prop फ़ाइल लोड करें",hrm_t:"ROM पहचान छिपाएँ",hrm_s:"ROM संस्करण और फ़ास्ट-चार्ज स्विच भी छिपाता है",spp_t:"सुरक्षा पैच स्पूफ़ करें",spp_s:"सिस्टम पैच तिथि को अटेस्टेड तिथि के बराबर रखता है, बंद करने पर रीबूट के बाद असली तिथि दिखेगी",applied:"लागू हुआ, Play Integrity पुनः चालू हो रहा है",imp_run:"आयात हो रहा…",imp_ok:"फिंगरप्रिंट आयात हुआ",imp_bad:"आयात विफल",imp_none:"यह pif.json / pif.prop फ़ाइल नहीं है",pak_add:"पैकेज जोड़ें",pak_add_ph:"com.example.app",pak_add_bad:"मान्य पैकेज नाम दर्ज करें",rst:"रीसेट",rst_t:"डिफ़ॉल्ट पर लौटें",rst_s:"यहाँ की सभी सेटिंग वापस लें और Action फिर चलाएँ",rst_dlg:"डिफ़ॉल्ट पर लौटें?",rst_body:"सभी स्विच, spoof वेरिएबल, जाँच अंतराल और कस्टम पैकेज इंस्टॉल के डिफ़ॉल्ट पर लौट जाते हैं, और डाउनलोड किया fingerprint आयातित की जगह लेता है। आपका keybox और प्रति-ऐप keybox असाइनमेंट बने रहते हैं। फिर Action दोबारा चलता है।",rst_ok:"रीसेट",rst_done:"डिफ़ॉल्ट बहाल, Action चल रहा है",rst_fail:"रीसेट विफल, root शेल से reset_defaults.sh चलाएँ"},
  };
  var AS_I_EXTRA={
    en:{pi_kicker:"Play Integrity",hero_lead:"Looking",hero_strong:"strong.",vd_strong:"All checks passed on this device",vd_device:"Device integrity passed, strong missing",vd_basic:"Basic integrity passed only",vd_fail:"Integrity checks are failing",vd_wait:"Checking device integrity…",run_action:"Run Action",recheck:"Re-check",run_running:"Running…",run_started:"Action started…",run_done:"Action finished · re-checking",rechecking:"Checking…"},
    tr:{pi_kicker:"Play Integrity",hero_lead:"Güçlü",hero_strong:"kal.",vd_strong:"Bu cihazda tüm kontroller geçti",vd_device:"Cihaz bütünlüğü geçti, strong eksik",vd_basic:"Yalnızca temel bütünlük geçti",vd_fail:"Bütünlük kontrolleri başarısız",vd_wait:"Cihaz bütünlüğü kontrol ediliyor…",run_action:"Action'ı çalıştır",recheck:"Yeniden kontrol",run_running:"Çalışıyor…",run_started:"Action başlatıldı…",run_done:"Action tamamlandı · yeniden kontrol",rechecking:"Kontrol ediliyor…"},
    ru:{pi_kicker:"Play Integrity",hero_lead:"Выглядит",hero_strong:"мощно.",vd_strong:"Все проверки пройдены на этом устройстве",vd_device:"Целостность устройства пройдена, strong отсутствует",vd_basic:"Пройдена только базовая целостность",vd_fail:"Проверки целостности не пройдены",vd_wait:"Проверка целостности устройства…",run_action:"Запустить Action",recheck:"Перепроверить",run_running:"Выполняется…",run_started:"Action запущен…",run_done:"Action завершён · перепроверка",rechecking:"Проверка…"},
    es:{pi_kicker:"Play Integrity",hero_lead:"Te ves",hero_strong:"fuerte.",vd_strong:"Todas las comprobaciones superadas en este dispositivo",vd_device:"Integridad del dispositivo ok, falta strong",vd_basic:"Solo se superó la integridad básica",vd_fail:"Fallan las comprobaciones de integridad",vd_wait:"Comprobando la integridad del dispositivo…",run_action:"Ejecutar Action",recheck:"Recomprobar",run_running:"Ejecutando…",run_started:"Action iniciada…",run_done:"Action terminada · recomprobando",rechecking:"Comprobando…"},
    pt:{pi_kicker:"Play Integrity",hero_lead:"Muito",hero_strong:"forte.",vd_strong:"Todas as verificações passaram neste dispositivo",vd_device:"Integridade do dispositivo ok, falta strong",vd_basic:"Apenas a integridade básica passou",vd_fail:"As verificações de integridade estão falhando",vd_wait:"Verificando a integridade do dispositivo…",run_action:"Executar Action",recheck:"Verificar novamente",run_running:"Executando…",run_started:"Action iniciada…",run_done:"Action concluída · verificando",rechecking:"Verificando…"},
    de:{pi_kicker:"Play Integrity",hero_lead:"Sieht",hero_strong:"stark aus.",vd_strong:"Alle Prüfungen auf diesem Gerät bestanden",vd_device:"Geräteintegrität bestanden, strong fehlt",vd_basic:"Nur Basisintegrität bestanden",vd_fail:"Integritätsprüfungen schlagen fehl",vd_wait:"Geräteintegrität wird geprüft…",run_action:"Action ausführen",recheck:"Erneut prüfen",run_running:"Läuft…",run_started:"Action gestartet…",run_done:"Action fertig · prüfe erneut",rechecking:"Prüfe…"},
    fr:{pi_kicker:"Play Integrity",hero_lead:"Tout",hero_strong:"fort.",vd_strong:"Tous les contrôles réussis sur cet appareil",vd_device:"Intégrité de l’appareil ok, strong manquant",vd_basic:"Seule l’intégrité de base est validée",vd_fail:"Les contrôles d’intégrité échouent",vd_wait:"Vérification de l’intégrité de l’appareil…",run_action:"Lancer Action",recheck:"Revérifier",run_running:"En cours…",run_started:"Action lancée…",run_done:"Action terminée · revérification",rechecking:"Vérification…"},
    it:{pi_kicker:"Play Integrity",hero_lead:"Stai",hero_strong:"forte.",vd_strong:"Tutti i controlli superati su questo dispositivo",vd_device:"Integrità dispositivo ok, manca strong",vd_basic:"Solo integrità base superata",vd_fail:"I controlli di integrità falliscono",vd_wait:"Controllo integrità del dispositivo…",run_action:"Esegui Action",recheck:"Ricontrolla",run_running:"Esecuzione…",run_started:"Action avviata…",run_done:"Action completata · nuovo controllo",rechecking:"Controllo…"},
    id:{pi_kicker:"Play Integrity",hero_lead:"Terlihat",hero_strong:"kuat.",vd_strong:"Semua pemeriksaan lolos di perangkat ini",vd_device:"Integritas perangkat lolos, strong belum",vd_basic:"Hanya integritas dasar yang lolos",vd_fail:"Pemeriksaan integritas gagal",vd_wait:"Memeriksa integritas perangkat…",run_action:"Jalankan Action",recheck:"Periksa ulang",run_running:"Menjalankan…",run_started:"Action dimulai…",run_done:"Action selesai · memeriksa ulang",rechecking:"Memeriksa…"},
    vi:{pi_kicker:"Play Integrity",hero_lead:"Trông",hero_strong:"mạnh.",vd_strong:"Tất cả kiểm tra đều đạt trên thiết bị này",vd_device:"Toàn vẹn thiết bị đạt, thiếu strong",vd_basic:"Chỉ toàn vẹn cơ bản đạt",vd_fail:"Kiểm tra toàn vẹn đang thất bại",vd_wait:"Đang kiểm tra toàn vẹn thiết bị…",run_action:"Chạy Action",recheck:"Kiểm tra lại",run_running:"Đang chạy…",run_started:"Đã bắt đầu Action…",run_done:"Action xong · kiểm tra lại",rechecking:"Đang kiểm tra…"},
    ar:{pi_kicker:"Play Integrity",hero_lead:"تبدو",hero_strong:"قوياً.",vd_strong:"اجتازت جميع الفحوصات على هذا الجهاز",vd_device:"سلامة الجهاز ناجحة، وstrong غير متوفر",vd_basic:"سلامة الأساس فقط ناجحة",vd_fail:"فحوصات السلامة تفشل",vd_wait:"جارٍ فحص سلامة الجهاز…",run_action:"تشغيل Action",recheck:"إعادة الفحص",run_running:"جارٍ التنفيذ…",run_started:"بدأ تشغيل Action…",run_done:"اكتمل Action · إعادة الفحص",rechecking:"جارٍ الفحص…"},
    zh:{pi_kicker:"Play Integrity",hero_lead:"状态",hero_strong:"很强。",vd_strong:"此设备已通过全部检查",vd_device:"设备完整性通过，缺少 strong",vd_basic:"仅基础完整性通过",vd_fail:"完整性检查未通过",vd_wait:"正在检查设备完整性…",run_action:"运行 Action",recheck:"重新检查",run_running:"运行中…",run_started:"Action 已启动…",run_done:"Action 已完成 · 重新检查",rechecking:"检查中…"},
    ja:{pi_kicker:"Play Integrity",hero_lead:"絶好調",hero_strong:"です。",vd_strong:"この端末ですべてのチェックに合格",vd_device:"デバイス整合性は合格、strong が不足",vd_basic:"基本整合性のみ合格",vd_fail:"整合性チェックに失敗しています",vd_wait:"デバイスの整合性を確認中…",run_action:"Action を実行",recheck:"再チェック",run_running:"実行中…",run_started:"Action を開始しました…",run_done:"Action 完了 · 再チェック中",rechecking:"確認中…"},
    ko:{pi_kicker:"Play Integrity",hero_lead:"강해",hero_strong:"보여요.",vd_strong:"이 기기에서 모든 검사를 통과했습니다",vd_device:"기기 무결성 통과, strong 누락",vd_basic:"기본 무결성만 통과했습니다",vd_fail:"무결성 검사가 실패하고 있습니다",vd_wait:"기기 무결성을 확인하는 중…",run_action:"Action 실행",recheck:"다시 확인",run_running:"실행 중…",run_started:"Action을 시작했습니다…",run_done:"Action 완료 · 다시 확인 중",rechecking:"확인 중…"},
    hi:{pi_kicker:"Play Integrity",hero_lead:"दिखते",hero_strong:"मज़बूत।",vd_strong:"इस डिवाइस पर सभी जाँच पास हुईं",vd_device:"डिवाइस इंटीग्रिटी पास, strong नहीं",vd_basic:"केवल बेसिक इंटीग्रिटी पास",vd_fail:"इंटीग्रिटी जाँच विफल हो रही हैं",vd_wait:"डिवाइस इंटीग्रिटी जाँची जा रही…",run_action:"Action चलाएँ",recheck:"फिर जाँचें",run_running:"चल रहा…",run_started:"Action शुरू हुआ…",run_done:"Action पूरा · फिर जाँच",rechecking:"जाँच हो रही…"}
  };
  Object.keys(AS_I_EXTRA).forEach(function(code){ if(!AS_I[code]) return; Object.keys(AS_I_EXTRA[code]).forEach(function(k){ if(!AS_I[code][k]) AS_I[code][k]=AS_I_EXTRA[code][k]; }); });
  // Advanced → Property spoofing.
  var AS_I_PROP={
    en:{prop_spoof:"Property spoofing",psp_t:"Spoof system properties",psp_s:"Spoof some system properties",psp_os_t:"Spoof OS security patch level property",psp_vendor_t:"Spoof vendor security patch level property",psp_on:"Applied · reboot to restore real values",psp_off:"Off · reboot to restore real values"},
    tr:{prop_spoof:"Özellik taklidi",psp_t:"Sistem özelliklerini taklit et",psp_s:"Bazı sistem özelliklerini taklit et",psp_os_t:"OS güvenlik yaması düzeyi özelliğini taklit et",psp_vendor_t:"Satıcı güvenlik yaması düzeyi özelliğini taklit et",psp_on:"Uygulandı · gerçek değerler için yeniden başlatın",psp_off:"Kapalı · gerçek değerler için yeniden başlatın"},
    ru:{prop_spoof:"Подмена свойств",psp_t:"Подменить системные свойства",psp_s:"Подменить некоторые системные свойства",psp_os_t:"Подменить свойство уровня исправлений ОС",psp_vendor_t:"Подменить свойство уровня исправлений вендора",psp_on:"Применено · для возврата значений перезагрузите",psp_off:"Выключено · для возврата значений перезагрузите"},
    es:{prop_spoof:"Suplantación de propiedades",psp_t:"Suplantar propiedades del sistema",psp_s:"Suplantar algunas propiedades del sistema",psp_os_t:"Suplantar propiedad del nivel de parche de seguridad del SO",psp_vendor_t:"Suplantar propiedad del nivel de parche de seguridad del fabricante",psp_on:"Aplicado · reinicia para restaurar los valores reales",psp_off:"Desactivado · reinicia para restaurar los valores reales"},
    pt:{prop_spoof:"Simulação de propriedades",psp_t:"Simular propriedades do sistema",psp_s:"Simular algumas propriedades do sistema",psp_os_t:"Simular propriedade do nível de patch de segurança do SO",psp_vendor_t:"Simular propriedade do nível de patch de segurança do fornecedor",psp_on:"Aplicado · reinicie para restaurar os valores reais",psp_off:"Desativado · reinicie para restaurar os valores reais"},
    de:{prop_spoof:"Eigenschafts-Spoofing",psp_t:"Systemeigenschaften fälschen",psp_s:"Einige Systemeigenschaften fälschen",psp_os_t:"OS-Sicherheitspatch-Eigenschaft fälschen",psp_vendor_t:"Hersteller-Sicherheitspatch-Eigenschaft fälschen",psp_on:"Übernommen · zum Wiederherstellen neu starten",psp_off:"Aus · zum Wiederherstellen neu starten"},
    fr:{prop_spoof:"Usurpation de propriétés",psp_t:"Usurper les propriétés système",psp_s:"Usurper certaines propriétés système",psp_os_t:"Usurper la propriété du niveau de patch de sécurité de l’OS",psp_vendor_t:"Usurper la propriété du niveau de patch de sécurité du fournisseur",psp_on:"Appliqué · redémarrez pour restaurer les vraies valeurs",psp_off:"Désactivé · redémarrez pour restaurer les vraies valeurs"},
    it:{prop_spoof:"Spoofing proprietà",psp_t:"Spoof proprietà di sistema",psp_s:"Spoof di alcune proprietà di sistema",psp_os_t:"Spoof proprietà livello patch di sicurezza OS",psp_vendor_t:"Spoof proprietà livello patch di sicurezza vendor",psp_on:"Applicato · riavvia per ripristinare i valori reali",psp_off:"Disattivato · riavvia per ripristinare i valori reali"},
    id:{prop_spoof:"Pemalsuan properti",psp_t:"Palsukan properti sistem",psp_s:"Palsukan beberapa properti sistem",psp_os_t:"Palsukan properti level patch keamanan OS",psp_vendor_t:"Palsukan properti level patch keamanan vendor",psp_on:"Diterapkan · mulai ulang untuk memulihkan nilai asli",psp_off:"Nonaktif · mulai ulang untuk memulihkan nilai asli"},
    vi:{prop_spoof:"Giả lập thuộc tính",psp_t:"Giả lập thuộc tính hệ thống",psp_s:"Giả lập một số thuộc tính hệ thống",psp_os_t:"Giả lập thuộc tính mức vá bảo mật OS",psp_vendor_t:"Giả lập thuộc tính mức vá bảo mật nhà cung cấp",psp_on:"Đã áp dụng · khởi động lại để khôi phục giá trị thật",psp_off:"Đã tắt · khởi động lại để khôi phục giá trị thật"},
    ar:{prop_spoof:"انتحال الخصائص",psp_t:"انتحال خصائص النظام",psp_s:"انتحال بعض خصائص النظام",psp_os_t:"انتحال خاصية مستوى ترقيع أمان النظام",psp_vendor_t:"انتحال خاصية مستوى ترقيع أمان الشركة المصنعة",psp_on:"تم التطبيق · أعد التشغيل لاستعادة القيم الحقيقية",psp_off:"متوقف · أعد التشغيل لاستعادة القيم الحقيقية"},
    zh:{prop_spoof:"属性伪装",psp_t:"伪装系统属性",psp_s:"伪装部分系统属性",psp_os_t:"伪装操作系统安全补丁级别属性",psp_vendor_t:"伪装厂商安全补丁级别属性",psp_on:"已应用 · 重启后恢复真实值",psp_off:"已关闭 · 重启后恢复真实值"},
    ja:{prop_spoof:"プロパティ偽装",psp_t:"システムプロパティを偽装",psp_s:"一部のシステムプロパティを偽装",psp_os_t:"OS セキュリティパッチレベルのプロパティを偽装",psp_vendor_t:"ベンダーセキュリティパッチレベルのプロパティを偽装",psp_on:"適用しました · 元の値に戻すには再起動",psp_off:"オフ · 元の値に戻すには再起動"},
    ko:{prop_spoof:"속성 스푸핑",psp_t:"시스템 속성 스푸핑",psp_s:"일부 시스템 속성 스푸핑",psp_os_t:"OS 보안 패치 수준 속성 스푸핑",psp_vendor_t:"공급업체 보안 패치 수준 속성 스푸핑",psp_on:"적용됨 · 실제 값으로 되돌리려면 재부팅하세요",psp_off:"꺼짐 · 실제 값으로 되돌리려면 재부팅하세요"},
    hi:{prop_spoof:"प्रॉपर्टी स्पूफ़िंग",psp_t:"सिस्टम प्रॉपर्टी स्पूफ़ करें",psp_s:"कुछ सिस्टम प्रॉपर्टी स्पूफ़ करें",psp_os_t:"OS सुरक्षा पैच स्तर प्रॉपर्टी स्पूफ़ करें",psp_vendor_t:"वेंडर सुरक्षा पैच स्तर प्रॉपर्टी स्पूफ़ करें",psp_on:"लागू हुआ · असली मान बहाल करने के लिए रीबूट करें",psp_off:"बंद · असली मान बहाल करने के लिए रीबूट करें"}
  };
  Object.keys(AS_I_PROP).forEach(function(code){ if(!AS_I[code]) return; Object.keys(AS_I_PROP[code]).forEach(function(k){ if(!AS_I[code][k]) AS_I[code][k]=AS_I_PROP[code][k]; }); });
  // Per-partition security patch UI. Overrides the older property-spoof strings
  // and is applied after AS_I_PROP so it wins even when a key already exists.
  var AS_I_PATCH={
    en:{psp_t:"Spoof build & boot props",psp_s:"Build, verified boot & debug props; does not touch security_patch.txt",psp_os_t:"Spoof system security patch",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Spoof vendor security patch",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Spoof boot security patch",psp_boot_s:"security_patch.txt: boot · no Android property",pm_manual:"Manual",psp_mode:"Mode",psp_desc:"Choose Auto to follow the active fingerprint, or Manual to set a custom date. Switching it off restores the fingerprint date.",psp_custom_date:"Custom date",psp_custom_date_s:"YYYY-MM-DD · used only in Manual mode",psp_save_note:"Saving enables spoofing for this partition and applies the new date.",psp_saved:"Security patch applied"},
    tr:{psp_t:"Build ve boot özelliklerini taklit et",psp_s:"Build, doğrulanmış boot ve hata ayıklama özellikleri; security_patch.txt'ye dokunmaz",psp_os_t:"Sistem güvenlik yamasını taklit et",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Satıcı güvenlik yamasını taklit et",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Boot güvenlik yamasını taklit et",psp_boot_s:"security_patch.txt: boot · Android özelliği yok",pm_manual:"Manuel",psp_mode:"Mod",psp_desc:"Aktif fingerprint'i izlemek için Otomatik, özel tarih için Manuel seçin. Kapatmak fingerprint tarihini geri getirir.",psp_custom_date:"Özel tarih",psp_custom_date_s:"YYYY-AA-GG · yalnızca Manuel modda",psp_save_note:"Kaydetmek bu bölüm için taklidi açar ve yeni tarihi uygular.",psp_saved:"Güvenlik yaması uygulandı"},
    ru:{psp_t:"Подменить свойства сборки и загрузки",psp_s:"Свойства сборки, проверенной загрузки и отладки; не меняет security_patch.txt",psp_os_t:"Подменить системный уровень исправлений",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Подменить уровень исправлений вендора",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Подменить уровень исправлений загрузки",psp_boot_s:"security_patch.txt: boot · нет свойства Android",pm_manual:"Вручную",psp_mode:"Режим",psp_desc:"Выберите «Авто», чтобы следовать активному fingerprint, или «Вручную», чтобы задать свою дату. Отключение возвращает дату fingerprint.",psp_custom_date:"Своя дата",psp_custom_date_s:"ГГГГ-ММ-ДД · только в ручном режиме",psp_save_note:"Сохранение включает подмену для этого раздела и применяет новую дату.",psp_saved:"Уровень исправлений применён"},
    es:{psp_t:"Suplantar props de build y boot",psp_s:"Props de build, arranque verificado y depuración; no toca security_patch.txt",psp_os_t:"Suplantar parche de seguridad del sistema",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Suplantar parche de seguridad del fabricante",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Suplantar parche de seguridad de arranque",psp_boot_s:"security_patch.txt: boot · sin propiedad Android",pm_manual:"Manual",psp_mode:"Modo",psp_desc:"Elige Auto para seguir el fingerprint activo o Manual para fijar una fecha. Desactivarlo restaura la fecha del fingerprint.",psp_custom_date:"Fecha personalizada",psp_custom_date_s:"AAAA-MM-DD · solo en modo Manual",psp_save_note:"Guardar activa la suplantación de esta partición y aplica la nueva fecha.",psp_saved:"Parche de seguridad aplicado"},
    pt:{psp_t:"Simular props de build e boot",psp_s:"Props de build, boot verificado e depuração; não altera security_patch.txt",psp_os_t:"Simular patch de segurança do sistema",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Simular patch de segurança do fornecedor",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Simular patch de segurança de boot",psp_boot_s:"security_patch.txt: boot · sem propriedade Android",pm_manual:"Manual",psp_mode:"Modo",psp_desc:"Escolha Auto para seguir o fingerprint ativo ou Manual para definir uma data. Desativar restaura a data do fingerprint.",psp_custom_date:"Data personalizada",psp_custom_date_s:"AAAA-MM-DD · apenas no modo Manual",psp_save_note:"Salvar ativa a simulação desta partição e aplica a nova data.",psp_saved:"Patch de segurança aplicado"},
    de:{psp_t:"Build- & Boot-Props fälschen",psp_s:"Build-, Verified-Boot- und Debug-Props; security_patch.txt bleibt unberührt",psp_os_t:"System-Sicherheitspatch fälschen",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Hersteller-Sicherheitspatch fälschen",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Boot-Sicherheitspatch fälschen",psp_boot_s:"security_patch.txt: boot · keine Android-Eigenschaft",pm_manual:"Manuell",psp_mode:"Modus",psp_desc:"Auto folgt dem aktiven Fingerprint, Manuell setzt ein eigenes Datum. Beim Ausschalten wird das Fingerprint-Datum wiederhergestellt.",psp_custom_date:"Benutzerdefiniertes Datum",psp_custom_date_s:"JJJJ-MM-TT · nur im manuellen Modus",psp_save_note:"Speichern aktiviert das Spoofing für diese Partition und wendet das neue Datum an.",psp_saved:"Sicherheitspatch angewendet"},
    fr:{psp_t:"Usurper les props build et boot",psp_s:"Props de build, boot vérifié et débogage ; ne touche pas à security_patch.txt",psp_os_t:"Usurper le patch de sécurité système",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Usurper le patch de sécurité du fabricant",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Usurper le patch de sécurité de démarrage",psp_boot_s:"security_patch.txt: boot · aucune propriété Android",pm_manual:"Manuel",psp_mode:"Mode",psp_desc:"Choisissez Auto pour suivre le fingerprint actif ou Manuel pour définir une date. La désactivation restaure la date du fingerprint.",psp_custom_date:"Date personnalisée",psp_custom_date_s:"AAAA-MM-JJ · uniquement en mode Manuel",psp_save_note:"Enregistrer active l’usurpation pour cette partition et applique la nouvelle date.",psp_saved:"Patch de sécurité appliqué"},
    it:{psp_t:"Spoof props di build e boot",psp_s:"Props build, boot verificato e debug; non tocca security_patch.txt",psp_os_t:"Spoof patch di sicurezza di sistema",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Spoof patch di sicurezza vendor",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Spoof patch di sicurezza boot",psp_boot_s:"security_patch.txt: boot · nessuna proprietà Android",pm_manual:"Manuale",psp_mode:"Modalità",psp_desc:"Scegli Auto per seguire il fingerprint attivo o Manuale per impostare una data. Disattivandolo torna la data del fingerprint.",psp_custom_date:"Data personalizzata",psp_custom_date_s:"AAAA-MM-GG · solo in modalità Manuale",psp_save_note:"Il salvataggio attiva lo spoof per questa partizione e applica la nuova data.",psp_saved:"Patch di sicurezza applicata"},
    id:{psp_t:"Palsukan props build & boot",psp_s:"Props build, boot terverifikasi & debug; tidak menyentuh security_patch.txt",psp_os_t:"Palsukan patch keamanan sistem",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Palsukan patch keamanan vendor",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Palsukan patch keamanan boot",psp_boot_s:"security_patch.txt: boot · tidak ada properti Android",pm_manual:"Manual",psp_mode:"Mode",psp_desc:"Pilih Auto untuk mengikuti fingerprint aktif atau Manual untuk menentukan tanggal. Menonaktifkannya mengembalikan tanggal fingerprint.",psp_custom_date:"Tanggal khusus",psp_custom_date_s:"TTTT-BB-HH · hanya di mode Manual",psp_save_note:"Menyimpan mengaktifkan pemalsuan untuk partisi ini dan menerapkan tanggal baru.",psp_saved:"Patch keamanan diterapkan"},
    vi:{psp_t:"Giả lập props build & boot",psp_s:"Props build, boot đã xác minh & gỡ lỗi; không đụng security_patch.txt",psp_os_t:"Giả lập bản vá bảo mật hệ thống",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"Giả lập bản vá bảo mật nhà cung cấp",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"Giả lập bản vá bảo mật khởi động",psp_boot_s:"security_patch.txt: boot · không có thuộc tính Android",pm_manual:"Thủ công",psp_mode:"Chế độ",psp_desc:"Chọn Tự động để theo fingerprint hiện hành hoặc Thủ công để đặt ngày riêng. Tắt sẽ khôi phục ngày của fingerprint.",psp_custom_date:"Ngày tùy chỉnh",psp_custom_date_s:"YYYY-MM-DD · chỉ dùng ở chế độ Thủ công",psp_save_note:"Lưu sẽ bật giả lập cho phân vùng này và áp dụng ngày mới.",psp_saved:"Đã áp dụng bản vá bảo mật"},
    ar:{psp_t:"انتحال خصائص البناء والإقلاع",psp_s:"خصائص البناء والإقلاع الموثوق والتصحيح؛ لا تمس security_patch.txt",psp_os_t:"انتحال ترقيع أمان النظام",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"انتحال ترقيع أمان الشركة المصنعة",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"انتحال ترقيع أمان الإقلاع",psp_boot_s:"security_patch.txt: boot · لا توجد خاصية Android",pm_manual:"يدوي",psp_mode:"الوضع",psp_desc:"اختر تلقائي لاتباع الـ fingerprint النشط أو يدوي لتعيين تاريخ مخصص. الإيقاف يعيد تاريخ الـ fingerprint.",psp_custom_date:"تاريخ مخصص",psp_custom_date_s:"YYYY-MM-DD · يُستخدم في الوضع اليدوي فقط",psp_save_note:"الحفظ يفعّل الانتحال لهذا القسم ويطبّق التاريخ الجديد.",psp_saved:"تم تطبيق ترقيع الأمان"},
    zh:{psp_t:"伪装构建与启动属性",psp_s:"构建、验证启动与调试属性；不会修改 security_patch.txt",psp_os_t:"伪装系统安全补丁",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"伪装厂商安全补丁",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"伪装启动安全补丁",psp_boot_s:"security_patch.txt: boot · 无 Android 属性",pm_manual:"手动",psp_mode:"模式",psp_desc:"选择自动可跟随当前指纹，选择手动可设置自定义日期。关闭后会恢复指纹日期。",psp_custom_date:"自定义日期",psp_custom_date_s:"YYYY-MM-DD · 仅在手动模式使用",psp_save_note:"保存会为此分区开启伪装并应用新日期。",psp_saved:"安全补丁已应用"},
    ja:{psp_t:"ビルドとブートのプロパティを偽装",psp_s:"ビルド・検証ブート・デバッグのプロパティ。security_patch.txt は変更しません",psp_os_t:"システム セキュリティパッチを偽装",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"ベンダー セキュリティパッチを偽装",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"ブート セキュリティパッチを偽装",psp_boot_s:"security_patch.txt: boot · Android プロパティなし",pm_manual:"手動",psp_mode:"モード",psp_desc:"自動は現在のフィンガープリントに従い、手動はカスタム日付を設定します。オフにするとフィンガープリントの日付に戻ります。",psp_custom_date:"カスタム日付",psp_custom_date_s:"YYYY-MM-DD · 手動モードのみ",psp_save_note:"保存するとこのパーティションの偽装が有効になり、新しい日付が適用されます。",psp_saved:"セキュリティパッチを適用しました"},
    ko:{psp_t:"빌드 및 부팅 속성 스푸핑",psp_s:"빌드, 검증된 부팅 및 디버그 속성; security_patch.txt는 변경하지 않음",psp_os_t:"시스템 보안 패치 스푸핑",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"공급업체 보안 패치 스푸핑",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"부팅 보안 패치 스푸핑",psp_boot_s:"security_patch.txt: boot · Android 속성 없음",pm_manual:"수동",psp_mode:"모드",psp_desc:"자동은 활성 지문을 따르고 수동은 사용자 지정 날짜를 설정합니다. 끄면 지문 날짜로 복원됩니다.",psp_custom_date:"사용자 지정 날짜",psp_custom_date_s:"YYYY-MM-DD · 수동 모드에서만 사용",psp_save_note:"저장하면 이 파티션의 스푸핑이 활성화되고 새 날짜가 적용됩니다.",psp_saved:"보안 패치가 적용됨"},
    hi:{psp_t:"बिल्ड और बूट प्रॉपर्टी स्पूफ़ करें",psp_s:"बिल्ड, सत्यापित बूट और डीबग प्रॉपर्टी; security_patch.txt को नहीं छूता",psp_os_t:"सिस्टम सुरक्षा पैच स्पूफ़ करें",psp_os_s:"security_patch.txt: system · ro.build.version.security_patch",psp_vendor_t:"वेंडर सुरक्षा पैच स्पूफ़ करें",psp_vendor_s:"security_patch.txt: vendor · ro.vendor.build.security_patch",psp_boot_t:"बूट सुरक्षा पैच स्पूफ़ करें",psp_boot_s:"security_patch.txt: boot · कोई Android प्रॉपर्टी नहीं",pm_manual:"मैनुअल",psp_mode:"मोड",psp_desc:"सक्रिय fingerprint का अनुसरण करने के लिए ऑटो, या कस्टम तिथि के लिए मैनुअल चुनें। बंद करने पर fingerprint की तिथि वापस आ जाती है।",psp_custom_date:"कस्टम तिथि",psp_custom_date_s:"YYYY-MM-DD · केवल मैनुअल मोड में",psp_save_note:"सहेजने पर इस पार्टिशन की स्पूफ़िंग चालू होती है और नई तिथि लागू होती है।",psp_saved:"सुरक्षा पैच लागू हुआ"}
  };
  Object.keys(AS_I_PATCH).forEach(function(code){ if(!AS_I[code]) return; Object.keys(AS_I_PATCH[code]).forEach(function(k){ AS_I[code][k]=AS_I_PATCH[code][k]; }); });
  // Keybox manufacturer match UI.
  var AS_I_MFR={
  "en": {
    "mfr_t": "Manufacturer match",
    "mfr_s": "Auto-fetch a keybox matching this device",
    "mfr_ok": "Keybox matches this device",
    "mfr_none": "No matching keybox",
    "mfr_err": "Keybox match check failed",
    "mfr_wait": "Waiting for next check",
    "mfr_off": "Manufacturer match off",
    "mfr_off_b": "Off",
    "mfr_off_s": "Disabled while custom keybox is active",
    "mfr_none_s": "No keybox found for",
    "mfr_none_b": "No match",
    "mfr_err_b": "Error",
    "mfr_r_mfr": "Device manufacturer unknown",
    "mfr_r_net": "Keybox sources unreachable",
    "mfr_r_dl": "Matching keybox download failed",
    "mfr_diag_t": "Manufacturer match",
    "kb_src_mfr": "Handled by manufacturer match",
    "kb_lbl_mfr": "Match",
    "kb_lbl_nomatch": "No match",
    "kb_lbl_mfrerr": "Match error",
    "mfr_checking": "Checking manufacturer match…",
    "mfr_src_t": "Match sources",
    "mfr_src_desc": "Choose one or more keybox sources for manufacturer matching.",
    "mfr_src_warn": "Sources may not have a valid keybox for your device. If none is found, do not use manufacturer matching.",
    "mfr_src_repo_note": "Keybox Repo ranks by expiry and downloads matching keys automatically through the Evoker mirror.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "All sources",
    "mfr_src_need": "Select at least one source",
    "mfr_src_saved": "Sources saved, checking keybox…",
    "mfr_r_repo": "Keybox Repo needs Evoker RKP or Keybox Hub"
  },
  "tr": {
    "mfr_t": "Üretici eşleşmesi",
    "mfr_s": "Bu cihazla eşleşen keybox otomatik indirilir",
    "mfr_ok": "Keybox bu cihazla eşleşiyor",
    "mfr_none": "Eşleşen keybox yok",
    "mfr_err": "Keybox eşleşme kontrolü başarısız",
    "mfr_wait": "Sonraki kontrol bekleniyor",
    "mfr_off": "Üretici eşleşmesi kapalı",
    "mfr_off_b": "Kapalı",
    "mfr_off_s": "Özel keybox etkinken devre dışı",
    "mfr_none_s": "Keybox bulunamadı:",
    "mfr_none_b": "Eşleşme yok",
    "mfr_err_b": "Hata",
    "mfr_r_mfr": "Cihaz üreticisi bilinmiyor",
    "mfr_r_net": "Keybox kaynaklarına ulaşılamıyor",
    "mfr_r_dl": "Eşleşen keybox indirilemedi",
    "mfr_diag_t": "Üretici eşleşmesi",
    "kb_src_mfr": "Üretici eşleşmesi tarafından yönetilir",
    "kb_lbl_mfr": "Eşleşme",
    "kb_lbl_nomatch": "Eşleşme yok",
    "kb_lbl_mfrerr": "Eşleşme hatası",
    "mfr_checking": "Üretici eşleşmesi kontrol ediliyor…",
    "mfr_src_t": "Eşleşme kaynakları",
    "mfr_src_desc": "Üretici eşleşmesi için bir veya daha fazla keybox kaynağı seçin.",
    "mfr_src_warn": "Kaynaklarda cihazınız için geçerli bir keybox olmayabilir. Bulunamazsa üretici eşleştirmesini kullanmayın.",
    "mfr_src_repo_note": "Keybox Repo son kullanma tarihine göre sıralar ve eşleşen anahtarları Evoker aynası üzerinden otomatik indirir.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Tüm kaynaklar",
    "mfr_src_need": "En az bir kaynak seçin",
    "mfr_src_saved": "Kaynaklar kaydedildi, keybox kontrol ediliyor…",
    "mfr_r_repo": "Keybox Repo için Evoker RKP veya Keybox Hub gerekli"
  },
  "ru": {
    "mfr_t": "Совпадение производителя",
    "mfr_s": "Автозагрузка keybox для производителя устройства",
    "mfr_ok": "Keybox соответствует устройству",
    "mfr_none": "Нет подходящего keybox",
    "mfr_err": "Ошибка проверки соответствия keybox",
    "mfr_wait": "Ожидание следующей проверки",
    "mfr_off": "Совпадение производителя выключено",
    "mfr_off_b": "Выкл",
    "mfr_off_s": "Отключено при активном пользовательском keybox",
    "mfr_none_s": "Keybox не найден для",
    "mfr_none_b": "Нет совпадения",
    "mfr_err_b": "Ошибка",
    "mfr_r_mfr": "Производитель устройства неизвестен",
    "mfr_r_net": "Источники keybox недоступны",
    "mfr_r_dl": "Не удалось скачать подходящий keybox",
    "mfr_diag_t": "Совпадение производителя",
    "kb_src_mfr": "Управляется совпадением производителя",
    "kb_lbl_mfr": "Совпадение",
    "kb_lbl_nomatch": "Нет совпадения",
    "kb_lbl_mfrerr": "Ошибка совпадения",
    "mfr_checking": "Проверка совпадения производителя…",
    "mfr_src_t": "Источники сопоставления",
    "mfr_src_desc": "Выберите один или несколько источников keybox для сопоставления производителя.",
    "mfr_src_warn": "В источниках может не быть действительного keybox для вашего устройства. Если подходящий не найден, не используйте сопоставление производителя.",
    "mfr_src_repo_note": "Keybox Repo сортирует по сроку действия и автоматически загружает подходящие ключи через зеркало Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Все источники",
    "mfr_src_need": "Выберите хотя бы один источник",
    "mfr_src_saved": "Источники сохранены, проверка keybox…",
    "mfr_r_repo": "Для Keybox Repo нужен Evoker RKP или Keybox Hub"
  },
  "es": {
    "mfr_t": "Coincidencia de fabricante",
    "mfr_s": "Descargar automáticamente un keybox del fabricante",
    "mfr_ok": "El keybox coincide con este dispositivo",
    "mfr_none": "No hay keybox compatible",
    "mfr_err": "Falló la comprobación de coincidencia",
    "mfr_wait": "Esperando la próxima comprobación",
    "mfr_off": "Coincidencia de fabricante desactivada",
    "mfr_off_b": "Desactivado",
    "mfr_off_s": "Desactivado mientras el keybox personalizado esté activo",
    "mfr_none_s": "No se encontró keybox para",
    "mfr_none_b": "Sin coincidencia",
    "mfr_err_b": "Error",
    "mfr_r_mfr": "Fabricante del dispositivo desconocido",
    "mfr_r_net": "Fuentes de keybox inaccesibles",
    "mfr_r_dl": "No se pudo descargar el keybox compatible",
    "mfr_diag_t": "Coincidencia de fabricante",
    "kb_src_mfr": "Gestionado por la coincidencia de fabricante",
    "kb_lbl_mfr": "Coincide",
    "kb_lbl_nomatch": "Sin coincidencia",
    "kb_lbl_mfrerr": "Error de coincidencia",
    "mfr_checking": "Comprobando coincidencia de fabricante…",
    "mfr_src_t": "Fuentes de coincidencia",
    "mfr_src_desc": "Elige una o más fuentes de keybox para la coincidencia del fabricante.",
    "mfr_src_warn": "Es posible que las fuentes no tengan una keybox válida para tu dispositivo. Si no se encuentra ninguna, no uses la coincidencia de fabricante.",
    "mfr_src_repo_note": "Keybox Repo ordena por caducidad y descarga automáticamente las claves coincidentes mediante el espejo Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Todas las fuentes",
    "mfr_src_need": "Selecciona al menos una fuente",
    "mfr_src_saved": "Fuentes guardadas, comprobando keybox…",
    "mfr_r_repo": "Keybox Repo necesita Evoker RKP o Keybox Hub"
  },
  "pt": {
    "mfr_t": "Correspondência do fabricante",
    "mfr_s": "Baixar automaticamente um keybox do fabricante",
    "mfr_ok": "O keybox corresponde a este dispositivo",
    "mfr_none": "Nenhum keybox correspondente",
    "mfr_err": "Falha na verificação de correspondência",
    "mfr_wait": "Aguardando a próxima verificação",
    "mfr_off": "Correspondência do fabricante desativada",
    "mfr_off_b": "Desativado",
    "mfr_off_s": "Desativado enquanto um keybox personalizado estiver ativo",
    "mfr_none_s": "Nenhum keybox encontrado para",
    "mfr_none_b": "Sem correspondência",
    "mfr_err_b": "Erro",
    "mfr_r_mfr": "Fabricante do dispositivo desconhecido",
    "mfr_r_net": "Fontes de keybox inacessíveis",
    "mfr_r_dl": "Falha ao baixar o keybox correspondente",
    "mfr_diag_t": "Correspondência do fabricante",
    "kb_src_mfr": "Gerenciado pela correspondência do fabricante",
    "kb_lbl_mfr": "Corresponde",
    "kb_lbl_nomatch": "Sem correspondência",
    "kb_lbl_mfrerr": "Erro de correspondência",
    "mfr_checking": "Verificando correspondência do fabricante…",
    "mfr_src_t": "Fontes de correspondência",
    "mfr_src_desc": "Escolha uma ou mais fontes de keybox para a correspondência do fabricante.",
    "mfr_src_warn": "As fontes podem não ter uma keybox válida para o seu dispositivo. Se nenhuma for encontrada, não use a correspondência de fabricante.",
    "mfr_src_repo_note": "O Keybox Repo ordena por validade e baixa automaticamente as chaves correspondentes pelo espelho Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Todas as fontes",
    "mfr_src_need": "Selecione pelo menos uma fonte",
    "mfr_src_saved": "Fontes salvas, verificando keybox…",
    "mfr_r_repo": "Keybox Repo requer Evoker RKP ou Keybox Hub"
  },
  "de": {
    "mfr_t": "Herstellerübereinstimmung",
    "mfr_s": "Keybox für den Gerätehersteller automatisch laden",
    "mfr_ok": "Keybox passt zu diesem Gerät",
    "mfr_none": "Keine passende Keybox",
    "mfr_err": "Keybox-Übereinstimmungsprüfung fehlgeschlagen",
    "mfr_wait": "Warten auf die nächste Prüfung",
    "mfr_off": "Herstellerübereinstimmung aus",
    "mfr_off_b": "Aus",
    "mfr_off_s": "Deaktiviert, solange eine benutzerdefinierte Keybox aktiv ist",
    "mfr_none_s": "Keine Keybox gefunden für",
    "mfr_none_b": "Keine Übereinstimmung",
    "mfr_err_b": "Fehler",
    "mfr_r_mfr": "Gerätehersteller unbekannt",
    "mfr_r_net": "Keybox-Quellen nicht erreichbar",
    "mfr_r_dl": "Passende Keybox konnte nicht geladen werden",
    "mfr_diag_t": "Herstellerübereinstimmung",
    "kb_src_mfr": "Von der Herstellerübereinstimmung verwaltet",
    "kb_lbl_mfr": "Übereinstimmung",
    "kb_lbl_nomatch": "Keine Übereinstimmung",
    "kb_lbl_mfrerr": "Übereinstimmungsfehler",
    "mfr_checking": "Herstellerübereinstimmung wird geprüft…",
    "mfr_src_t": "Übereinstimmungsquellen",
    "mfr_src_desc": "Wähle eine oder mehrere Keybox-Quellen für die Herstellerübereinstimmung.",
    "mfr_src_warn": "Die Quellen haben möglicherweise keine gültige Keybox für dein Gerät. Wird keine gefunden, verwende die Herstellerübereinstimmung nicht.",
    "mfr_src_repo_note": "Keybox Repo sortiert nach Ablauf und lädt passende Schlüssel automatisch über den Evoker-Spiegel herunter.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Alle Quellen",
    "mfr_src_need": "Mindestens eine Quelle wählen",
    "mfr_src_saved": "Quellen gespeichert, Keybox wird geprüft…",
    "mfr_r_repo": "Keybox Repo benötigt Evoker RKP oder Keybox Hub"
  },
  "fr": {
    "mfr_t": "Correspondance fabricant",
    "mfr_s": "Télécharger automatiquement une keybox du fabricant",
    "mfr_ok": "La keybox correspond à cet appareil",
    "mfr_none": "Aucune keybox correspondante",
    "mfr_err": "Échec de la vérification de correspondance",
    "mfr_wait": "En attente de la prochaine vérification",
    "mfr_off": "Correspondance fabricant désactivée",
    "mfr_off_b": "Désactivé",
    "mfr_off_s": "Désactivé tant qu’une keybox personnalisée est active",
    "mfr_none_s": "Aucune keybox trouvée pour",
    "mfr_none_b": "Aucune correspondance",
    "mfr_err_b": "Erreur",
    "mfr_r_mfr": "Fabricant de l’appareil inconnu",
    "mfr_r_net": "Sources de keybox inaccessibles",
    "mfr_r_dl": "Échec du téléchargement de la keybox correspondante",
    "mfr_diag_t": "Correspondance fabricant",
    "kb_src_mfr": "Géré par la correspondance fabricant",
    "kb_lbl_mfr": "Correspondance",
    "kb_lbl_nomatch": "Aucune correspondance",
    "kb_lbl_mfrerr": "Erreur de correspondance",
    "mfr_checking": "Vérification de la correspondance fabricant…",
    "mfr_src_t": "Sources de correspondance",
    "mfr_src_desc": "Choisissez une ou plusieurs sources de keybox pour la correspondance du fabricant.",
    "mfr_src_warn": "Les sources peuvent ne pas contenir de keybox valide pour votre appareil. Si aucune n’est trouvée, n’utilisez pas la correspondance fabricant.",
    "mfr_src_repo_note": "Keybox Repo classe par expiration et télécharge automatiquement les clés correspondantes via le miroir Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Toutes les sources",
    "mfr_src_need": "Sélectionnez au moins une source",
    "mfr_src_saved": "Sources enregistrées, vérification de la keybox…",
    "mfr_r_repo": "Keybox Repo nécessite Evoker RKP ou Keybox Hub"
  },
  "it": {
    "mfr_t": "Corrispondenza produttore",
    "mfr_s": "Scarica automaticamente una keybox del produttore",
    "mfr_ok": "La keybox corrisponde a questo dispositivo",
    "mfr_none": "Nessuna keybox corrispondente",
    "mfr_err": "Controllo corrispondenza keybox non riuscito",
    "mfr_wait": "In attesa del prossimo controllo",
    "mfr_off": "Corrispondenza produttore disattivata",
    "mfr_off_b": "Off",
    "mfr_off_s": "Disattivata mentre è attiva una keybox personalizzata",
    "mfr_none_s": "Nessuna keybox trovata per",
    "mfr_none_b": "Nessuna corrispondenza",
    "mfr_err_b": "Errore",
    "mfr_r_mfr": "Produttore del dispositivo sconosciuto",
    "mfr_r_net": "Fonti keybox non raggiungibili",
    "mfr_r_dl": "Download della keybox corrispondente non riuscito",
    "mfr_diag_t": "Corrispondenza produttore",
    "kb_src_mfr": "Gestita dalla corrispondenza produttore",
    "kb_lbl_mfr": "Corrisponde",
    "kb_lbl_nomatch": "Nessuna corrispondenza",
    "kb_lbl_mfrerr": "Errore di corrispondenza",
    "mfr_checking": "Controllo corrispondenza produttore…",
    "mfr_src_t": "Fonti di corrispondenza",
    "mfr_src_desc": "Scegli una o più fonti keybox per la corrispondenza del produttore.",
    "mfr_src_warn": "Le fonti potrebbero non avere una keybox valida per il tuo dispositivo. Se non ne viene trovata, non usare la corrispondenza del produttore.",
    "mfr_src_repo_note": "Keybox Repo ordina per scadenza e scarica automaticamente le chiavi corrispondenti tramite il mirror Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Tutte le fonti",
    "mfr_src_need": "Seleziona almeno una fonte",
    "mfr_src_saved": "Fonti salvate, controllo keybox…",
    "mfr_r_repo": "Keybox Repo richiede Evoker RKP o Keybox Hub"
  },
  "id": {
    "mfr_t": "Kecocokan produsen",
    "mfr_s": "Unduh otomatis keybox sesuai produsen perangkat",
    "mfr_ok": "Keybox cocok dengan perangkat ini",
    "mfr_none": "Tidak ada keybox yang cocok",
    "mfr_err": "Pemeriksaan kecocokan keybox gagal",
    "mfr_wait": "Menunggu pemeriksaan berikutnya",
    "mfr_off": "Kecocokan produsen nonaktif",
    "mfr_off_b": "Nonaktif",
    "mfr_off_s": "Dinonaktifkan saat keybox khusus aktif",
    "mfr_none_s": "Tidak ada keybox ditemukan untuk",
    "mfr_none_b": "Tidak cocok",
    "mfr_err_b": "Galat",
    "mfr_r_mfr": "Produsen perangkat tidak diketahui",
    "mfr_r_net": "Sumber keybox tidak dapat dijangkau",
    "mfr_r_dl": "Gagal mengunduh keybox yang cocok",
    "mfr_diag_t": "Kecocokan produsen",
    "kb_src_mfr": "Ditangani oleh kecocokan produsen",
    "kb_lbl_mfr": "Cocok",
    "kb_lbl_nomatch": "Tidak cocok",
    "kb_lbl_mfrerr": "Galat kecocokan",
    "mfr_checking": "Memeriksa kecocokan produsen…",
    "mfr_src_t": "Sumber pencocokan",
    "mfr_src_desc": "Pilih satu atau beberapa sumber keybox untuk pencocokan produsen.",
    "mfr_src_warn": "Sumber mungkin tidak memiliki keybox yang valid untuk perangkatmu. Jika tidak ditemukan, jangan gunakan pencocokan produsen.",
    "mfr_src_repo_note": "Keybox Repo mengurutkan berdasarkan kedaluwarsa dan mengunduh kunci yang cocok secara otomatis melalui mirror Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Semua sumber",
    "mfr_src_need": "Pilih setidaknya satu sumber",
    "mfr_src_saved": "Sumber disimpan, memeriksa keybox…",
    "mfr_r_repo": "Keybox Repo memerlukan Evoker RKP atau Keybox Hub"
  },
  "vi": {
    "mfr_t": "Khớp nhà sản xuất",
    "mfr_s": "Tự động tải keybox khớp với nhà sản xuất thiết bị",
    "mfr_ok": "Keybox khớp với thiết bị này",
    "mfr_none": "Không có keybox phù hợp",
    "mfr_err": "Kiểm tra khớp keybox thất bại",
    "mfr_wait": "Đang chờ lần kiểm tra tiếp theo",
    "mfr_off": "Đã tắt khớp nhà sản xuất",
    "mfr_off_b": "Tắt",
    "mfr_off_s": "Bị tắt khi keybox tùy chỉnh đang hoạt động",
    "mfr_none_s": "Không tìm thấy keybox cho",
    "mfr_none_b": "Không khớp",
    "mfr_err_b": "Lỗi",
    "mfr_r_mfr": "Không xác định nhà sản xuất thiết bị",
    "mfr_r_net": "Không thể truy cập nguồn keybox",
    "mfr_r_dl": "Tải keybox phù hợp thất bại",
    "mfr_diag_t": "Khớp nhà sản xuất",
    "kb_src_mfr": "Do khớp nhà sản xuất xử lý",
    "kb_lbl_mfr": "Khớp",
    "kb_lbl_nomatch": "Không khớp",
    "kb_lbl_mfrerr": "Lỗi khớp",
    "mfr_checking": "Đang kiểm tra khớp nhà sản xuất…",
    "mfr_src_t": "Nguồn khớp",
    "mfr_src_desc": "Chọn một hoặc nhiều nguồn keybox để khớp nhà sản xuất.",
    "mfr_src_warn": "Các nguồn có thể không có keybox hợp lệ cho thiết bị của bạn. Nếu không tìm thấy, đừng dùng tính năng khớp nhà sản xuất.",
    "mfr_src_repo_note": "Keybox Repo xếp hạng theo hạn dùng và tự động tải các khóa phù hợp qua mirror Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "Tất cả nguồn",
    "mfr_src_need": "Chọn ít nhất một nguồn",
    "mfr_src_saved": "Đã lưu nguồn, đang kiểm tra keybox…",
    "mfr_r_repo": "Keybox Repo cần Evoker RKP hoặc Keybox Hub"
  },
  "ar": {
    "mfr_t": "مطابقة الشركة المصنعة",
    "mfr_s": "تنزيل keybox تلقائياً يطابق الشركة المصنعة للجهاز",
    "mfr_ok": "الـ keybox يطابق هذا الجهاز",
    "mfr_none": "لا يوجد keybox مطابق",
    "mfr_err": "فشل فحص مطابقة الـ keybox",
    "mfr_wait": "في انتظار الفحص التالي",
    "mfr_off": "مطابقة الشركة المصنعة متوقفة",
    "mfr_off_b": "متوقف",
    "mfr_off_s": "متوقف أثناء تفعيل keybox مخصص",
    "mfr_none_s": "لم يتم العثور على keybox لـ",
    "mfr_none_b": "لا تطابق",
    "mfr_err_b": "خطأ",
    "mfr_r_mfr": "الشركة المصنعة للجهاز غير معروفة",
    "mfr_r_net": "مصادر الـ keybox غير قابلة للوصول",
    "mfr_r_dl": "فشل تنزيل الـ keybox المطابق",
    "mfr_diag_t": "مطابقة الشركة المصنعة",
    "kb_src_mfr": "تُدار بواسطة مطابقة الشركة المصنعة",
    "kb_lbl_mfr": "مطابقة",
    "kb_lbl_nomatch": "لا تطابق",
    "kb_lbl_mfrerr": "خطأ في المطابقة",
    "mfr_checking": "جارٍ فحص مطابقة الشركة المصنعة…",
    "mfr_src_t": "مصادر المطابقة",
    "mfr_src_desc": "اختر مصدرًا واحدًا أو أكثر من مصادر keybox لمطابقة الشركة المصنعة.",
    "mfr_src_warn": "قد لا تحتوي المصادر على keybox صالح لجهازك. إذا لم يُعثر على واحد، فلا تستخدم مطابقة الشركة المصنعة.",
    "mfr_src_repo_note": "يرتب Keybox Repo حسب تاريخ الانتهاء وينزّل المفاتيح المطابقة تلقائيًا عبر مرآة Evoker.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "كل المصادر",
    "mfr_src_need": "اختر مصدرًا واحدًا على الأقل",
    "mfr_src_saved": "تم حفظ المصادر، جارٍ فحص keybox…",
    "mfr_r_repo": "يتطلب Keybox Repo استخدام Evoker RKP أو Keybox Hub"
  },
  "zh": {
    "mfr_t": "厂商匹配",
    "mfr_s": "自动下载匹配设备厂商的 keybox",
    "mfr_ok": "keybox 匹配此设备",
    "mfr_none": "没有匹配的 keybox",
    "mfr_err": "keybox 匹配检查失败",
    "mfr_wait": "等待下次检查",
    "mfr_off": "厂商匹配已关闭",
    "mfr_off_b": "关闭",
    "mfr_off_s": "使用自定义 keybox 时禁用",
    "mfr_none_s": "未找到匹配以下厂商的 keybox：",
    "mfr_none_b": "不匹配",
    "mfr_err_b": "错误",
    "mfr_r_mfr": "设备厂商未知",
    "mfr_r_net": "无法访问 keybox 源",
    "mfr_r_dl": "下载匹配的 keybox 失败",
    "mfr_diag_t": "厂商匹配",
    "kb_src_mfr": "由厂商匹配处理",
    "kb_lbl_mfr": "匹配",
    "kb_lbl_nomatch": "不匹配",
    "kb_lbl_mfrerr": "匹配错误",
    "mfr_checking": "正在检查厂商匹配…",
    "mfr_src_t": "匹配来源",
    "mfr_src_desc": "选择一个或多个 keybox 来源以进行厂商匹配。",
    "mfr_src_warn": "来源中可能没有适用于你设备的有效 keybox。如果找不到，请勿使用厂商匹配。",
    "mfr_src_repo_note": "Keybox Repo 按到期时间排序，并通过 Evoker 镜像自动下载匹配的密钥。",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "所有来源",
    "mfr_src_need": "至少选择一个来源",
    "mfr_src_saved": "来源已保存，正在检查 keybox…",
    "mfr_r_repo": "Keybox Repo 需要搭配 Evoker RKP 或 Keybox Hub"
  },
  "ja": {
    "mfr_t": "メーカー一致",
    "mfr_s": "この端末のメーカーに合う keybox を自動取得",
    "mfr_ok": "keybox はこの端末と一致しています",
    "mfr_none": "一致する keybox がありません",
    "mfr_err": "keybox の一致確認に失敗しました",
    "mfr_wait": "次回の確認を待機中",
    "mfr_off": "メーカー一致はオフです",
    "mfr_off_b": "オフ",
    "mfr_off_s": "カスタム keybox 使用中は無効",
    "mfr_none_s": "一致する keybox が見つかりません:",
    "mfr_none_b": "一致なし",
    "mfr_err_b": "エラー",
    "mfr_r_mfr": "端末のメーカーが不明です",
    "mfr_r_net": "keybox の取得元に接続できません",
    "mfr_r_dl": "一致する keybox のダウンロードに失敗しました",
    "mfr_diag_t": "メーカー一致",
    "kb_src_mfr": "メーカー一致で処理",
    "kb_lbl_mfr": "一致",
    "kb_lbl_nomatch": "一致なし",
    "kb_lbl_mfrerr": "一致エラー",
    "mfr_checking": "メーカー一致を確認中…",
    "mfr_src_t": "一致ソース",
    "mfr_src_desc": "メーカー一致に使用する keybox ソースを1つ以上選択してください。",
    "mfr_src_warn": "ソースにこの端末で有効な keybox がない場合があります。見つからない場合は、メーカー一致機能を使用しないでください。",
    "mfr_src_repo_note": "Keybox Repo は有効期限で並べ替え、一致するキーを Evoker ミラー経由で自動ダウンロードします。",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "すべてのソース",
    "mfr_src_need": "ソースを1つ以上選択してください",
    "mfr_src_saved": "ソースを保存しました、keybox を確認中…",
    "mfr_r_repo": "Keybox Repo には Evoker RKP または Keybox Hub が必要です"
  },
  "ko": {
    "mfr_t": "제조사 일치",
    "mfr_s": "이 기기의 제조사에 맞는 keybox 자동 다운로드",
    "mfr_ok": "keybox가 이 기기와 일치합니다",
    "mfr_none": "일치하는 keybox 없음",
    "mfr_err": "keybox 일치 확인 실패",
    "mfr_wait": "다음 확인 대기 중",
    "mfr_off": "제조사 일치 꺼짐",
    "mfr_off_b": "끔",
    "mfr_off_s": "사용자 지정 keybox 사용 중에는 비활성화",
    "mfr_none_s": "일치하는 keybox가 없습니다:",
    "mfr_none_b": "일치 없음",
    "mfr_err_b": "오류",
    "mfr_r_mfr": "기기 제조사를 알 수 없음",
    "mfr_r_net": "keybox 소스에 연결할 수 없음",
    "mfr_r_dl": "일치하는 keybox 다운로드 실패",
    "mfr_diag_t": "제조사 일치",
    "kb_src_mfr": "제조사 일치로 처리됨",
    "kb_lbl_mfr": "일치",
    "kb_lbl_nomatch": "일치 없음",
    "kb_lbl_mfrerr": "일치 오류",
    "mfr_checking": "제조사 일치 확인 중…",
    "mfr_src_t": "일치 소스",
    "mfr_src_desc": "제조사 일치에 사용할 keybox 소스를 하나 이상 선택하세요.",
    "mfr_src_warn": "소스에 이 기기에 유효한 keybox가 없을 수 있습니다. 찾지 못하면 제조사 일치 기능을 사용하지 마세요.",
    "mfr_src_repo_note": "Keybox Repo는 만료일 순으로 정렬하고 일치하는 키를 Evoker 미러를 통해 자동으로 다운로드합니다.",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "모든 소스",
    "mfr_src_need": "소스를 하나 이상 선택하세요",
    "mfr_src_saved": "소스가 저장됨, keybox 확인 중…",
    "mfr_r_repo": "Keybox Repo에는 Evoker RKP 또는 Keybox Hub가 필요합니다"
  },
  "hi": {
    "mfr_t": "निर्माता मिलान",
    "mfr_s": "इस डिवाइस के निर्माता से मेल खाने वाला keybox स्वतः डाउनलोड करें",
    "mfr_ok": "keybox इस डिवाइस से मेल खाता है",
    "mfr_none": "कोई मिलता-जुलता keybox नहीं",
    "mfr_err": "keybox मिलान जाँच विफल",
    "mfr_wait": "अगली जाँच की प्रतीक्षा",
    "mfr_off": "निर्माता मिलान बंद",
    "mfr_off_b": "बंद",
    "mfr_off_s": "कस्टम keybox सक्रिय होने पर अक्षम",
    "mfr_none_s": "इसके लिए कोई keybox नहीं मिला:",
    "mfr_none_b": "कोई मिलान नहीं",
    "mfr_err_b": "त्रुटि",
    "mfr_r_mfr": "डिवाइस निर्माता अज्ञात",
    "mfr_r_net": "keybox स्रोत तक पहुँच नहीं",
    "mfr_r_dl": "मिलता-जुलता keybox डाउनलोड विफल",
    "mfr_diag_t": "निर्माता मिलान",
    "kb_src_mfr": "निर्माता मिलान द्वारा प्रबंधित",
    "kb_lbl_mfr": "मिलान",
    "kb_lbl_nomatch": "कोई मिलान नहीं",
    "kb_lbl_mfrerr": "मिलान त्रुटि",
    "mfr_checking": "निर्माता मिलान जाँचा जा रहा…",
    "mfr_src_t": "मिलान स्रोत",
    "mfr_src_desc": "निर्माता मिलान के लिए एक या अधिक keybox स्रोत चुनें।",
    "mfr_src_warn": "स्रोतों में आपके डिवाइस के लिए मान्य keybox न हो सकता है। यदि कोई न मिले, तो निर्माता मिलान का उपयोग न करें।",
    "mfr_src_repo_note": "Keybox Repo समाप्ति के अनुसार क्रमबद्ध करता है और मेल खाती कुंजियाँ Evoker मिरर के ज़रिए अपने-आप डाउनलोड करता है।",
    "mfr_src_ev": "Evoker RKP",
    "mfr_src_hub": "Keybox Hub",
    "mfr_src_repo": "Keybox Repo",
    "mfr_src_all": "सभी स्रोत",
    "mfr_src_need": "कम से कम एक स्रोत चुनें",
    "mfr_src_saved": "स्रोत सहेजे गए, keybox जाँचा जा रहा…",
    "mfr_r_repo": "Keybox Repo के लिए Evoker RKP या Keybox Hub आवश्यक है"
  }
};
  Object.keys(AS_I_MFR).forEach(function(code){ if(!AS_I[code]) return; Object.keys(AS_I_MFR[code]).forEach(function(k){ AS_I[code][k]=AS_I_MFR[code][k]; }); });
  var AS_RTL={ar:1,he:1,fa:1,ur:1};
  var AS_NAMES={en:"English",tr:"Türkçe",ru:"Русский",es:"Español",pt:"Português",de:"Deutsch",fr:"Français",it:"Italiano",id:"Bahasa Indonesia",vi:"Tiếng Việt",ar:"العربية",zh:"中文",ja:"日本語",ko:"한국어",hi:"हिन्दी"};
  function i18nPick(){ try{ var s=localStorage.getItem("as_lang"); if(s&&AS_I[s]) return s; }catch(e){}
    var ls=[navigator.language].concat(navigator.languages||[]);
    for(var i=0;i<ls.length;i++){ var b=(ls[i]||"").toLowerCase().split("-")[0]; if(AS_I[b]) return b; }
    return "en"; }
  function i18nApply(code){ var T=AS_I[code]||{}, r=document.documentElement; r.lang=code; r.dir=AS_RTL[code]?"rtl":"ltr";
    qa("[data-i]").forEach(function(el){ var k=el.getAttribute("data-i"), o=el.getAttribute("data-i0");
      if(o===null){ o=el.textContent; el.setAttribute("data-i0",o); }
      el.textContent=(code!=="en"&&T[k])?T[k]:o; });
    qa("[data-iph]").forEach(function(el){ var k=el.getAttribute("data-iph"), o=el.getAttribute("data-iph0"); if(o===null){ o=el.getAttribute("placeholder")||""; el.setAttribute("data-iph0",o); } el.setAttribute("placeholder",(code!=="en"&&T[k])?T[k]:o); }); }
  // auto-detect from the device locale (no saved preference = system default)
  function i18nAuto(){ var ls=[navigator.language].concat(navigator.languages||[]); for(var i=0;i<ls.length;i++){ var b=(ls[i]||"").toLowerCase().split("-")[0]; if(AS_I[b]) return b; } return "en"; }
  var SAVED_LANG=(function(){ try{ var s=localStorage.getItem("as_lang"); return (s&&AS_I[s])?s:""; }catch(e){ return ""; } })();
  var CUR_LANG=SAVED_LANG||i18nAuto();
  var __lastS=null; // last state object, so the language can switch live
  var __lastDoc=null; // last doctor output, for keybox manufacturer match status
  var CACHE_KEY="lastState", DOC_CACHE_KEY="lastDoctor";
  function loadCache(){ try{ var o=JSON.parse(localStorage.getItem(CACHE_KEY)||"null"); return (o&&typeof o==="object")?o:null; }catch(e){ return null; } }
  function saveCache(S){ try{ localStorage.setItem(CACHE_KEY,JSON.stringify(S)); }catch(e){} }
  function loadDoctorCache(){ try{ var o=JSON.parse(localStorage.getItem(DOC_CACHE_KEY)||"null"); return (o&&typeof o==="object"&&(o.fp_model!==undefined||o.kb_present!==undefined))?o:null; }catch(e){ return null; } }
  function saveDoctorCache(o){ try{ localStorage.setItem(DOC_CACHE_KEY,JSON.stringify(o)); }catch(e){} }
  var SYS_LABEL={en:"System default",tr:"Sistem varsayılanı",ru:"Системный язык",es:"Predeterminado del sistema",pt:"Padrão do sistema",de:"Systemstandard",fr:"Langue du système",it:"Predefinito di sistema",id:"Default sistem",vi:"Mặc định hệ thống",ar:"لغة النظام",zh:"跟随系统",ja:"システムの既定",ko:"시스템 기본값",hi:"सिस्टम डिफ़ॉल्ट"};
  // translate a dynamic string built in JS (English stays the mock source)
  function tr(k,fb){ var t=AS_I[CUR_LANG]; return (CUR_LANG!=="en"&&t&&t[k])?t[k]:fb; }
  // the Advanced tab's hero subtitle is a data-sub attribute, not a [data-i] node
  var ADV_SUB={en:"Edge cases, defaults already pass",tr:"İstisnai durumlar, varsayılanlar zaten geçiyor",ru:"Особые случаи, значения по умолчанию уже проходят",es:"Casos límite, los valores por defecto ya pasan",pt:"Casos limite, os padrões já passam",de:"Sonderfälle, die Standardwerte bestehen bereits",fr:"Cas limites, les valeurs par défaut passent déjà",it:"Casi limite, i predefiniti passano già",id:"Kasus khusus, nilai bawaan sudah lolos",vi:"Trường hợp đặc biệt, mặc định đã đạt",ar:"حالات خاصة، الإعدادات الافتراضية تجتاز بالفعل",zh:"特殊情况，默认值已通过",ja:"特殊なケース、既定値で既に通過",ko:"예외 상황, 기본값으로 이미 통과",hi:"विशेष स्थितियाँ, डिफ़ॉल्ट पहले से पास हैं"};
  (function(){ var at=q('.tab[data-pg="pgAdv"]'); if(at&&ADV_SUB[CUR_LANG]) at.dataset.sub=ADV_SUB[CUR_LANG]; })();
  i18nApply(CUR_LANG);
  try{ syncHeroTitle(); }catch(e){}
  var AUTO_STR=tr("v_auto","auto");
  function fmtMins(m){ return (m>=60&&m%60===0)?((m/60)+" "+tr("u_h","h")):(m+" "+tr("u_min","min")); }
  qa("#ivPresets .pill").forEach(function(b){ var mn=parseInt(b.dataset.min,10); if(isFinite(mn)) b.textContent=fmtMins(mn); });
  var langModal=document.getElementById("langModal"), langList=document.getElementById("langList");
  var FLAGS={en:"🇬🇧",tr:"🇹🇷",ru:"🇷🇺",es:"🇪🇸",pt:"🇵🇹",de:"🇩🇪",fr:"🇫🇷",it:"🇮🇹",id:"🇮🇩",vi:"🇻🇳",ar:"🇸🇦",zh:"🇨🇳",ja:"🇯🇵",ko:"🇰🇷",hi:"🇮🇳"};
  var GLOBE_SVG='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.7 2.6 15.3 0 18M12 3c-2.6 2.7-2.6 15.3 0 18"/></svg>';
  function buildLangList(){ if(!langList) return; var h='<div class="card">';
    // system default: follow the device locale (ticked when nothing is saved)
    h+='<div class="appitem'+(SAVED_LANG?"":" on")+'" data-lang="__sys"><span class="appav">'+GLOBE_SVG+'</span><span class="an"><span class="n">'+esc(SYS_LABEL[CUR_LANG]||SYS_LABEL.en)+'</span><span class="p">'+esc(AS_NAMES[i18nAuto()]||"")+'</span></span><span class="cb">'+CHK2+'</span></div>';
    Object.keys(AS_NAMES).forEach(function(code){ if(!AS_I[code]) return; var on=SAVED_LANG===code;
      h+='<div class="appitem'+(on?" on":"")+'" data-lang="'+code+'"><span class="appav"'+(FLAGS[code]?' style="font-size:22px"':'')+'>'+(FLAGS[code]||esc(code.toUpperCase()))+'</span><span class="an"><span class="n">'+esc(AS_NAMES[code])+'</span><span class="p">'+esc(code)+'</span></span><span class="cb">'+CHK2+'</span></div>'; });
    h+='</div>'; langList.innerHTML=h; }
  // switch language live, without closing the dialog or reloading the page
  function applyLangLive(code){
    SAVED_LANG=code||""; CUR_LANG=SAVED_LANG||i18nAuto();
    AUTO_STR=tr("v_auto","auto");
    i18nApply(CUR_LANG);
    qa("#ivPresets .pill").forEach(function(b){ var mn=parseInt(b.dataset.min,10); if(isFinite(mn)) b.textContent=fmtMins(mn); });
    var at=q('.tab[data-pg="pgAdv"]'); if(at&&ADV_SUB[CUR_LANG]) at.dataset.sub=ADV_SUB[CUR_LANG];
    if(__lastS){ try{ paint(__lastS); }catch(e){} }
    // if the Advanced tab is the active one, its hero subtitle is not model-driven
    if(at&&at.classList.contains("on")){ var hs=document.getElementById("heroState"); if(hs&&ADV_SUB[CUR_LANG]) hs.textContent=ADV_SUB[CUR_LANG]; }
    syncHeroTitle();
    buildLangList();
  }
  if(langList) langList.addEventListener("click",function(e){ var it=e.target&&e.target.closest?e.target.closest("[data-lang]"):null; if(!it) return;
    var code=it.getAttribute("data-lang"); var lv=(code==="__sys")?"":code;
    try{ if(code==="__sys") localStorage.removeItem("as_lang"); else localStorage.setItem("as_lang",code); }catch(err){}
    applyLangLive(lv); });
  var langCloseBtn=document.getElementById("langClose"); if(langCloseBtn) langCloseBtn.addEventListener("click",function(){ closeM(langModal); });
  if(langModal) langModal.addEventListener("click",function(e){ if(e.target===langModal) closeM(langModal); });

  // ---- theme cycle ----
  var root=document.documentElement,order=["system","light","dark"],ti=0;
  try{ var sv=localStorage.getItem("theme"); if(sv==="light"||sv==="dark") ti=order.indexOf(sv); }catch(e){}
  var icon=document.getElementById("themeIcon");
  var SUN='<circle cx="12" cy="12" r="4.3"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
  var MOON='<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>';
  function applyTheme(){ var m=order[ti]; if(m==="system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme",m);
    var d=m==="dark"||(m==="system"&&matchMedia("(prefers-color-scheme:dark)").matches); if(icon) icon.innerHTML=d?SUN:MOON;
    try{ if(m==="system") localStorage.removeItem("theme"); else localStorage.setItem("theme",m); }catch(e){} }
  var themeBtn=document.getElementById("themeBtn"); if(themeBtn) themeBtn.addEventListener("click",function(){ ti=(ti+1)%order.length; applyTheme(); toast(tr("theme","Theme")+": "+tr("th_"+({system:"sys",light:"light",dark:"dark"}[order[ti]]),order[ti])); });
  var langBtn=document.getElementById("langBtn"); if(langBtn) langBtn.addEventListener("click",function(){ buildLangList(); openM(langModal); });
  applyTheme();

  // ---- accent color (palettes live in index.html so the saved accent paints before JS) ----
  var ACCENT_NAMES=["green","blue","purple","orange","red"];
  var curAccent="green"; try{ var _sa=localStorage.getItem("as_accent"); if(_sa&&ACCENT_NAMES.indexOf(_sa)>-1) curAccent=_sa; }catch(e){}
  function applyAccent(name){ if(ACCENT_NAMES.indexOf(name)<0) name="green"; curAccent=name; root.setAttribute("data-accent",name);
    qa(".accdot").forEach(function(d){ var on=d.dataset.acc===name; d.classList.toggle("on",on); d.setAttribute("aria-pressed",on?"true":"false"); });
    try{ if(name==="green") localStorage.removeItem("as_accent"); else localStorage.setItem("as_accent",name); }catch(e){} }
  qa(".accdot").forEach(function(d){ d.addEventListener("click",function(){ applyAccent(d.dataset.acc); }); });
  applyAccent(curAccent);

  // ---- status refresh helper ----
  function refreshStatus(){ fetchDoctor(); }

  // ---- doctor: live local diagnostics + one-tap repair ----
  function docBadge(id,txt,cls){ var b=document.getElementById(id); if(!b) return; b.textContent=txt; b.className="badge"+(cls?" "+cls:""); }
  function docSet(id,txt){ var e=document.getElementById(id); if(e) e.textContent=txt; }
  function renderLocalChecks(ov){
    var s=String(ov==null?"":ov).trim().toLowerCase(), lvl=-1;
    if(s==="3"||s==="ok"||s==="pass"||s==="strong") lvl=3;
    else if(s==="2"||s==="warn"||s==="warning"||s==="device") lvl=2;
    else if(s==="1"||s==="basic") lvl=1;
    else if(s==="0"||s==="fail"||s==="failed") lvl=0;
    if(lvl<0) return;
    doctorLevel=lvl;
    setCheckPills(CHK_FLAGS[lvl]); setVerdict(lvl);
  }
  function renderDoctor(o){
    __lastDoc=o;
    if(__lastS){
      if(o.kb_name) __lastS.keybox_name=o.kb_name;
      if(o.mfr_auto_match==="0"||o.mfr_auto_match==="1") __lastS.mfr_auto_match=o.mfr_auto_match;
      if(o.mfr_sources!==undefined) __lastS.mfr_sources=o.mfr_sources;
      ["kb_match_result","kb_match_manufacturer","kb_match_name","kb_match_source","kb_match_reason","kb_match_hash","kb_match_expires","kb_match_ts"].forEach(function(k){ if(Object.prototype.hasOwnProperty.call(o,k)) __lastS[k]=o[k]; });
      try{ paintKbMini(__lastS); }catch(e){}
    }
    try{ paintMfrUI(__lastS||{},o); }catch(e){}
    var kbSub,kbTxt,kbCls="";
    if(o.kb_present==="0"){ kbSub=tr("doc_missing","Missing"); kbTxt=tr("doc_missing","Missing"); kbCls="bad"; }
    else { var parts=[]; if(o.kb_name) parts.push(o.kb_name);
      if(o.kb_source) parts.push(o.kb_source==="repo"?tr("kb_src_repo","RKP"):tr("kb_src_ev","Evoker"));
      if(o.kb_approved==="1") parts.push(tr("doc_approved","Approved"));
      else if(o.kb_approved==="0") parts.push(tr("doc_notapproved","NOT_APPROVED"));
      var _exp=(o.kb_expires_at&&o.kb_expires_at!=="unknown")?o.kb_expires_at:o.kb_expires;
      if(_exp&&_exp!=="unknown") parts.push(tr("doc_expires","expires")+" "+_exp);
      else if(o.kb_age_days!=="") parts.push(o.kb_age_days+"d");
      if(o.kb_invalid==="1"&&o.kb_invalid_reason) parts.push(o.kb_invalid_reason);
      kbSub=parts.join(" · ")||"keybox.xml";
      if(o.kb_invalid==="1"){ kbTxt=tr("doc_invalid","Invalid"); kbCls="bad"; }
      else if(o.kb_revoked==="1"){ kbTxt=tr("doc_revoked","Revoked"); kbCls="bad"; }
      else if(o.kb_expired==="1"){ kbTxt=tr("doc_expired","Expired"); kbCls="bad"; }
      else if(o.kb_approved==="0"){ kbTxt=tr("doc_bad","Bad"); kbCls="bad"; }
      else if(o.kb_approved==="1"){ kbTxt="OK"; }
      else { kbTxt="OK"; } }
    docSet("docKbSub",kbSub); docBadge("docKbBadge",kbTxt,kbCls);
    var fpSub=(o.fp_model||"—")+(o.fp_patch?(" · "+o.fp_patch):"");
    docSet("docFpSub",fpSub);
    if(o.patch_ok==="1") docBadge("docFpBadge","OK",""); else docBadge("docFpBadge",tr("doc_bad","Bad"),"bad");
    var zySub="GMS · DroidGuard";
    if(o.conflicts&&o.conflicts!=="0") zySub+=" · "+o.conflicts+" "+tr("doc_conflicts","conflict(s)");
    if(o.zyg_injected==="1"){ docSet("docZySub",zySub); docBadge("docZyBadge","OK",""); }
    else if(o.zyg_injected==="0"){ docSet("docZySub",tr("doc_zy_no","Not injected (GMS restarted?)")+(o.conflicts&&o.conflicts!=="0"?(" · "+o.conflicts+" "+tr("doc_conflicts","conflict(s)")):"")); docBadge("docZyBadge",tr("doc_warn","Check"),"warn"); }
    else if(o.zyg_injected==="ready"){ docSet("docZySub",tr("doc_zy_idle","GMS idle · starts on request")+(o.conflicts&&o.conflicts!=="0"?(" · "+o.conflicts+" "+tr("doc_conflicts","conflict(s)")):"")); docBadge("docZyBadge",tr("doc_ready","Ready"),""); }
    else { docSet("docZySub",tr("doc_zy_idle","GMS idle · starts on request")+(o.conflicts&&o.conflicts!=="0"?(" · "+o.conflicts+" "+tr("doc_conflicts","conflict(s)")):"")); docBadge("docZyBadge","—",""); }
    docSet("docTeeSub",o.tee_running==="1"?tr("doc_running","Running"):tr("doc_stopped","Stopped"));
    if(o.tee_running==="1") docBadge("docTeeBadge","OK",""); else docBadge("docTeeBadge",tr("doc_warn","Check"),"warn");
    renderLocalChecks(o.level!==undefined?o.level:o.overall);
  }
  var docBusyP=null, docAgain=false, docAgainP=null, __bootDoctorUsed=false;
  function docOnce(){
    var req;
    if(!__bootDoctorUsed){
      __bootDoctorUsed=true;
      var b=bootBatch();
      req=b.jobs.doctor?b.wait("doctor",3100,700,30):bgRun("sh "+shq(MOD+"/doctor.sh")+" status","doctor",2500,650,30);
    } else req=bgRun("sh "+shq(MOD+"/doctor.sh")+" status","doctor",2500,650,30);
    var p=req.then(function(r){
      if(!r||r.errno!==0) return null;
      var o={}; (r.stdout||"").split("\n").forEach(function(l){ var i=l.indexOf("="); if(i>0) o[l.slice(0,i).trim()]=l.slice(i+1).trim(); });
      if(o.fp_model!==undefined||o.kb_present!==undefined){ renderDoctor(o); saveDoctorCache(o); return o; }
      return null;
    });
    var d=p.then(function(v){ if(docBusyP===d) docBusyP=null; return v; },function(e){ if(docBusyP===d) docBusyP=null; throw e; });
    docBusyP=d;
    return d;
  }
  function fetchDoctor(){
    if(docBusyP){
      docAgain=true;
      if(!docAgainP){
        var next=function(){ docAgainP=null; if(docAgain){ docAgain=false; return fetchDoctor(); } return null; };
        docAgainP=docBusyP.then(next,next);
      }
      return docAgainP;
    }
    return docOnce();
  }
  var ACTION_UI_STATUS=AS+"/.ui_action_status", ACTION_UI_LOG=AS+"/ui_action.log";
  var runActionBtn=document.getElementById("runActionBtn"), runBusy=false, runPoll=null;
  function runActionFinish(code){
    if(!runBusy) return; if(runPoll){ clearTimeout(runPoll); runPoll=null; }
    runBusy=false; runActionBtn.disabled=false; runActionBtn.classList.remove("busy");
    var lbl=runActionBtn.querySelector("span"); if(lbl) lbl.textContent=tr("run_action","Run Action");
    if(code===null){ toast(tr("run_fail","Could not start Action"),3000); return; }
    if(code===""){ toast(tr("run_still","Still running…"),3000); return; }
    fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual');
    setTimeout(function(){ fetchDoctor(); refreshStatus(); },2500);
    toast(tr("run_done","Action finished · re-checking"),3000);
  }
  function runActionPoll(tries){
    if(!runBusy) return;
    ksuExec("cat "+shq(ACTION_UI_STATUS)+" 2>/dev/null").then(function(r){
      if(!runBusy) return;
      var st=(r.stdout||"").trim();
      if(st!==""){ runActionFinish(st); return; }
      if(tries<=0){ runActionFinish(""); return; }
      runPoll=setTimeout(function(){ runActionPoll(tries-1); },650);
    },function(){ if(runBusy) runPoll=setTimeout(function(){ runActionPoll(tries-1); },650); });
  }
  if(runActionBtn) runActionBtn.addEventListener("click",function(){
    if(runBusy) return; runBusy=true;
    var lbl=runActionBtn.querySelector("span");
    runActionBtn.disabled=true; runActionBtn.classList.add("busy");
    if(lbl) lbl.textContent=tr("run_running","Running…");
    toast(tr("run_started","Action started…"),2400);
    ksuExec("mkdir -p "+shq(AS)+"; rm -f "+shq(ACTION_UI_STATUS)+"; ({ sh "+shq(MOD+"/action.sh")+" </dev/null >"+shq(ACTION_UI_LOG)+" 2>&1; echo $? >"+shq(ACTION_UI_STATUS)+"; } >/dev/null 2>&1 &) ; echo started").then(function(r){
      if(r.errno!==0||!/started/.test(r.stdout||"")){ runActionFinish(null); return; }
      runPoll=setTimeout(function(){ runActionPoll(280); },400);
    },function(){ runActionFinish(null); });
  });
  var recheckBtn=document.getElementById("recheckBtn"), reBusy=false;
  if(recheckBtn) recheckBtn.addEventListener("click",function(){
    if(reBusy) return; reBusy=true;
    var lbl=recheckBtn.querySelector("span");
    recheckBtn.disabled=true; recheckBtn.classList.add("busy");
    if(lbl) lbl.textContent=tr("rechecking","Checking…");
    deferBg('sh "'+MOD+'/status_fetch.sh" manual');
    fetchDoctor().then(function(){
      setTimeout(function(){
        reBusy=false; recheckBtn.disabled=false; recheckBtn.classList.remove("busy");
        if(lbl) lbl.textContent=tr("recheck","Re-check");
      },600);
    },function(){
      reBusy=false; recheckBtn.disabled=false; recheckBtn.classList.remove("busy");
      if(lbl) lbl.textContent=tr("recheck","Re-check");
    });
  });
  qa(".kb-src").forEach(function(b){ b.addEventListener("click",function(){ var v=b.dataset.src; qa(".kb-src").forEach(function(x){ x.classList.toggle("solid",x===b); }); setting("kb_source",v); flushNow(); if(__lastS){ __lastS.kb_source=v; paintKbMini(__lastS); } deferBg('sh "'+MOD+'/keybox_fetch.sh" >/dev/null 2>&1'); setTimeout(function(){ fetchDoctor(); deferBg('sh "'+MOD+'/status_fetch.sh" manual'); },8000); toast(tr("kb_src_t","Keybox source")+": "+(v==="repo"?tr("kb_src_repo","RKP"):tr("kb_src_ev","Evoker")),3000); }); });

  // ---- log viewer ----
  var logsModal=document.getElementById("logsModal"), logsBody=document.getElementById("logsBody"), logsCur="autopif";
  function logsLoad(name){ logsCur=name; qa("#logsTabs .pill").forEach(function(b){ b.classList.toggle("solid",b.dataset.log===name); });
    if(logsBody) logsBody.textContent="…";
    ksuExec("sh "+shq(MOD+"/doctor.sh")+" logs "+shq(name)).then(function(r){ if(logsBody) logsBody.textContent=(r.stdout&&r.stdout.trim())?r.stdout:"(empty)"; }); }
  var logsRowEl=document.getElementById("logsRow");
  if(logsRowEl) logsRowEl.addEventListener("click",function(){ if(typeof openM==="function") openM(logsModal); logsLoad(logsCur); });
  var logsCloseBtn=document.getElementById("logsClose");
  if(logsCloseBtn) logsCloseBtn.addEventListener("click",function(){ if(typeof closeM==="function") closeM(logsModal); });
  if(logsModal) logsModal.addEventListener("click",function(e){ if(e.target===logsModal&&typeof closeM==="function") closeM(logsModal); });
  var logsTabsEl=document.getElementById("logsTabs");
  if(logsTabsEl) logsTabsEl.addEventListener("click",function(e){ var b=e.target&&e.target.closest?e.target.closest("[data-log]"):null; if(b) logsLoad(b.dataset.log); });
  var logsRefBtn=document.getElementById("logsRefresh");
  if(logsRefBtn) logsRefBtn.addEventListener("click",function(){ logsLoad(logsCur); });
  var logsCopyBtn=document.getElementById("logsCopy");
  if(logsCopyBtn) logsCopyBtn.addEventListener("click",function(){ var t=logsBody?logsBody.textContent:"";
    function done(){ toast(tr("logs_copied","Copied"),2000); }
    if(navigator.clipboard&&navigator.clipboard.writeText){ navigator.clipboard.writeText(t).then(done,function(){}); }
    else { var ta=document.createElement("textarea"); ta.value=t; document.body.appendChild(ta); ta.select(); try{ document.execCommand("copy"); done(); }catch(e){} document.body.removeChild(ta); } });

  // ---- go: paint cache before any root call, reconcile after first frame ----
  var cached=loadCache(), cachedDoc=loadDoctorCache();
  if(cachedDoc){ try{ renderDoctor(cachedDoc); }catch(e){} }
  if(cached){ __lastS=cached; try{ paint(cached); }catch(e){} }
  var __booted=false;
  function bootFresh(){
    if(__booted) return; __booted=true;
    readAll().then(function(S){
      if(!S||(!S.ver&&!S.desc&&!S.model&&!S.eng&&!S.pif_model&&!S.att)) return;
      __lastS=S; saveCache(S);
      // spoof dialect follows the engine; the Lite line resolves it from the PIF below
      SPOOF_DIALECT=(S.eng==="inject")?"inject":"fork";
      if(S.eng==="none"){ var g=document.getElementById("spoofGrp"); if(g) g.hidden=true; }
      else adaptSpoofFlags(SPOOF_DIALECT);
      try{ paint(S); }catch(e){}
      if(S.fm_path) fmSaved=S.fm_path;
      if(S.eng==="none"){
        // Lite: show the spoof flags of whichever PIF the user installed, synced live
        ksuExec("sh "+shq(MOD+"/lite_pif_sync.sh")+" --detect").then(function(r){
          var k=(r.stdout||"").trim(); SPOOF_DIALECT=(k==="inject"||k==="fork")?k:"";
          adaptSpoofFlags(SPOOF_DIALECT);
          if(SPOOF_DIALECT) fetchExtSpoof().then(function(lines){ __lastS.spoof=lines; paintSpoof(lines); });
        });
      }
    });
    fetchDoctor();
    fetchMetaName().then(function(n){ if(n) applyMetaName(); });
  }
  try{ requestAnimationFrame(function(){ requestAnimationFrame(function(){ setTimeout(bootFresh,0); }); }); }
  catch(e){ setTimeout(bootFresh,0); }
  setTimeout(bootFresh,800);
})();
