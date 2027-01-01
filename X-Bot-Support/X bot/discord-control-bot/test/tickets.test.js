import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage.js';
import { Bot } from '../src/bot.js';
import { Rest, ApiError } from '../src/discord/rest.js';
import { commands } from '../src/commands.js';

const [guild,control,panel,category,other,agent,owner,role,app,manager,root,outsider] =
  Array.from({length:12},(_,i)=>String(100000000000000000n+BigInt(i)));
const member = id => ({ user:{id}, permissions:id===manager?'32':id===root?'8':'0',roles:id===agent?[role]:[] });
const field = (custom_id,value) => ({ type:18,component:custom_id==='platform'
  ? {type:3,custom_id,values:[value]}:{type:4,custom_id,value} });
const form = [field('game','Feurio'),field('platform','PC (Steam)'),field('issue','Crash @everyone')];

function fixture(t,persistent=false) {
  const dir = persistent ? mkdtempSync(join(tmpdir(),'feurio-')) : null;
  const file = dir ? join(dir,'bot.sqlite') : ':memory:';
  const channels = new Map([[control,{type:0,parent_id:other}],[panel,{type:0,parent_id:category}],
    [category,{type:4}],[other,{type:4}]].map(([id,ch])=>[id,{...ch,id,guild_id:guild}]));
  let serial = 200000000000000000n;
  const next = ()=>String(serial++);
  const posts=[],writes=[],callbacks=[];
  const api = {
    async send(method,path,payload){
      const [,kind,id,part,user] = path.split('/');
      if(method!=='GET')writes.push({method,path,payload});
      if(kind==='guilds' && id===guild){
        if(part==='roles')return [{id:role}];
        if(part==='channels' && method==='GET')return [...channels.values()];
        if(part==='channels' && method==='POST'){
          if (api.refuse) throw new ApiError(403,50013);
          const room={...payload,id:next(),guild_id:guild};
          channels.set(room.id,room);
          if (api.lost) throw new Error('lost response');
          return room;
        }
      }
      if(kind==='channels' && !channels.has(id))throw new ApiError(404,10003);
      if(kind==='channels' && method==='GET'){
        if(part?.startsWith('messages'))return [
          {id:next(),author:{id:agent,username:'Helper'},timestamp:'later',content:'Fixed'},
          {id:next(),author:{id:owner,username:'Player'},timestamp:'before',content:'Help'}];
        return channels.get(id);
      }
      if(method==='PUT' && part==='permissions'){
        if(api.deny)throw new ApiError(403,50013);
        Object.assign(channels.get(id).permission_overwrites.find(o=>o.id===user),payload);
        return;
      }
      throw new Error(method+' '+path);
    },
    async post(channel,payload,nonce){
      if(api.noCard && channel!==panel)throw new ApiError(503);
      const msg={id:next(),channel,payload,nonce};
      posts.push(msg);return msg;
    },
    async edit(channel,id,payload){
      const m=posts.find(p=>p.channel===channel && p.id===id);
      if(!m)throw new ApiError(404,10008);
      m.payload=payload;
      writes.push({method:'edit',channel});
    },
    async respond(i,task,modal){callbacks.push(modal);return task();}
  };
  const store=new Store(file,guild);
  store.change(c=>{ c.channel=control; c.message=next(); c.target=other; });
  const fx={ channels,api,posts,writes,callbacks,store,bot:new Bot(store,api,{online:true}),
    restart(){fx.store.close();fx.store=new Store(file,guild);fx.bot=new Bot(fx.store,api,{online:true});} };
  t.after(()=>{fx.store.close();if(dir)rmSync(dir,{recursive:true,force:true});});
  const base=(id,channel_id,type,data)=>({id:next(),application_id:app,guild_id:guild,
    channel_id,member:member(id),type,data});
  const cmd=(name,opts={},user=manager)=>base(user,control,2,{name:'ticket',options:[
    {name,options:Object.entries(opts).map(([name,value])=>({name,value}))}]});
  const click=(user=owner)=>({...base(user,panel,3,{custom_id:'tk:open'}),message:{id:fx.store.config().tickets?.message}});
  const send=(modal,components=form,user=owner,channel=panel)=>base(user,channel,5,{custom_id:modal.custom_id,components});
  const action=(label,user=agent,n=1)=>{
    const ticket=fx.bot.tickets.db.get(n);
    const msg=posts.find(m=>m.id===ticket.message);
    const control=msg.payload.components[0].components.find(c=>c.label===label);
    return {...base(user,ticket.channel,3,{custom_id:control.custom_id}),message:{id:msg.id}};
  };
  const init=()=>fx.bot.route(cmd('setup',{channel_id:panel,staff:role}));
  const open=async()=>fx.bot.route(send(await fx.bot.route(click())));
  return Object.assign(fx,{cmd,init,click,send,action,open});
}

test('support uses only channel_id, optional staff, and keeps the five-row dashboard',async t=>{
  const f=fixture(t);
  const spec=commands.find(c=>c.name==='ticket').options[0];
  assert.deepEqual(spec.options.filter(o=>o.required).map(o=>o.name),['channel_id']);
  await f.bot.route(f.cmd('setup',{channel_id:panel}));
  await f.bot.route(f.cmd('setup',{channel_id:panel}));
  assert.equal(f.posts.length,1);
  assert.equal(f.posts[0].payload.components[0].components[0].label,'Open Ticket');
  assert.equal(f.store.config().tickets.category,category);
  const view=f.bot.panel.render(f.store.config());
  assert.equal(view.components.length,5);
  assert.ok(view.components.every(row=>row.components.length<=5));
  await f.open();
  await assert.rejects(f.bot.route(f.action('Claim')),/support team/);
  await f.bot.route(f.action('Claim',root));
});

test('reject wrong guild, unparented text, category ID, control channel, unsafe role, and non-managers',async t=>{
  const f=fixture(t);
  const setup=(channel_id,staff)=>f.bot.route(f.cmd('setup',{channel_id,staff}));
  await assert.rejects(setup(category),/text/);
  await assert.rejects(setup(control),/separate/);
  await assert.rejects(setup(panel,guild),/everyone/);
  await assert.rejects(f.bot.route(f.cmd('setup',{channel_id:panel},owner)),/Manage/);
  f.channels.get(panel).parent_id=null;
  await assert.rejects(setup(panel),/category/);
  f.channels.get(panel).guild_id=other;
  await assert.rejects(setup(panel),/this server/);
  assert.equal(f.posts.length,0);
});

test('mobile and Steam form opens immediately, submission deferred, one private room even for racing clicks',async t=>{
  const f=fixture(t);await f.init();
  const modal=await f.bot.event('INTERACTION_CREATE',f.click());
  assert.deepEqual(modal.components[1].component.options.map(o=>o.value),['Android','iOS','PC (Steam)']);
  await assert.rejects(f.bot.route(f.send(modal,[form[0],field('platform','unsupported'),form[2]])),/Choose/);
  const outcomes=await Promise.all([1,2].map(()=>f.bot.event('INTERACTION_CREATE',f.send(modal))));
  assert.deepEqual(f.callbacks,[true,false,false]);
  assert.ok(outcomes.some(m=>m.includes('already')));
  assert.equal(f.bot.tickets.db.count(),1);
  const room=f.channels.get(f.bot.tickets.db.get(1).channel);
  assert.equal(room.name,'ticket-0001');
  assert.equal(room.parent_id,category);
  assert.equal(room.permission_overwrites.find(o=>o.id===guild).deny,'1024');
  assert.deepEqual(room.permission_overwrites.filter(o=>o.allow!=='0').map(o=>o.id).sort(),[owner,app,role].sort());
  assert.deepEqual(f.posts[1].payload.allowed_mentions,{parse:[],roles:[role],users:[owner]});
  assert.match(await f.bot.route(f.click()),/already/);
});

test('never opens on a copied button, foreign guild, moved panel, stale form or after pause',async t=>{
  const f=fixture(t); await f.init();
  const modal=await f.bot.route(f.click());
  await assert.rejects(f.bot.route({...f.click(),channel_id:control}));
  await assert.rejects(f.bot.route({...f.click(),guild_id:other}));
  await assert.rejects(f.bot.route({...f.click(),message:{id:other}}));
  f.channels.get(panel).parent_id=other;
  await assert.rejects(f.bot.route(f.click()),/restricted/);
  await assert.rejects(f.bot.route(f.send(modal)),/restricted/);
  await assert.rejects(f.init(),/disable/);
  f.channels.get(panel).parent_id=category;
  await f.init();
  await assert.rejects(f.bot.route(f.send(modal)),/inactive/);
  await f.bot.route(f.cmd('disable'));
  await assert.rejects(f.bot.route(f.click()),/inactive/);
  assert.equal(f.writes.filter(w=>w.method==='POST').length,0);
});

test('moving a room outside the category blocks staff actions, retries, export and pending forms',async t=>{
  const f=fixture(t);await f.init();await f.open();
  const room=f.channels.get(f.posts[1].channel);
  const modal=await f.bot.route(f.action('Close'));
  const writes=f.writes.length;
  room.parent_id=other;
  for(const label of ['Claim','Resolve','Transcript'])await assert.rejects(f.bot.route(f.action(label)),/restricted/);
  await assert.rejects(f.bot.route(f.send(modal,[field('reason','done')],agent,room.id)),/restricted/);
  await assert.rejects(f.bot.tickets.sync(f.bot.tickets.db.get(1)),/restricted/);
  assert.equal(f.writes.length,writes);
  room.parent_id=category;
  room.permission_overwrites.push({type:0,id:outsider,allow:'1024',deny:'0'});
  await assert.rejects(f.bot.route(f.action('Claim')),/privacy/);
});

test('staff claim, stale control, reason, resolve, transcript and reopen with current permissions',async t=>{
  const f=fixture(t);await f.init();await f.open();
  const room=f.channels.get(f.posts[1].channel);
  for(const label of ['Claim','Close','Transcript'])await assert.rejects(f.bot.route(f.action(label,owner)),/support team/);
  const claim=f.action('Claim');
  await f.bot.route(claim);
  await assert.rejects(f.bot.route(claim),/updated/);
  assert.equal(f.bot.tickets.db.get(1).claimed,agent);
  await f.bot.route(f.action('Release'));
  const modal=await f.bot.event('INTERACTION_CREATE',f.action('Resolve'));
  assert.equal(f.callbacks.at(-1),true);
  const confirm=f.send(modal,[field('reason','Patched')],agent,room.id);
  await assert.rejects(f.bot.route({...confirm,member:member(outsider)}),/support team/);
  await f.bot.route(confirm);
  const access=room.permission_overwrites.find(o=>o.id===owner);
  assert.equal(access.deny,'2048');
  assert.equal(f.bot.tickets.db.get(1).state,'resolved');
  const exported=await f.bot.route(f.action('Transcript'));
  const body=await exported.files[0].data.text();
  assert.match(body,/Patched/);
  assert.ok(body.indexOf('Help')<body.indexOf('Fixed'));
  await f.bot.route(f.action('Reopen'));
  assert.equal(access.deny,'0');
  assert.equal(f.bot.tickets.db.count(),1);
});

test('close followed by a new ticket prevents duplicate reopen, manual deletion frees the slot',async t=>{
  const f=fixture(t);await f.init();await f.open();
  const modal=await f.bot.route(f.action('Close'));
  await f.bot.route(f.send(modal,[field('reason','Duplicate')],agent,f.posts[1].channel));
  await f.open();
  await assert.rejects(f.bot.route(f.action('Reopen')),/already/);
  f.bot.event('CHANNEL_DELETE',{guild_id:guild,id:f.posts[2].channel});
  assert.equal(f.bot.tickets.db.count(),0);
  await f.bot.route(f.action('Reopen'));
  assert.equal(f.bot.tickets.db.count(),1);
});

test('failure and recovery never duplicate rooms or silently commit a failed close',async t=>{
  const f=fixture(t);await f.init();f.api.refuse=true;
  await assert.rejects(f.open());assert.equal(f.bot.tickets.db.count(),0);
  f.api.refuse=false;f.api.lost=true;
  await assert.rejects(f.open());
  const pending=f.bot.tickets.db.active(owner);pending.created-=31000;
  await f.bot.tickets.sync(pending);
  const room=f.posts[1].channel;
  f.api.deny=true;
  const modal=await f.bot.route(f.action('Close',agent,pending.id));
  await assert.rejects(f.bot.route(f.send(modal,[field('reason','Closing')],agent,room)));
  assert.equal(f.bot.tickets.db.active(owner).state,'open');
  assert.equal(f.bot.tickets.db.active(owner).dirty,0);
  f.api.deny=false;
  await f.bot.tickets.sync(f.bot.tickets.db.active(owner));
  assert.equal(f.bot.tickets.db.active(owner).dirty,0);
});

test('SQLite migration, ticket delivery retry, restart and replacing a deleted card preserve unrelated settings',async t=>{
  const f=fixture(t,true);
  f.store.change(c=>{c.welcome.template='Welcome {user}';c.presence.interval=560;});
  f.store.create(other,control,'Game',1,Date.now()+20000);
  f.store.enter(other,control,owner,Date.now());
  const before=f.store.config();
  f.store.db.exec('DROP TABLE tickets');
  f.restart();
  assert.deepEqual(f.store.config(),before);
  await f.init(); f.api.noCard=true;
  assert.match(await f.open(),/Retrying/);
  f.restart(); f.api.noCard=false;
  await f.bot.tickets.sync(f.bot.tickets.db.active(owner));
  f.bot.event('MESSAGE_DELETE',{id:f.posts[1].id,guild_id:guild,channel_id:f.posts[1].channel});
  await f.bot.tickets.sync(f.bot.tickets.db.active(owner));
  assert.notEqual(f.posts[2].id,f.posts[1].id);
  const {tickets,...after}=f.store.config();
  assert.equal(tickets.category,category);assert.deepEqual(after,before);
  assert.equal(f.store.get(other).total,1);
  assert.equal(f.bot.tickets.db.count(),1);
});

test('active support does not intercept dashboard, welcome, drafts, giveaways or presence',async t=>{
  const f=fixture(t);
  await f.init(); await f.open();
  const dash=f.store.config().message;
  const click = id=>({...f.click(manager),channel_id:control,message:{id:dash},data:{custom_id:'panel:'+id}});
  assert.match(await f.bot.route(click('tickets')), /1 open/);
  assert.match(await f.bot.route(click('welcome-preview')).then(p=>p.embeds[0].title),/Welcome/);
  await f.bot.route(click('next'));
  assert.equal(f.store.config().presence.index,1);
  const draft={...f.cmd('status'),data:{name:'Prepare announcement',target_id:other,
    resolved:{messages:{[other]:{author:{id:manager},channel_id:control,content:'Steam update'}}}}};
  assert.equal((await f.bot.route(draft)).embeds[0].description,'Steam update');
  f.store.create(other,panel,'Gift',1,Date.now()+60000);
  assert.match(await f.bot.route({...f.click(),data:{custom_id:'enter'},message:{id:other}}),/entered/);
  assert.equal(f.store.get(other).total,1);
  assert.equal(f.bot.tickets.db.count(),1);
  await assert.rejects(f.bot.route({...f.cmd('setup'),data:{name:'setup',options:[{name:'channel',value:panel}]}}),/separate/);
  assert.equal(f.store.config().channel,control);
});

test('invalid or moved categories never fall back to a global channel, including after restart',async t=>{
  const f=fixture(t,true);
  await f.init();
  const modal=await f.bot.route(f.click());
  f.restart();
  f.channels.get(panel).parent_id=null;
  await assert.rejects(f.bot.route(f.send(modal)),/restricted/);
  f.channels.get(panel).parent_id=category;
  f.channels.delete(category);
  await assert.rejects(f.bot.route(f.send(modal)));
  assert.equal(f.writes.length,0);
  assert.equal(f.bot.tickets.db.count(),0);
});

test('transcript output is a private multipart Discord response without leaking credentials',async()=>{
  const calls=[];
  const rest=new Rest('secret',async(url,req)=>{calls.push(req);return new Response(null,{status:204});});
  await rest.respond({id:'1',type:3,data:{custom_id:'tk:export:1:1'},application_id:app,token:'token'},
    async()=>({content:'Private',files:[{filename:'ticket.txt',data:new Blob(['test'])}]}));
  assert.equal(JSON.parse(calls[0].body).data.flags,64);
  assert.ok(calls[1].body instanceof FormData);
  assert.equal(calls[1].headers.Authorization,undefined);
  assert.equal(await calls[1].body.get('files[0]').text(),'test');
});
