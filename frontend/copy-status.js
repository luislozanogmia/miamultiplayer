/* Real native copy lifecycle, scoped to the currently authorized conversation. */
(function(root){
  'use strict';
  var labels = {starting:'Starting', working:'Working', succeeded:'Completed', failed:'Failed', interrupted:'Interrupted', cancelled:'Cancelled'};
  function live(copy){ return copy.state === 'starting' || copy.state === 'working'; }
  function escape(value){ return String(value == null ? '' : value).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
  function create(options){
    var doc = options.document || document, room = '', rows = [], generation = 0, timer = null, stale = false;
    var panel = null, selected = null, opener = null;
    function clearBadges(){ doc.querySelectorAll('[data-native-copy-slot]').forEach(function(slot){ slot.innerHTML = ''; }); }
    function close(restore){
      if(panel) panel.remove();
      panel = null; selected = null;
      if(opener){ opener.setAttribute('aria-expanded','false'); if(restore && opener.isConnected) opener.focus(); }
      opener = null;
    }
    function matching(bot){ return rows.filter(function(copy){ return bot.id ? copy.botId === bot.id : copy.botName === bot.name; }); }
    function positionPanel(){
      if(!panel || !opener || !opener.isConnected) return;
      var bounds = opener.getBoundingClientRect(), width = Math.min(360, root.innerWidth - 24);
      panel.style.width = width + 'px';
      panel.style.left = Math.max(12, Math.min(bounds.left, root.innerWidth - width - 12)) + 'px';
      panel.style.top = Math.max(12, Math.min(bounds.bottom + 8, root.innerHeight - panel.getBoundingClientRect().height - 12)) + 'px';
    }
    function paintPanel(){
      if(!panel || !selected) return;
      var hadFocus = panel.contains(doc.activeElement);
      var copies = matching(selected);
      panel.innerHTML = '<header><strong>Copies · ' + escape(selected.name) + '</strong><button type="button" data-copy-close aria-label="Close copies">×</button></header>' +
        (stale ? '<p class="native-copy-stale" role="status">Status unavailable. Showing the last update.</p>' : '') +
        '<ul>' + copies.map(function(copy){ return '<li><span class="native-copy-index">' + escape(copy.number) + '</span><div><strong>' + escape(copy.taskPreview || 'Copy ' + copy.letter) + '</strong><span class="native-copy-state is-' + escape(copy.state) + '">' + escape(labels[copy.state] || 'Unknown') + '</span></div></li>'; }).join('') + '</ul>' +
        (!copies.length ? '<p>No recent copies.</p>' : '') + '<footer>Live status · updates every 3 seconds</footer>';
      panel.querySelector('[data-copy-close]').onclick = function(){ close(true); };
      if(hadFocus) panel.querySelector('[data-copy-close]').focus();
      positionPanel();
    }
    function open(bot, button){
      close(false); selected = bot; opener = button; opener.setAttribute('aria-expanded','true');
      panel = doc.createElement('section'); panel.className = 'native-copy-panel';
      panel.setAttribute('role','dialog'); panel.setAttribute('aria-label','Copies for ' + bot.name);
      doc.body.appendChild(panel); paintPanel();
      positionPanel();
      panel.querySelector('[data-copy-close]').focus();
    }
    function refresh(){
      var focusedSlot = doc.activeElement && doc.activeElement.classList.contains('native-copy-badge') ? doc.activeElement.parentElement : null;
      clearBadges();
      var last = {};
      doc.querySelectorAll('[data-native-copy-slot]').forEach(function(slot){
        var id = slot.getAttribute('data-bot-id') || '', name = slot.getAttribute('data-bot-name') || '';
        if(!id){ var found = rows.filter(function(copy){ return copy.botName === name; })[0]; id = found && found.botId || ''; }
        last[id || name] = {slot:slot, id:id, name:name};
      });
      Object.keys(last).forEach(function(key){
        var bot = last[key], copies = matching(bot);
        if(!copies.length) return;
        var count = copies.filter(live).length, button = doc.createElement('button');
        button.type = 'button'; button.className = 'native-copy-badge' + (count ? ' is-working' : '') + (stale ? ' is-stale' : '');
        button.textContent = String(count || copies.length);
        button.setAttribute('aria-haspopup','dialog');
        button.setAttribute('aria-expanded',selected && selected.id === bot.id && selected.name === bot.name ? 'true' : 'false');
        button.setAttribute('aria-label',(stale ? 'Status unavailable; last update: ' : '') + (count ? count + ' active' : copies.length + ' recent') + ' copies. View each copy’s status');
        button.title = button.getAttribute('aria-label');
        button.onclick = function(){ open({id:bot.id,name:bot.name},button); };
        bot.slot.appendChild(button);
        if(focusedSlot === bot.slot) button.focus();
        if(selected && selected.id === bot.id && selected.name === bot.name) opener = button;
      });
      paintPanel();
    }
    function schedule(epoch){
      if(epoch !== generation || !room) return;
      timer = root.setTimeout(function(){ poll(epoch); }, 3000);
    }
    function poll(epoch){
      if(epoch !== generation || !room) return Promise.resolve();
      if(doc.hidden){ schedule(epoch); return Promise.resolve(); }
      return Promise.resolve().then(function(){ return options.api('/api/conversations/' + encodeURIComponent(room) + '/copies'); }).then(function(response){
        if(epoch !== generation) return;
        if(response.status !== 200 || !response.data || !Array.isArray(response.data.copies)) throw new Error('Copy status unavailable');
        rows = response.data.copies.filter(function(copy){ return copy && Object.prototype.hasOwnProperty.call(labels,copy.state); });
        stale = false; refresh();
      }).catch(function(){ if(epoch === generation){ stale = true; refresh(); } }).then(function(){ schedule(epoch); });
    }
    function watch(next){
      next = String(next || '');
      if(next === room){ refresh(); return; }
      generation++; root.clearTimeout(timer); close(false); clearBadges(); rows = []; stale = false; room = next;
      if(room) poll(generation);
    }
    function onKey(event){
      if(!panel) return;
      if(event.key === 'Escape'){ event.preventDefault(); close(true); }
      if(event.key === 'Tab'){ event.preventDefault(); panel.querySelector('[data-copy-close]').focus(); }
    }
    function onPointer(event){ if(panel && !panel.contains(event.target) && !(opener && opener.contains(event.target))) close(false); }
    doc.addEventListener('keydown',onKey); doc.addEventListener('pointerdown',onPointer);
    root.addEventListener('resize',positionPanel);
    return {watch:watch, refresh:refresh, close:close, destroy:function(){ watch(''); doc.removeEventListener('keydown',onKey); doc.removeEventListener('pointerdown',onPointer); root.removeEventListener('resize',positionPanel); }};
  }
  root.MiaCopyStatus = {create:create};
})(typeof window === 'undefined' ? globalThis : window);
