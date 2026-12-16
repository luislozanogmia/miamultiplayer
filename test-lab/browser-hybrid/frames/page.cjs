module.exports = (motion) => {
  const rows = Array.from(
    { length: 170 },
    (_, i) => `<div style="height:35px;background:rgb(${i},157,53)">Row ${i}</div>`,
  ).join('');
  return `<!doctype html><style>
 body{margin:0}#entry{position:fixed;top:20px;left:20px;border:0;padding:0;width:1450px;height:44px;background:white;color:black;font:24px/44px monospace;letter-spacing:calc(20px - 1ch);caret-color:transparent;outline:none}
 aside{position:fixed;top:180px;left:40px;width:480px;height:400px;overflow:auto}
 main{position:absolute;top:180px;left:620px;width:600px}
 canvas{position:fixed;left:100px;top:180px}
 </style><input id="entry">
 ${
   motion
     ? `<input type=password style="position:fixed;top:100px"><canvas width=1200 height=600></canvas>
 <script>
 const c=document.querySelector('canvas').getContext('2d');
 function play(){let i=0;function draw(){
 c.fillStyle='#101010';c.fillRect(0,0,1200,600);
 for(let j=0;j<80;j++){c.fillStyle='#fa7420';c.fillRect((i*4+j*14)%1190,280+100*Math.sin(j*.09+i*.07),7,7)}
 c.fillStyle='rgb('+ ++i +',157,53)';c.fillRect(0,0,40,40);
 if(i<180)requestAnimationFrame(draw)
 }requestAnimationFrame(draw)}
 </script>`
     : `<aside>${rows}</aside><main>${rows}</main>`
 }`;
};
