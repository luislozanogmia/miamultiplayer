import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const packages=require('./bot-packages');
const db=require('./db');
const portable=()=>({automations:[{id:'check',name:'Check',enabled:true,frequency:'daily',time:'09:00',steps:['run: scripts/check.py'],model:'publisher-model',scriptPins:{},hermesCronJobId:'publisher-job'}],automationFiles:[{path:'scripts/check.py',body:'print("checked")\n'}]});
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'mia-market-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const conn=db.openDb(path.join(root,'mia.db'),path.join(root,'data'),{botPackageDir:path.join(root,'bots')});t.after(()=>conn.close());return {root,conn,store:packages.createBotPackageStore(path.join(root,'bots'))};}
function bot(){return {id:'bot-test',name:'Test',instructions:'Check things.',model:'personal-model',owner:'owner@example.com',automations:[],automationPackage:portable()};}
test('package import installs paused templates and pins real scripts without publisher state',t=>{const f=fixture(t),record=bot();db.insertOne(f.conn,'bots',record.id,record);const saved=db.loadOne(f.conn,'bots',record.id),dir=f.store.findDirectory(record.id);assert.equal(saved.automations.length,1);assert.equal(saved.automations[0].enabled,false);assert.equal(saved.automations[0].model,undefined);assert.equal(saved.automations[0].hermesCronJobId,undefined);assert.match(saved.automations[0].scriptPins[1].sha256,/^[a-f0-9]{64}$/);assert.equal(fs.readFileSync(path.join(dir,'scripts/check.py'),'utf8'),portable().automationFiles[0].body);assert.equal(saved.automationPackage,undefined);assert.equal(saved.model,'personal-model');});
const market=require('./marketplace-automations');
test('replay keeps owner setup; changed scripts pause managed templates and preserve personal history',t=>{
 const f=fixture(t),r=bot();db.insertOne(f.conn,'bots',r.id,r);
 let saved=db.loadOne(f.conn,'bots',r.id);const id=saved.automations[0].id,oldPin=saved.automations[0].scriptPins[1].sha256;
 saved.automations[0].enabled=true;saved.automations[0].model='owner-model';saved.automations[0].modelProvider='owner-provider';saved.automations[0].lastRunAt='2026-01-01';
 saved.automations.push({id:'personal',name:'Mine',enabled:true,frequency:'daily',time:'12:00',lastRunAt:'2026-01-02'});
 db.saveOne(f.conn,'bots',r.id,saved);
 saved.automationPackage=portable();db.saveOne(f.conn,'bots',r.id,saved);
 saved=db.loadOne(f.conn,'bots',r.id);assert.equal(saved.automations.find(a=>a.id===id).enabled,true);
 saved.automationPackage=portable();saved.automationPackage.automationFiles[0].body='print("new")\n';db.saveOne(f.conn,'bots',r.id,saved);
 saved=db.loadOne(f.conn,'bots',r.id);const managed=saved.automations.find(a=>a.id===id);
 assert.equal(managed.enabled,false);assert.notEqual(managed.scriptPins[1].sha256,oldPin);assert.equal(managed.model,'owner-model');assert.equal(managed.lastRunAt,'2026-01-01');
 assert.deepEqual(saved.automations.find(a=>a.id==='personal'),{id:'personal',name:'Mine',enabled:true,frequency:'daily',time:'12:00',lastRunAt:'2026-01-02'});
 saved.automationPackage={automations:[],automationFiles:[]};db.saveOne(f.conn,'bots',r.id,saved);
 assert.deepEqual(db.loadOne(f.conn,'bots',r.id).automations.map(a=>a.id),['personal']);
});
test('export carries portable steps but never local provider, grant, session, pin or checkpoint fields',t=>{
 const f=fixture(t),r=bot();db.insertOne(f.conn,'bots',r.id,r);const saved=db.loadOne(f.conn,'bots',r.id);
 Object.assign(saved.automations[0],{model:'personal',modelProvider:'provider',hermesCronJobId:'local-job',deliveryConversationId:'private',checkpoint:'private',appGrants:['private']});
 const pkg=market.bundleAutomations(saved,f.store.findDirectory(r.id));assert.equal(pkg.automations[0].id,'check');assert.equal(pkg.automations[0].enabled,false);
 assert.deepEqual(Object.keys(pkg.automations[0]).sort(),['enabled','frequency','id','name','steps','time']);assert.equal(pkg.automationFiles.length,1);
});
test('invalid, unreferenced, missing, oversized and colliding script packages fail closed',()=>{
 for(const file of ['../bad.py','scripts/../../bad.py','scripts/.hidden.py','scripts/con.py','scripts/x..py','scripts/a/b/c/d/e.py','scripts/check.py && echo bad']){
  const pkg=portable();pkg.automations[0].steps=['run: '+file];pkg.automationFiles[0].path=file;assert.throws(()=>market.validatePackage(pkg),/script/i);
 }
 let pkg=portable();pkg.automationFiles=[];assert.throws(()=>market.validatePackage(pkg),/missing/i);
 pkg=portable();pkg.automationFiles.push({path:'scripts/extra.py',body:''});assert.throws(()=>market.validatePackage(pkg),/script/i);
 pkg=portable();pkg.automations[0].steps.push('run: scripts/CHECK.py');pkg.automationFiles.push({path:'scripts/CHECK.py',body:''});assert.throws(()=>market.validatePackage(pkg),/script/i);
 pkg=portable();pkg.automationFiles[0].body='x'.repeat(256*1024+1);assert.throws(()=>market.validatePackage(pkg),/script/i);
});
test('local script edits, unowned files and symlink directories cannot be overwritten',t=>{
 for(const mode of ['edit','unowned','symlink']){
  const f=fixture(t),r=bot();if(mode!=='edit')delete r.automationPackage;db.insertOne(f.conn,'bots',r.id,r);const dir=f.store.findDirectory(r.id);
  if(mode==='edit')fs.writeFileSync(path.join(dir,'scripts/check.py'),'local edit');
  if(mode==='unowned'){fs.mkdirSync(path.join(dir,'scripts'));fs.writeFileSync(path.join(dir,'scripts/check.py'),'personal');}
  if(mode==='symlink'){const outside=path.join(f.root,'outside');fs.mkdirSync(outside);fs.symlinkSync(outside,path.join(dir,'scripts'));}
  const saved=db.loadOne(f.conn,'bots',r.id);saved.automationPackage=portable();assert.throws(()=>db.saveOne(f.conn,'bots',r.id,saved),/local script|real directories/i);
  assert.equal(db.loadOne(f.conn,'bots',r.id).marketAutomationDigest,r.marketAutomationDigest);
 }
});
test('SQL failure rolls scripts back together with the bot record',t=>{
 const f=fixture(t),r=bot();db.insertOne(f.conn,'bots',r.id,r);const dir=f.store.findDirectory(r.id),before=db.loadOne(f.conn,'bots',r.id);
 f.conn.exec("CREATE TRIGGER reject_market BEFORE UPDATE ON bots BEGIN SELECT RAISE(FAIL, 'rejected'); END");
 const changed=structuredClone(before);changed.automationPackage=portable();changed.automationPackage.automationFiles[0].body='new code';assert.throws(()=>db.saveOne(f.conn,'bots',r.id,changed),/rejected/);
 assert.equal(fs.readFileSync(path.join(dir,'scripts/check.py'),'utf8'),portable().automationFiles[0].body);assert.deepEqual(db.loadOne(f.conn,'bots',r.id),before);
});
test('a replacement template clears removed behavior instead of inheriting old script steps',t=>{
 const f=fixture(t),r=bot();db.insertOne(f.conn,'bots',r.id,r);const saved=db.loadOne(f.conn,'bots',r.id);
 saved.automations[0].lastRunAt='2026-01-01';saved.automationPackage={automations:[{id:'check',name:'Manual review',frequency:'none'}],automationFiles:[]};
 db.saveOne(f.conn,'bots',r.id,saved);const updated=db.loadOne(f.conn,'bots',r.id).automations[0];
 assert.equal(updated.steps,undefined);assert.equal(updated.time,undefined);assert.equal(updated.scriptPins,undefined);assert.equal(updated.lastRunAt,'2026-01-01');assert.equal(updated.enabled,false);
});
