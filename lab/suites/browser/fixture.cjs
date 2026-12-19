const framePage = require('node:fs').readFileSync(__dirname + '/frames/page.html');
const server = require('node:http').createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url === '/frames') return res.end(framePage);
  if (req.url === '/panes') return res.end('<!doctype html><title>Pane resize</title><style>body{background:#eee}i,b{position:fixed;top:0;bottom:0;width:12px;background:#11d59b}i{left:50%}b{right:0;background:#d72f45}</style><i></i><b></b>');
  res.end(`<!doctype html><title>Wheel test</title><style>*{margin:0}body{height:9000px;background:repeating-linear-gradient(#124 0px,#def 300px)}aside{position:fixed;inset:30px auto auto 10px;width:220px;height:400px;overflow:auto}article{height:9000px;background:repeating-linear-gradient(#eee 0px,#333 100px)}canvas{position:fixed;bottom:15px;left:35px}</style><aside><article></article></aside><canvas width=300 height=80></canvas><script>
let list=document.querySelector('aside'),c=document.querySelector('canvas').getContext('2d');function show(){c.fillStyle='rgb('+scrollY%255+','+list.scrollTop%255+',127)';c.fillRect(0,0,300,80);document.title='P'+scrollY+' L'+list.scrollTop}
list.onscroll=onscroll=show;show()</script>`);
});
server.listen(18911, '127.0.0.1');
