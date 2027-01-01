import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/storage.js';
import { Bot } from '../src/bot.js';
import { ApiError, multipart } from '../src/discord/rest.js';
import { duration } from '../src/services/giveaways.js';
import { publication, download } from '../src/services/announcements.js';
import { permissions } from '../src/discord/access.js';

const guild = '100000000000000001', control = '100000000000000002', target = '100000000000000003';
const user = '100000000000000004', role = '100000000000000005', msg = '100000000000000006';
const member = { permissions: '32', user: { id: user } };
const base = { id: msg, guild_id: guild, channel_id: control, member, type: 2 };
const click = (custom_id, values) => ({ ...base, type: 3, data: { custom_id, values }, message: { id: msg } });
const setup = { ...base, data: { name: 'setup', options: [{ name: 'channel', value: control }] } };
function fixture(t) {
  const store = new Store(':memory:', guild);
  t.after(() => store.close());
  const calls = [];
  const api = {
    async send(...args) {
      calls.push(args);
      return { type: 0, guild_id: guild };
    },
    async post(...args) { calls.push(['post',...args]); return { id: msg }; },
    async edit(...args) { calls.push(['edit',...args]); }
  };
  const gateway = { online: true, send(...args) { calls.push(args); return true; } };
  const bot = new Bot(store,api,gateway);
  return { store, api, calls, bot };
}

test('manager and administrator allowed, ordinary members and wrong guild denied', async t => {
  const { bot, calls } = fixture(t);
  for (const i of [setup,click('panel:next'),click('draft:x:0:publish')]) {
    assert.match(await bot.handle({ ...i, member: { permissions: '0' } }), /Manage Server/);
  }
  assert.match(await bot.handle({ ...setup, guild_id: target }), /different server/);
  assert.equal(calls.length, 0);
  assert.match(await bot.route({ ...setup, member: { permissions: '8' } }), /ready/);
  assert.match(await bot.handle({ ...click('panel:list'), channel_id: target }), /control channel/);
  assert.match(await bot.handle({ ...click('panel:next'), message: { id: user } }), /obsolete/);
});

test('setup is serialized, refresh edits in place, 403 never duplicates, deleted panel is recreated', async t => {
  const { bot, api, calls, store } = fixture(t);
  await Promise.all([bot.route(setup), bot.route(setup)]);
  const posts = () => calls.filter(x => x[0] === 'post').length;
  assert.equal(posts(), 1);
  await bot.route(click('panel:target',[target]));
  assert.equal(store.config().target,target);
  api.edit = async () => { throw new ApiError(403,50013); };
  await assert.rejects(bot.panel.refresh(true));
  assert.equal(posts(),1);
  api.edit = async () => { throw new ApiError(404,10008); };
  await bot.panel.refresh(true);
  assert.equal(posts(),2);
  await bot.panel.setup(target);
  assert.equal(store.config().channel,target);
  assert.equal(store.config().target,null,'new control channel cannot remain an announcement target');
  assert.ok(calls.some(x => x[0] === 'DELETE'));
});

test('cache count, rate limiting, rotation, pin, remove and resume', t => {
  const { bot: { presence: p }, calls, store } = fixture(t);
  p.event('GUILD_CREATE',{ id: guild, member_count: 10 });
  p.tick(0);
  p.event('GUILD_MEMBER_ADD',{ guild_id: guild });
  p.event('GUILD_MEMBER_REMOVE',{ guild_id: 'other' });
  p.tick(5000);
  assert.equal(calls.length,1);
  p.tick(6000);
  assert.equal(p.sent.name,'11 members');
  p.manage('interval',{ seconds: 15 },6000);
  p.tick(21000);
  assert.equal(p.sent.type,0);
  p.manage('add',{ type: 2, text: 'Bangla' },21000);
  p.manage('add',{ type: 5, text: 'Events' },21000);
  p.manage('pin',{ slot: 4 },21000);
  p.tick(90000);
  assert.equal(p.sent.type,5);
  p.manage('remove',{ slot: 2 },90000);
  assert.equal(store.config().presence.index,2);
  p.manage('resume',{},90000);
  p.tick(105000);
  assert.equal(p.sent.type,3);
  p.manage('switch',{ slot: 2 },105000);
  p.tick(111000);
  assert.equal(p.sent.type,2);
  assert.throws(() => p.manage('interval',{ seconds: 3 }));
  assert.throws(() => p.manage('remove',{ slot: 99 }));
});

test('exact raw content and restricted mentions', () => {
  const content = '  **শুভেচ্ছা** 🎉\n\n<:star:100000000000000009> <@123> @everyone  ';
  assert.equal(publication({ content }).content,content);
  assert.deepEqual(publication({ content }).allowed_mentions.parse,[]);
  const selected = publication({ content, ping: role });
  assert.equal(selected.content,'<@&' + role + '>\n' + content);
  assert.deepEqual(selected.allowed_mentions,{ parse: [], roles: [role], replied_user: false });
  assert.equal(publication({ content, ping: 'everyone' }).content,content);
  assert.deepEqual(publication({ content, ping: 'everyone' }).allowed_mentions.parse,['everyone']);
  assert.throws(() => publication({ content: '@here', ping: 'everyone' }));
  assert.throws(() => publication({ content: 'x'.repeat(2000), ping: role }));
});

const file = { url: 'https://cdn.discordapp.com/attachments/a/b/photo.png?sig=demo',
  filename: 'SPOILER_photo.png', description: 'Alt text', size: 3, content_type: 'image/png' };
test('private context selection, versioned confirmation, byte-exact attachment and duplicate publish guard', async t => {
  const { bot, calls, store } = fixture(t);
  store.change(c => { c.channel = control; });
  const bytes = Uint8Array.of(0,1,255);
  bot.drafts.request = async () => new Response(bytes);
  const content = '  ✨\n\n<a:spin:100000000000000001>  ';
  const selected = { id: msg, channel_id: control, author: member.user, content, attachments: [file] };
  const i = { ...base, data: { name: 'Prepare announcement', target_id: msg,
    resolved: { messages: { [msg]: selected } } } };
  assert.match(await bot.handle({ ...i, member: { ...member, user: { id: role } } }),/own message/);
  const preview = await bot.route(i);
  assert.equal(preview.embeds[0].description,content);
  await bot.route(click('draft:' + msg + ':0:channel',[target]));
  await assert.rejects(bot.route(click('draft:' + msg + ':0:publish')),/changed/);
  assert.equal(calls.length,0);
  const publish = click('draft:' + msg + ':1:publish');
  const results = await Promise.allSettled([bot.route(publish), bot.route(publish)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length,1);
  const posts = calls.filter(x => x[0] === 'post');
  assert.equal(posts.length,1);
  const [,dest,payload,,files] = posts[0];
  assert.equal(dest,target);
  assert.equal(payload.content,content);
  const body = multipart(payload,files);
  assert.deepEqual(new Uint8Array(await body.get('files[0]').arrayBuffer()), bytes);
  assert.equal(body.get('files[0]').name,file.filename);
  assert.equal(JSON.parse(body.get('payload_json')).attachments[0].description,'Alt text');
});

test('untrusted, excessive and truncated files fail closed', async () => {
  await assert.rejects(download([{ ...file, url: 'https://example.org' }]), /original Discord/);
  await assert.rejects(download([{ ...file, size: 1e8 }]), /20 MiB/);
  await assert.rejects(download([file], async () => new Response('x')), /Incomplete/);
});

test('channel permissions honor role then member overrides', () => {
  const channel = { guild_id: guild, permission_overwrites: [
    { id: guild, type: 0, deny: '131072', allow: '0' },
    { id: role, type: 0, deny: '0', allow: '131072' },
    { id: user, type: 1, deny: '131072', allow: '0' }
  ] };
  const roles = [{ id: guild, permissions: '131072' }];
  const bot = { roles: [role], user: { id: user } };
  assert.equal(permissions(channel,roles,bot),0n);
  channel.permission_overwrites.pop();
  assert.equal(permissions(channel,roles,bot),131072n);
});

test('duration parsing enforces limits', () => {
  assert.equal(duration('2h'),7200000);
  for (const bad of ['9s','1h30m','-1m','366d','']) assert.throws(() => duration(bad));
});

test('public entries are unique, deadline is strict, rerolls never repeat and cancellation is terminal', async t => {
  const { store, bot } = fixture(t);
  store.create(msg,control,'Gift',2,Date.now()+60000);
  const entrant = { ...click('enter'), member: { user: { id: user }, permissions: '0' } };
  assert.match(await bot.route(entrant), /Good luck/);
  assert.match(await bot.route(entrant), /already/);
  assert.throws(() => store.enter(msg,control,'late',store.get(msg).deadline));
  for (const id of ['a','b','c']) store.enter(msg,control,id,0);
  const one = store.finish(msg,'end');
  const two = store.finish(msg,'reroll');
  assert.equal(new Set([...one,...two]).size,4);
  assert.throws(() => store.finish(msg,'reroll'));
  assert.deepEqual(store.get(msg).winners,two);
  store.create('other',control,'Gift',1,1000);
  store.finish('other','cancel');
  assert.throws(() => store.finish('other','end'));
  assert.throws(() => store.finish('other','reroll'));
  assert.equal(store.get('other').total,0);
});

test('restart preserves config, ends overdue giveaway once, retries unsynced result without redrawing', async t => {
  const dir = mkdtempSync(join(tmpdir(),'control-test-'));
  const path = join(dir,'bot.sqlite');
  let store = new Store(path,guild);
  t.after(() => { store.close(); rmSync(dir,{ recursive:true, force:true }); });
  store.change(c => { c.channel = control; c.presence.mode = 'pinned'; });
  store.create(msg,target,'Gift',1,100);
  store.enter(msg,target,user,80);
  store.close();
  store = new Store(path,guild);
  assert.equal(store.config().channel,control);
  assert.equal(store.config().presence.mode,'pinned');
  const api = { edit: async () => { throw new ApiError(503); } };
  await new Bot(store,api,{}).giveaways.tick(101);
  assert.equal(store.pending().length,1);
  const result = store.get(msg);
  assert.deepEqual(result.winners,[user]);
  store.close();
  store = new Store(path,guild);
  let edits = 0;
  api.edit = async (_,id,payload) => {
    assert.equal(id,msg);
    assert.deepEqual(payload.components,[]);
    edits++;
  };
  const service = new Bot(store,api,{}).giveaways;
  await service.tick(110);
  await service.tick(120);
  assert.equal(edits,1);
  assert.equal(store.pending().length,0);
  assert.equal(store.get(msg).revision,result.revision);
});

test('slash start uses the configured default, publishes a countdown, and can end early', async t => {
  const { bot, calls, store } = fixture(t);
  store.change(c => { c.channel = control; c.target = target; });
  const run = (name,args) => bot.route({ ...base, data: { name: 'giveaway', options: [
    { name, options: Object.entries(args).map(([name,value]) => ({name,value})) }
  ] } });
  await run('start',{ prize:'Key', duration:'5m', winners:1 });
  assert.equal(store.get(msg).channel,target);
  const card = calls.at(-1)[3];
  assert.match(card.embeds[0].fields.at(-1).value, /:R>/);
  assert.equal(card.components[0].components[0].custom_id,'enter');
  assert.equal(bot.panel.render(store.config()).embeds[0].fields[2].value,'1');
  await bot.route({ ...click('enter'),channel_id:target });
  await run('end',{id:msg});
  assert.deepEqual(store.get(msg).winners,[user]);
  assert.equal(store.active().length,0);
  assert.deepEqual(calls.at(-1)[3].components,[]);
});

test('role and everyone delivery require permission in the destination, independent of the manager', async t => {
  const { bot, calls, store, api } = fixture(t);
  store.change(c => { c.channel = control; });
  const draft = { id:msg, channel:control, target, content:'News', files:[], until:Date.now()+60000, ping:'everyone' };
  let bits = '0';
  api.send = async (_,path) => {
    if (path.endsWith('/roles')) return [{id:guild,permissions:bits},{id:role,mentionable:true}];
    if (path.includes('/members/')) return {roles:[],user:{id:msg}};
    return {type:5,guild_id:guild};
  };
  await assert.rejects(bot.drafts.publish(draft,msg),/cannot mention/);
  assert.equal(calls.length,0);
  await bot.drafts.publish({...draft,ping:role},msg);
  assert.deepEqual(calls[0][2].allowed_mentions.roles,[role]);
  bits = '131072';
  await bot.drafts.publish(draft,msg);
  assert.equal(calls[1][2].content,'@everyone\nNews');
  assert.deepEqual(calls[1][2].allowed_mentions.parse,['everyone']);
});
