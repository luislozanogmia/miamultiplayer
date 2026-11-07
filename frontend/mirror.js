(function () {
  'use strict';
  // Draws a page from Mia's desktop browser here, from rrweb events Mia sends
  // (web-browser-view.js). Only this file and rrweb run here. The copied page
  // is rebuilt in rrweb's inner frame, sandboxed without scripts, so its own
  // code never runs. Messages come only from the Mia page that framed it.
  var root = document.getElementById('root');
  var replayer = null, size = { width: 0, height: 0 };

  function fit() {
    if (!size.width || !size.height) return;
    var scale = Math.min(window.innerWidth / size.width, window.innerHeight / size.height);
    root.style.transform = 'scale(' + scale + ')';
    parent.postMessage({ type: 'mia-mirror-scale', scale: scale, width: size.width, height: size.height }, '*');
  }

  function fresh() {
    if (replayer) { try { replayer.destroy(); } catch (_) { /* already gone */ } }
    root.replaceChildren();
    replayer = new rrweb.Replayer([], {
      root: root, liveMode: true, mouseTail: false, triggerFocus: false,
      showWarning: false, showDebug: false, UNSAFE_replayCanvas: false, pauseAnimation: false,
    });
    replayer.startLive(Date.now() - 50);
  }

  // Problems are reported to Mia, since this frame's console is out of reach.
  function report(error) { parent.postMessage({ type: 'mia-mirror-error', message: String(error && (error.stack || error.message) || error).slice(0, 500) }, '*'); }
  window.addEventListener('error', function (event) { report(event.error || event.message); });
  window.addEventListener('message', function (event) {
    if (event.source !== parent) return;
    var data = event.data;
    if (!data || data.type !== 'mia-mirror' || !Array.isArray(data.events)) return;
    try { if (data.reset || !replayer) fresh(); } catch (error) { report(error); return; }
    data.events.forEach(function (item) {
      // The page's size: from the copy's start (Meta), and each later resize
      // (an incremental ViewportResize, source 4).
      if (item && item.type === 4 && item.data) size = { width: item.data.width, height: item.data.height };
      if (item && item.type === 3 && item.data && item.data.source === 4) size = { width: item.data.width, height: item.data.height };
      // Play each change now: the desktop's clock is not this computer's.
      item.timestamp = Date.now();
      try { replayer.addEvent(item); } catch (error) { if (item.type === 2) report(error); }
    });
    fit();
  });
  window.addEventListener('resize', fit);
  parent.postMessage({ type: 'mia-mirror-ready' }, '*');
})();
