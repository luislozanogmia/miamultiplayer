import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('./web-platform-announcement.js', import.meta.url), 'utf8');

function fixture(){
  const values = new Map();
  const timers = [];
  const handlers = new Map();
  const body = { children: [], appendChild(node){ this.children.push(node); } };
  const document = {
    hidden: false, body, activeElement: { tagName: 'BODY', focus(){} }, blocked: false,
    querySelector(){ return this.blocked ? {} : null; },
    createElement(){
      return {
        attributes: {}, listeners: {}, children: [],
        setAttribute(key, value){ this.attributes[key] = value; },
        appendChild(child){ this.children.push(child); },
        querySelector(selector){
          this.parts ||= {};
          return this.parts[selector] ||= { listeners: {}, addEventListener(type, fn){ this.listeners[type] = fn; }, focus(){}, href: '' };
        },
        remove(){ body.children.splice(body.children.indexOf(this), 1); },
      };
    },
    addEventListener(type, fn){ handlers.set(type, fn); },
    removeEventListener(type){ handlers.delete(type); },
  };
  const window = { document, URL, localStorage: {
    getItem(key){ return values.get(key) || null; },
    setItem(key, value){ values.set(key, value); },
  }, setTimeout(fn){ timers.push(fn); } };
  vm.runInNewContext(source, { window, URL });
  return { api: window.MiaWebPlatformAnnouncement, document, timers, values, handlers };
}

test('only a direct HTTPS destination can be announced', () => {
  const { api } = fixture();
  assert.equal(api.validUrl('http://example.com'), null);
  assert.equal(api.validUrl('https://name:secret@example.com'), null);
  assert.equal(api.validUrl('javascript:alert(1)'), null);
  assert.equal(api.validUrl('https://example.com/'), 'https://example.com/');
});

test('shows after other dialogs finish and stays dismissed on later visits', () => {
  const { api, document, timers } = fixture();
  document.blocked = true;
  assert.equal(api.showOnce({ url: 'https://example.com/' }), true);
  timers.shift()();
  assert.equal(document.body.children.length, 0);
  document.blocked = false;
  timers.shift()();
  assert.equal(document.body.children.length, 1);
  const card = document.body.children[0].children[0];
  assert.equal(card.querySelector('[data-web-announcement="open"]').href, 'https://example.com/');
  card.querySelector('[data-web-announcement="dismiss"]').listeners.click();
  assert.equal(document.body.children.length, 0);
  assert.equal(api.showOnce({ url: 'https://example.com/' }), false);
});

test('an automatically focused empty chat composer does not suppress the notice', () => {
  const { api, document, timers } = fixture();
  document.activeElement = { id: 'ccInput', tagName: 'TEXTAREA', value: '', focus(){} };
  assert.equal(api.showOnce({ url: 'https://example.com/' }), true);
  timers.shift()();
  assert.equal(document.body.children.length, 1);
});
