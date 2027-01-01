import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from '../src/bot.js';
import { Store } from '../src/storage.js';
import { Rest, ApiError } from '../src/discord/rest.js';

const guild = '110000000000000001', channel = '110000000000000002', panel = '110000000000000003';
const user = { id: '110000000000000004', username: 'Nova' };
const interaction = {
  id: '110000000000000005', application_id: '110000000000000006', token: 'test',
  guild_id: guild, channel_id: channel, member: { permissions: '32', user }
};
const click = (action, value) => ({
  ...interaction, type: 3, message: { id: panel },
  data: { custom_id: 'panel:welcome-' + action, values: [value] }
});
const submit = value => ({
  ...interaction, type: 5, data: {
    custom_id: 'welcome-save:' + panel,
    components: [{ type: 18, component: { type: 4, custom_id: 'template', value } }]
  }
});
const member = (overrides = {}) => ({
  guild_id: guild, user, joined_at: new Date().toISOString(), ...overrides
});

function fixture(t, transport) {
  const store = new Store(':memory:', guild);
  t.after(() => store.close());
  store.change(c => { c.channel = channel; c.message = panel; });
  const requests = [];
  const api = transport ?? {
    async send(...args) { requests.push(args); return { id: 'dm' }; },
    async post(...args) { requests.push(args); }
  };
  const bot = new Bot(store, api, { online: true });
  bot.event('GUILD_CREATE', { id: guild, name: 'Studio', member_count: 41 });
  return { bot, requests, store, api };
}

test('new member gets one clean DM with the updated count and suppressed mentions', async t => {
  const { bot, requests } = fixture(t);
  const person = member();
  await Promise.all([bot.event('GUILD_MEMBER_ADD',person), bot.event('GUILD_MEMBER_ADD',person)]);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[0],['POST','/users/@me/channels',{ recipient_id: user.id }]);
  const [destination,payload,nonce] = requests[1];
  assert.equal(destination,'dm');
  assert.equal(nonce.length,24);
  assert.deepEqual(payload.allowed_mentions.parse,[]);
  assert.match(payload.embeds[0].title,/Studio/);
  assert.ok(payload.embeds[0].description.includes(`<@${user.id}>`));
  assert.match(payload.embeds[0].footer.text,/42 members/);
  assert.equal(bot.presence.members,42);
  bot.event('GUILD_MEMBER_REMOVE',person);
  await bot.event('GUILD_MEMBER_ADD',{...person,joined_at:new Date(Date.parse(person.joined_at)+1).toISOString()});
  assert.equal(requests.length,4);
  assert.notEqual(requests[3][2],nonce);
});

test('foreign guilds, old joins, bots and disabled welcomes never open DMs', async t => {
  const { bot, requests, store } = fixture(t);
  await bot.event('GUILD_MEMBER_ADD',member({guild_id:'other'}));
  await bot.event('GUILD_MEMBER_ADD',member({joined_at:'2001-01-01T00:00:00.000Z'}));
  await bot.event('GUILD_MEMBER_ADD',member({user:{id:'bot',bot:true}}));
  await bot.route(click('off'));
  await bot.event('GUILD_MEMBER_ADD',member());
  assert.equal(requests.length,0);
  assert.equal(bot.presence.members,43);
  assert.equal(store.config().welcome.enabled,false);
  await bot.route(click('on'));
  assert.equal(store.config().welcome.enabled,true);
});

test('dashboard fits five rows and previews every built-in style privately', async t => {
  const { bot, requests, store } = fixture(t);
  const view = bot.panel.render(store.config());
  assert.equal(view.components.length,5);
  assert.deepEqual(view.components[3].components[0].options.map(o => o.value),['clean','minimal','hype']);
  assert.match(view.embeds[0].fields.at(-1).value,/On.*Clean embed/);
  await bot.route(click('style','minimal'));
  assert.match((await bot.route(click('preview'))).content,/Nova.*Studio/);
  await bot.route(click('style','hype'));
  assert.match((await bot.route(click('preview'))).embeds[0].title,/You’re in/);
  await bot.route(click('style','clean'));
  assert.match((await bot.route(click('preview'))).embeds[0].title,/Welcome/);
  await assert.rejects(bot.route(click('style','unknown')),/available/);
  assert.equal(requests.length,0);
});

test('custom multiline template expands all tokens once and survives style changes and server rename', async t => {
  const { bot, requests, store } = fixture(t);
  const template = 'সুস্বাগতম 👋 {user} · {username}\n\n{server} — {member_count} members\n{username} @everyone';
  await bot.route(click('off'));
  await bot.route(submit(template));
  assert.equal(store.config().welcome.enabled,false);
  await bot.route(click('style','clean'));
  await bot.route(click('style','custom'));
  await bot.route(click('on'));
  bot.event('GUILD_UPDATE',{id:guild,name:'The {user} Club'});
  await bot.event('GUILD_MEMBER_ADD',member());
  assert.equal(requests[1][1].content,`সুস্বাগতম 👋 <@${user.id}> · Nova\n\nThe {user} Club — 42 members\nNova @everyone`);
  assert.deepEqual(requests[1][1].allowed_mentions.parse,[]);
  assert.equal((await bot.route(click('edit'))).components[0].component.value,template);
  for (const bad of ['  \n  ','x'.repeat(2001),'{server}'.repeat(12)]) {
    await assert.rejects(bot.route(submit(bad)));
  }
  assert.equal(store.config().welcome.template,template);
});

test('modal opens as the initial callback, denials are ephemeral, submit rechecks channel, panel and permission', async t => {
  const frames = [];
  const rest = new Rest('test',async (_,opts) => {
    frames.push(JSON.parse(opts.body));
    return new Response(null,{status:204});
  });
  const { bot,store } = fixture(t,rest);
  const invoke = i => bot.event('INTERACTION_CREATE',i);
  const denied = { ...interaction.member, permissions:'0' };
  await invoke({...click('edit'),member:denied});
  assert.equal(frames[0].type,4);
  assert.equal(frames[0].data.flags,64);
  await invoke(click('edit'));
  assert.equal(frames[1].type,9);
  assert.equal(frames[1].data.custom_id,submit('x').data.custom_id);
  assert.equal(frames[1].data.components[0].component.style,2);
  await invoke({...submit('x'),member:denied});
  assert.deepEqual(frames[2],{type:5,data:{flags:64}});
  assert.match(frames[3].content,/Manage Server/);
  await assert.rejects(bot.route({...submit('x'),channel_id:'other'}),/control channel/);
  await assert.rejects(bot.route({...click('off'),member:denied}),/Manage Server/);
  assert.equal(store.config().welcome.template,'');
  await invoke({...submit('Hi {user}'),member:{...interaction.member,permissions:'8'}});
  assert.equal(store.config().welcome.template,'Hi {user}');
  store.change(c => { c.message = 'new-panel'; });
  await assert.rejects(bot.route(submit('stale')),/dashboard has changed/);
});

test('privacy errors during either request and transient outages do not prevent the next welcome', async t => {
  const { bot,api,requests } = fixture(t);
  const { send,post } = api;
  const logs = [];
  for (const method of ['info','error']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const closed = async () => { throw new ApiError(403,50007); };
  const run = id => bot.event('GUILD_MEMBER_ADD',member({user:{...user,id}}));
  api.send = closed;
  await run('a');
  api.send = send;
  api.post = closed;
  await run('b');
  api.post = async () => { throw new ApiError(503); };
  await run('c');
  api.post = post;
  await run('d');
  assert.equal(logs.filter(line => line.includes('skipped')).length,2);
  assert.match(logs.at(-1),/503/);
  assert.ok(logs.every(line => !line.includes(user.username)));
  assert.equal(requests.at(-1)[0],'dm');
  assert.equal(bot.presence.members,45);
});

test('pre-welcome SQLite config reads defaults and preserves all original state after restart', t => {
  const dir = mkdtempSync(join(tmpdir(),'welcome-'));
  const path = join(dir,'state.sqlite');
  let store = new Store(path,guild);
  t.after(() => { store.close(); rmSync(dir,{ recursive:true, force:true }); });
  store.change(c => { delete c.welcome; c.channel = channel; c.presence.mode = 'pinned'; });
  store.create(panel,channel,'Gift',1,Date.now()+60000);
  store.close();
  store = new Store(path,guild);
  assert.deepEqual(store.config().welcome,{enabled:true,style:'clean',template:''});
  store.change(c => { c.welcome = {enabled:false,style:'custom',template:'Hello {user}'}; });
  store.close();
  store = new Store(path,guild);
  assert.deepEqual(store.config().welcome,{enabled:false,style:'custom',template:'Hello {user}'});
  assert.equal(store.config().channel,channel);
  assert.equal(store.config().presence.mode,'pinned');
  assert.equal(store.get(panel).prize,'Gift');
});
