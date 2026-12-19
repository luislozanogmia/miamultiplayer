import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
function setup({browser = false, pinned = false, desktop = true, browserOpen = false} = {}) {
  const classes = new Set(browser ? ['browser-collab-mode'] : []);
  const handlers = {};
  const attrs = {};
  const writes = [];
  const storage = new Map([['mia.browserSidebarClosed', pinned ? '0' : '1']]);
  const sidebar = {addEventListener:(n,f)=>handlers['side:'+n]=f, contains:t=>t==='inside'};
  const toggle = {addEventListener:(n,f)=>handlers[n]=f, setAttribute:(n,v)=>attrs[n]=v};
  let pending;
  const body = {classList:{contains:n=>classes.has(n), toggle:(n,on)=>on ? classes.add(n) : classes.delete(n)}};
  const context = vm.createContext({localBrowserState:{open:browserOpen}, el:()=>sidebar, els:()=>[toggle], window:desktop ? {miaDesktop:{browser:{}}} : {},
    document:{body, addEventListener:(n,f)=>handlers['doc:'+n]=f},
    localStorage:{getItem:k=>storage.get(k), setItem:(k,v)=>{writes.push([k,v]);storage.set(k,v);}},
    clearTimeout:()=>pending=null, setTimeout:f=>(pending=f,1)});
  vm.runInContext(source.slice(source.indexOf("  var BROWSER_SIDEBAR_CLOSED_KEY ="), source.indexOf('  // The count bubble on the pane button:')), context);
  vm.runInContext('applyLeftPane(); if(document.body.classList.contains("browser-collab-mode")) setBrowserSidebarOpen(browserSidebarWanted());', context);
  vm.runInContext(source.slice(source.indexOf('(function installSidebarHoverDrawer(){'), source.indexOf('(function watchSidebarUnread(){')), context);
  const clickStart = source.indexOf("      toggle.addEventListener('click', function(){", source.indexOf('// The browser toolbar and the Automations page'));
  const clickEnd = source.indexOf('\n    });', clickStart);
  vm.runInContext('var toggle=els()[0];\n' + source.slice(clickStart, clickEnd), context);
  return {classes, handlers, attrs, writes, storage, run:code=>vm.runInContext(code,context),
    flush:()=>{const f=pending; pending=null; f?.();}, enter:()=>handlers.pointerenter({pointerType:'mouse'})};
}
function visible(s, browser) {
  return browser ? s.classes.has('browser-sidebar-open') : !s.classes.has('left-pane-closed');
}
for (const desktop of [true, false]) {
  test('browser left pane requires a click on ' + (desktop ? 'desktop' : 'web'), () => {
    const s = setup({browser:true, browserOpen:true, desktop});
    s.enter();
    assert.equal(s.attrs['aria-expanded'], 'false');
    assert(!visible(s,true));
    assert.equal(s.writes.length, 0);
    s.handlers.click();
    s.handlers.pointerleave(); s.flush();
    assert(visible(s,true));
    s.handlers.click(); s.enter();
    assert(!visible(s,true));
    assert.equal(s.storage.get('mia.browserSidebarClosed'), '1');
  });
}
for (const browser of [false, true]) {
  const mode = browser ? 'automations' : 'chat';
  test(`${mode}: hover uses identical layout classes and accessibility as click-open, without persistence`, () => {
    const s = setup({browser}); const clicked = setup({browser});
    s.enter(); clicked.handlers.click();
    assert.deepEqual(s.classes, clicked.classes);
    assert.deepEqual(s.attrs, clicked.attrs);
    assert.equal(s.attrs['aria-expanded'], 'true');
    assert.equal(s.writes.length, 0);
    assert.equal(s.storage.get('mia.browserSidebarClosed'), '1');
    s.handlers.pointerleave(); s.handlers['side:pointerenter'](); s.flush();
    assert(visible(s,browser));
    s.handlers['side:pointerleave'](); s.flush();
    assert(!visible(s,browser)); assert.equal(s.attrs['aria-expanded'], 'false');
  });
  test(`${mode}: inside selection remains open; Escape and outside pointer restore collapsed layout`, () => {
    const s = setup({browser}); s.enter();
    s.handlers['doc:pointerdown']({target:'inside'}); assert(visible(s,browser));
    s.handlers['doc:keydown']({key:'Escape'}); assert(!visible(s,browser));
    s.enter(); s.handlers['doc:pointerdown']({target:{closest:()=>null}});
    assert(!visible(s,browser)); assert.equal(s.writes.length,0);
  });
  test(`${mode}: explicit click pins hover pane; delayed exit cannot undo it; next click collapses`, () => {
    const s = setup({browser}); s.enter(); s.handlers.pointerleave(); s.handlers.click(); s.flush();
    assert(visible(s,browser)); assert.equal(s.storage.get('mia.browserSidebarClosed'),'0');
    s.handlers['doc:keydown']({key:'Escape'}); assert(visible(s,browser));
    s.handlers.click(); assert(!visible(s,browser)); assert.equal(s.storage.get('mia.browserSidebarClosed'),'1');
  });
  test(`${mode}: pinned panes and non-mouse input are not hover previews`, () => {
    const s = setup({browser,pinned:true}); s.enter(); s.handlers['side:pointerleave'](); s.flush();
    assert(visible(s,browser)); assert.equal(s.writes.length,0);
    for(const pointerType of ['touch','pen']) {
      const t=setup({browser}); t.handlers.pointerenter({pointerType}); assert(!visible(t,browser));
    }
  });
}
test('view transitions invalidate preview so stale exit cannot close newly pinned browser pane', () => {
  const s=setup(); s.enter(); s.handlers.pointerleave();
  s.run('document.body.classList.toggle("browser-collab-mode", true); setBrowserSidebarOpen(true);');
  s.flush(); assert(s.classes.has('browser-sidebar-open'));
  const t=setup({browser:true}); t.enter();
  t.run('document.body.classList.toggle("browser-collab-mode", false); document.body.classList.toggle("browser-sidebar-open", false); applyLeftPane();');
  t.handlers['side:pointerleave'](); t.flush(); assert(t.classes.has('left-pane-closed'));
});
test('layout contract: no offset hover overlay; full sidebar starts at zero and native browser narrows with it', () => {
  assert(!css.includes('sidebar-hover-drawer'));
  assert.match(css,/body\.browser-collab-mode \.chat-sidebar\{[^}]*inset:0 auto 0 0;[^}]*width:calc\(var\(--sand-sidebar-width\) \+ var\(--workspace-rail-width\)\)/);
  assert.match(css,/body\.browser-collab-mode\.browser-sidebar-open \.local-browser-overlay\.open,\s*body\.browser-collab-mode\.browser-sidebar-open \.automations-overlay\.open\{left:calc\(var\(--sand-sidebar-width\) \+ var\(--workspace-rail-width\)\)/);
  const native=fs.readFileSync(new URL('./native-browser.js',import.meta.url),'utf8');
  assert.match(native,/new ResizeObserver\(layout\)\.observe\(screen\)/);
  assert.match(native,/new MutationObserver\(layout\)\.observe\(document.body, \{ attributes: true, attributeFilter: \['class'\]/);
});

test('in a web browser the chat keeps its sidebar, which has no button there to reopen it', () => {
  const web = setup({desktop: false});
  assert.equal(web.storage.get('mia.browserSidebarClosed'), '1', 'the saved choice says closed');
  assert.ok(visible(web, false), 'the chat still shows its sidebar');
  assert.ok(!visible(setup(), false), 'the desktop app folds it');
});
