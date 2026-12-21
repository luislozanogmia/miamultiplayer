import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {createAdmissionBarrier}=require('./platform-admission');
const id='a'.repeat(32);

test('private binary browser display preserves its origin/owner boundary and holds accepted connections against maintenance',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mia-display-admission-')),fenceFile=path.join(dir,'fence');
  const gate=createAdmissionBarrier({enabled:true,fenceFile,read:file=>JSON.parse(fs.readFileSync(file,'utf8'))});
  const server=new EventEmitter(),upgrades=[];
  class WSS {
    constructor(){}
    handleUpgrade(_req,socket,_head,accept){
      const w=new EventEmitter();w.readyState=1;w.send=()=>{};
      w.terminate=()=>{w.readyState=3;w.emit('close');socket.emit('close');};
      upgrades.push(w);accept(w);
    }
  }
  const source=fs.readFileSync(new URL('./browser-display.js',import.meta.url),'utf8');
  const module={exports:{}};
  const trusted=new Set(['https://app.example.test']);
  vm.runInNewContext(source,{
    module,exports:module.exports,Buffer,setInterval,clearInterval,
    process:{platform:'linux',getuid:()=>123,env:{XAUTHORITY:'/private/auth',DISPLAY:':99'}},
    require(name){
      if(name==='./platform-admission')return{platformAdmission:gate};
      if(name==='node:fs')return{lstatSync:()=>({isDirectory:()=>true,uid:123,mode:0o700}),readFileSync:()=>':99'};
      if(name==='node:path')return path;
      if(name==='node:net')return{connect:()=>new PassThrough()};
      if(name==='ws')return{WebSocketServer:WSS,createWebSocketStream:()=>new PassThrough()};
      throw Error('Unexpected dependency');
    },
  });
  module.exports.attach(server,{authenticate:()=> 'synthetic-owner',available:()=>true,trustedOrigins:trusted,dir:'/private'});
  function connect(origin){const socket=new EventEmitter();socket.end=value=>{socket.answer=value;socket.emit('close');};server.emit('upgrade',{url:'/api/browser-view/wheel',headers:{origin}},socket,Buffer.alloc(0));return socket;}
  assert.match(connect('https://other.example.test').answer,/401/);
  assert.equal(gate.activeRequests(),0);assert.equal(upgrades.length,0);
  connect('https://app.example.test');assert.equal(upgrades.length,1);assert.equal(gate.activeRequests(),1);
  fs.writeFileSync(fenceFile,JSON.stringify({version:1,id}));
  const quiet=()=>({state:'idle',active:0,background:0,scheduled:0});
  assert.equal(gate.acquire(id,quiet),false,'an existing binary display is conservatively active');
  upgrades[0].terminate();assert.equal(gate.activeRequests(),0);
  assert.equal(gate.acquire(id,quiet),true);
  assert.match(connect('https://app.example.test').answer,/503/);
  assert.equal(upgrades.length,1,'no new display is admitted while fenced');
});
