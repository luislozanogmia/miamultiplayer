// A one-time introduction to Mia Multiplayer on the web. The link is supplied
// by the app, and only an explicit click opens it in the person's browser.
(function(root, factory){
  var api = factory(root);
  if(typeof module === 'object' && module.exports) module.exports = api;
  root.MiaWebPlatformAnnouncement = api;
})(typeof window !== 'undefined' ? window : globalThis, function(root){
  'use strict';

  var SEEN_KEY = 'mia:web-platform-announcement:2026-12';
  var pending = false;

  function validUrl(value){
    try {
      var url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch(_error){ return null; }
  }

  function hasSeen(){
    try { return root.localStorage.getItem(SEEN_KEY) === '1'; }
    catch(_error){ return false; }
  }

  function markSeen(){
    try { root.localStorage.setItem(SEEN_KEY, '1'); }
    catch(_error){}
  }

  function anotherInteractionIsOpen(){
    if(root.document.hidden) return true;
    if(root.document.querySelector('.app-confirm-overlay.open, .app-prompt-overlay.open, #harnessOnboarding.open, #settingsDrawer.open, [data-ai-mode-intro]')) return true;
    var active = root.document.activeElement;
    if(active && active.id === 'ccInput' && !String(active.value || '').trim()) return false;
    return !!(active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)));
  }

  function show(url){
    var doc = root.document;
    var previousFocus = doc.activeElement;
    var overlay = doc.createElement('div');
    overlay.className = 'app-confirm-overlay open web-platform-announcement';
    var card = doc.createElement('div');
    card.className = 'app-confirm-card web-platform-announcement-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'webPlatformAnnouncementTitle');
    card.setAttribute('aria-describedby', 'webPlatformAnnouncementCopy');
    card.innerHTML = '<div class="web-platform-announcement-eyebrow">Mia Platform</div>'
      + '<h2 id="webPlatformAnnouncementTitle">Mia Multiplayer is now on the web</h2>'
      + '<p id="webPlatformAnnouncementCopy">Use it through Mia Platform, a workspace for agentic apps. Teams plans are $50 USD per person per month; the Linux desktop app is free.</p>'
      + '<div class="app-confirm-actions"><button type="button" class="btn" data-web-announcement="dismiss">Got it</button>'
      + '<a class="btn primary" data-web-announcement="open" target="_blank" rel="noopener noreferrer">See pricing</a></div>';
    var link = card.querySelector('[data-web-announcement="open"]');
    var dismiss = card.querySelector('[data-web-announcement="dismiss"]');
    link.href = url;
    overlay.appendChild(card);
    doc.body.appendChild(overlay);
    function close(){
      markSeen();
      doc.removeEventListener('keydown', onKeydown);
      overlay.remove();
      if(previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
    }
    function onKeydown(event){
      if(event.key === 'Escape'){ event.preventDefault(); close(); }
      if(event.key === 'Tab' && ((event.shiftKey && doc.activeElement === dismiss) || (!event.shiftKey && doc.activeElement === link))){
        event.preventDefault();
        (event.shiftKey ? link : dismiss).focus();
      }
    }
    dismiss.addEventListener('click', close);
    link.addEventListener('click', close);
    doc.addEventListener('keydown', onKeydown);
    dismiss.focus();
  }

  function showOnce(options){
    var url = validUrl(options && options.url);
    if(!url || pending || hasSeen() || !root.document) return false;
    pending = true;
    var attempts = 0;
    function tryShow(){
      if(hasSeen()){ pending = false; return; }
      if(anotherInteractionIsOpen()){
        if(++attempts < 120) root.setTimeout(tryShow, 1000);
        else pending = false;
        return;
      }
      pending = false;
      show(url);
    }
    root.setTimeout(tryShow, 1500);
    return true;
  }

  return {showOnce: showOnce, validUrl: validUrl};
});
