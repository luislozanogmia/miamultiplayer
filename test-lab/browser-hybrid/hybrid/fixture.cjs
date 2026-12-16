module.exports = (browser, origin) => {
  let textTab, animation, background;
  const feed = Array.from(
    { length: 100 },
    (_, i) =>
      `<p id="row${i}">Record ${i} remains unchanged in this synthetic monitoring feed. No action required.</p>`,
  ).join('');
  return async (q, r) => {
    if (process.env.HYBRID === 'smoke' && q.url === '/monitor') {
      try {
        if (background) await background();
        else background = await require('./monitor.cjs')(browser, textTab, origin);
        return r.end('checked');
      } catch (err) {
        console.error(err);
        throw err;
      }
    }
    if (q.url === '/play') {
      await browser.visiblePage().webContents.executeJavaScript('play()');
      return r.end('ok');
    }
    if (q.url === '/state') {
      const wc = browser.visiblePage()?.webContents;
      const data = await wc?.executeJavaScript(
        '({y:scrollY,list:document.querySelector("aside")?.scrollTop,value:document.querySelector("#entry")?.value,clicks:window.clicks||0})',
      );
      return r.end(JSON.stringify(data || {}));
    }
    if (q.url === '/switch' || q.url === '/back') {
      if (q.url === '/switch' && !animation) animation = browser.openLink(origin + '/animation');
      await browser.viewer('select', { id: q.url === '/switch' ? animation : textTab });
      return r.end('ok');
    }
    if (q.url === '/start') {
      textTab = browser.openLink(origin + '/text');
      return r.end('ok');
    }
    r.setHeader('Content-Type', 'text/html');
    if (process.env.HYBRID === 'frames') return r.end(require('../frames/page.cjs')(q.url === '/animation'));
    r.end(`<!doctype html><style>body{height:3600px;margin:0}input,button{font:22px sans-serif;position:fixed;top:20px;left:20px;width:300px;height:50px}button{left:350px}canvas{position:fixed;left:500px;top:250px}</style>
 ${q.url === '/text' ? `<section id="updates" style="position:absolute;top:1100px">${feed}</section>` : ''}
 <input id="entry"><button onclick="window.clicks=(window.clicks||0)+1">Click</button>
 ${q.url === '/animation' ? '<input type=password style="top:95px"><canvas></canvas><script>const c=document.querySelector("canvas").getContext("2d");let i=0;setInterval(()=>{c.fillStyle=++i%2?"#a04010":"#1040a0";c.fillRect(0,0,300,150)},130)</script>' : ''}`);
  };
};
