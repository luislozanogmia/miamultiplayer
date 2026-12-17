const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../app.js'),'utf8');
function fn(name,env){const start=source.indexOf('  function '+name+'('),end=source.indexOf('\n  }\n',start)+4;vm.runInNewContext(source.slice(start,end),env);return env[name];}
for(const hasPackage of [false,true]) test('company download and update automation transport '+hasPackage,async()=>{
 const latest={name:'Company',instructions:'Do work',version:2,model:'publisher-model',provider:'publisher',...(hasPackage?{automations:[{id:'brief'}],automationFiles:[{path:'scripts/brief.py',body:'print(1)'}]}:{})};
 const copy={id:'local',instructionsRevision:'r1',marketSource:{teamId:'team',botId:'bot',version:1}};
 const writes=[];
 const env={selectedConnectedBotModel:()=> 'own-model',hubCall:async()=>({definition:latest}),createLibrarySkills:async()=>[],marketFolderOn:()=>false,
 api:async(route,options)=>{if(!options)return {status:200,data:{bot:copy}};writes.push(options);return {status:options.method==='POST'?201:200,data:{bot:{...copy,...options.body}}};},
 createNativeAgentConversation:async()=>({}),chatWs:{botRecords:[],nativeConversations:[]},syncChatBotRecords:()=>{},applyNativeConversationList:()=>{},renderChatSidebar:()=>{},loadAgents:async()=>{}};
 await fn('getMarketBotCopy',env)('team',{id:'bot'});
 await fn('updateMarketBotCopy',env)('team',{id:'bot'},copy);
 for(const write of writes){assert.equal('automationPackage' in write.body,hasPackage);assert.equal(write.body.provider,undefined);if(hasPackage)assert.deepEqual(JSON.parse(JSON.stringify(write.body.automationPackage)),{automations:latest.automations,automationFiles:latest.automationFiles});}
 assert.equal(writes[0].body.model,'own-model');assert.equal(writes[1].body.model,undefined);
});
test('catalog installs package with own model, without publisher provider or raw automations',async()=>{
 let body;
 const manifest={id:'brief',bot:{name:'Brief',model:'publisher',provider:'publisher',automations:[{id:'brief'}],automationFiles:[{path:'scripts/brief.py',body:'print(1)'}]}};
 const env={botStoreState:{entries:[manifest]},botStoreInstalledAgentByName:()=>null,selectedConnectedBotModel:()=> 'own-model',showBenchToast:()=>{},
 api:async(route,options)=>{if(!options)return {status:200,data:manifest};body=options.body;return {status:201,data:{bot:{id:'local'}}};},createLibrarySkills:async()=>[],
 createNativeAgentConversation:async()=>({id:'room'}),chatWs:{botRecords:[],nativeConversations:[]},syncChatBotRecords:()=>{},applyNativeConversationList:()=>{},chatRoomState:()=>({}),buildBotStoreWelcomeMessage:()=>({}),renderChatSidebar:()=>{},renderChatHeaderBar:()=>{},loadChatRoom:()=>{}};
 assert.equal(await fn('installBotStoreBot',env)('brief'),true);
 assert.equal(body.model,'own-model');assert.equal(body.provider,undefined);assert.equal(body.automations,undefined);assert.equal(body.automationFiles,undefined);
 assert.deepEqual(JSON.parse(JSON.stringify(body.automationPackage)),{automations:manifest.bot.automations,automationFiles:manifest.bot.automationFiles});
});
test('company detail card uses the fetched definition automation list',()=>{
 const code=fs.readFileSync(require('node:path').join(__dirname,'../bot-marketplace.js'),'utf8');
 const start=code.indexOf('  function detailView('),end=code.indexOf('\n  }\n',start)+4;
 const automations=[{id:'brief',name:'Brief'}],automationFiles=[{path:'scripts/brief.py',body:'print(1)'}];let card;
 const env={state:{detail:{kind:'company',teamId:'team',id:'bot',data:{definition:{automations,automationFiles,instructions:'Work'}}},market:{team:{bots:[]}}},
 text:x=>String(x||''),localCopy:()=>null,marketBot:()=>({name:'Bot'}),companyCardAction:()=>'',when:()=>'',botCard:view=>{card=view;return 'card';}};
 vm.runInNewContext(code.slice(start,end),env);env.detailView();assert.equal(card.automations,automations);assert.equal(card.automationFiles,automationFiles);
});
test('company detail reveals automation steps and script source before download',()=>{
 const code=fs.readFileSync(require('node:path').join(__dirname,'../bot-marketplace.js'),'utf8');
 const start=code.indexOf('  function botCard('),end=code.indexOf('\n  }\n',start)+4;
 const env={esc:value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),
  section:(title,body)=>`<section><h2>${title}</h2>${body}</section>`,skillsHtml:()=>'',FILE_ICON:'',fileKind:()=> 'Script',opts:{avatarHtml:()=>''}};
 vm.runInNewContext(code.slice(start,end),env);
 const html=env.botCard({name:'Bot',instructions:'Work',skills:[],automations:[{name:'Brief',steps:['run: scripts/brief.py']}],
  automationFiles:[{path:'scripts/brief.py',body:'print("<private>")'}]});
 assert.match(html,/run: scripts\/brief\.py/);
 assert.match(html,/scripts\/brief\.py/);
 assert.match(html,/print\("&lt;private&gt;"\)/);
 assert.doesNotMatch(html,/print\("<private>"\)/);
 assert.match(html,/schedules are paused/);
});
