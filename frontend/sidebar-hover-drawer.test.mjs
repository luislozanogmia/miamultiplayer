import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('./app.js',import.meta.url),'utf8');
function setup(initial){
 const classes=new Set(initial); const handlers={}; const sidebar={addEventListener:(n,f)=>handlers['side:'+n]=f,contains:t=>t==='inside'};
 const toggle={addEventListener:(n,f)=>handlers[n]=f}; let pending;
 const body={classList:{contains:n=>classes.has(n),add:n=>classes.add(n),remove:n=>classes.delete(n)}};
 const code=source.slice(source.indexOf('(function installSidebarHoverDrawer(){'),source.indexOf('(function watchSidebarUnread(){'));
 vm.runInNewContext(code,{el:()=>sidebar,els:()=>[toggle],document:{body,addEventListener:(n,f)=>handlers['doc:'+n]=f},clearTimeout:()=>pending=null,setTimeout:f=>(pending=f,1)});
 return {classes,handlers,flush:()=>pending?.()};
}
test('collapsed browser opens temporarily, bridge crossing cancels close, exit closes',()=>{
 const s=setup(['browser-collab-mode']);s.handlers.pointerenter({pointerType:'mouse'});assert(s.classes.has('sidebar-hover-drawer'));assert(!s.classes.has('browser-sidebar-open'));
 s.handlers.pointerleave();s.handlers['side:pointerenter']();s.flush();assert(s.classes.has('sidebar-hover-drawer'));
 s.handlers['side:pointerleave']();s.flush();assert(!s.classes.has('sidebar-hover-drawer'));
});
test('pinned sidebar and touch do not open hover drawer',()=>{
 const s=setup(['browser-collab-mode','browser-sidebar-open']);s.handlers.pointerenter({pointerType:'mouse'});assert(!s.classes.has('sidebar-hover-drawer'));
 const t=setup(['left-pane-closed']);t.handlers.pointerenter({pointerType:'touch'});assert(!t.classes.has('sidebar-hover-drawer'));
});
test('normal collapsed pane supports Escape and outside dismissal; selection stays inside',()=>{
 const s=setup(['left-pane-closed']);s.handlers.pointerenter({});s.handlers['doc:pointerdown']({target:'inside'});assert(s.classes.has('sidebar-hover-drawer'));
 s.handlers['doc:keydown']({key:'Escape'});assert(!s.classes.has('sidebar-hover-drawer'));
 s.handlers.pointerenter({});s.handlers['doc:pointerdown']({target:{closest:()=>null}});assert(!s.classes.has('sidebar-hover-drawer'));assert(s.classes.has('left-pane-closed'));
});
