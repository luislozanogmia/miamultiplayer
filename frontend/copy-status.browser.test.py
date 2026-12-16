"""Rendered browser regression tests; requires Python Playwright and installed Chrome."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import json
ROOT = Path(__file__).resolve().parent

def run():
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless=True)
        page = browser.new_page(viewport={'width': 420, 'height': 600})
        page.set_content('''<body style="font-family:system-ui;padding:24px"><div class="chat-msg-mark agent" style="width:28px;height:28px;background:#efd7d2;border-radius:50%"><span data-native-copy-slot data-bot-id="bot" data-bot-name="Scout"></span></div><div class="chat-msg-mark agent" style="margin-top:40px;width:28px;height:28px;background:#efd7d2;border-radius:50%"><span data-native-copy-slot data-bot-name="Scout"></span></div></body>''')
        page.add_style_tag(content=(ROOT/'copy-status.css').read_text())
        page.add_script_tag(content=(ROOT/'copy-status.js').read_text())
        page.evaluate('''() => {
          window.queue = [];
          window.requested = [];
          window.setTimeout = fn => { window.poll = fn; return 1; };
          window.clearTimeout = () => {};
          window.ui = MiaCopyStatus.create({api:path => {
            requested.push(path); const item = queue.shift();
            if(typeof item === 'function') return item();
            return Promise.resolve(item || {status:200,data:{copies:[]}});
          }});
          window.fixture = state => ({id:'run-B',runId:'run',botId:'bot',botName:'Scout',number:1,letter:'B',taskPreview:'Inspect <img src=x onerror=alert(1)>',state});
          queue.push({status:200,data:{copies:[fixture('working'),{...fixture('starting'),id:'run-C',number:2,letter:'C',taskPreview:'Review source'}]}});
          ui.watch('chat-a');
        }''')
        page.wait_for_selector('.native-copy-badge')
        assert page.locator('.native-copy-badge').count() == 1, 'one badge on latest bot avatar'
        assert page.locator('.native-copy-badge').inner_text() == '2'
        page.locator('.native-copy-badge').click()
        assert page.get_by_role('dialog').is_visible()
        assert page.locator('.native-copy-panel li').count() == 2
        assert page.locator('.native-copy-panel img').count() == 0, 'task text is escaped'
        assert page.get_by_text('Working', exact=True).is_visible()
        assert page.get_by_text('Starting', exact=True).is_visible()
        box = page.get_by_role('dialog').bounding_box()
        assert box['x'] >= 0 and box['x'] + box['width'] <= 420
        page.evaluate("queue.push({status:200,data:{copies:[fixture('succeeded')]}}); poll()")
        page.wait_for_function("document.querySelector('.native-copy-state').textContent === 'Completed'")
        assert not page.locator('.native-copy-badge').evaluate("b=>b.classList.contains('is-working')")
        assert page.locator('[data-copy-close]').evaluate('b=>b===document.activeElement'), 'poll preserves dialog focus'
        assert page.locator('.native-copy-badge').inner_text() == '1'
        page.evaluate('queue.push({status:503}); poll()')
        page.wait_for_selector('.native-copy-stale')
        assert page.get_by_text('Completed', exact=True).is_visible(), 'failed fetch never turns into fake zero/done'
        page.keyboard.press('Escape')
        assert page.get_by_role('dialog').count() == 0
        assert page.locator('.native-copy-badge').evaluate('b=>b===document.activeElement')
        page.evaluate("queue.push({status:200,data:{copies:[fixture('working')]}}); poll()")
        page.wait_for_function("document.querySelector('.native-copy-badge').classList.contains('is-working')")
        assert page.locator('.native-copy-badge').evaluate('b=>b===document.activeElement'), 'poll preserves badge focus'
        page.locator('.native-copy-badge').click()
        page.evaluate("queue.push({status:200,data:{copies:Array.from({length:20},(_,i)=>({...fixture('working'),id:'copy-'+i,number:i+1}))}}); poll()")
        page.wait_for_function("document.querySelectorAll('.native-copy-panel li').length === 20")
        box = page.get_by_role('dialog').bounding_box()
        assert box['y'] >= 0 and box['y'] + box['height'] <= 600, 'growing list stays inside viewport'
        page.evaluate("document.body.style.setProperty('--sand-bg-elevated','#14120f'); document.body.style.setProperty('--sand-text-primary','#fff')")
        assert page.get_by_role('dialog').evaluate("p=>getComputedStyle(p).backgroundColor") == 'rgb(20, 18, 15)'
        assert page.get_by_role('dialog').evaluate("p=>getComputedStyle(p).color") == 'rgb(255, 255, 255)'
        page.keyboard.press('Escape')
        page.evaluate('''() => {
          queue.push(() => new Promise(resolve => {window.oldResolve = resolve;}));
          ui.watch('slow-chat');
        }''')
        page.wait_for_function('!!window.oldResolve')
        page.evaluate("queue.push({status:200,data:{copies:[]}}); ui.watch('different-chat'); oldResolve({status:200,data:{copies:[fixture('working')]}})")
        page.wait_for_timeout(30)
        assert page.locator('.native-copy-badge').count() == 0, 'late response must not cross rooms'
        assert page.evaluate("requested.includes('/api/conversations/chat-a/copies')")
        page.evaluate("ui.destroy()")
        browser.close()
        print(json.dumps({'rendered_checks':'passed','cases':['real DOM badge count','latest avatar only','per-copy states','escaped tasks','narrow viewport','completion update','explicit stale status','keyboard close/focus','cross-room response isolation']}))

if __name__ == '__main__':
    run()
