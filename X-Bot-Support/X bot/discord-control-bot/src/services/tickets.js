import { randomUUID } from 'node:crypto';
import { check, isId, serial, logError, UserError } from '../common.js';
import { TicketStore } from './ticket-store.js';
import { panel, intake, readIntake, endForm, reason, card, number, transcript } from './ticket-views.js';

const admin = i => (BigInt(i.member.permissions ?? 0) & 8n) !== 0n;
const staff = (i,t) => admin(i) || (t.role && i.member.roles?.includes(t.role));
const VIEW = 1024, SEND = 2048, HISTORY = 65536, FILES = 32768, EMBED = 16384;
const player = locked => ({ type:1, allow:String(VIEW | HISTORY | (locked ? 0 : SEND | FILES)),
  deny:String(locked ? SEND : 0) });
const human = i => isId(i.member.user?.id) && !i.member.user.bot && !i.member.user.system;
export const opensTicketModal = id => /^tk:(open|resolve|close)(:|$)/.test(id);
const boundary = 'Support is restricted to the configured category. Restore the original channel and category, then retry.';

export class Tickets {
  queue = serial();
  next = 0;
  busy = false;
  constructor(store,api) {
    this.store = store;
    this.api = api;
    this.db = new TicketStore(store);
    this.guild = store.guild;
  }

  get config() { return this.store.config().tickets; }
  summary() {
    const c = this.config;
    return c ? `${c.enabled ? 'Live' : 'Paused'} · <#${c.channel}> · ${this.db.count()} open` : 'Set up with /ticket setup';
  }
  status() {
    const c = this.config;
    return [this.summary(), 'Use /ticket setup with the support text channel ID. Its parent category becomes the only allowed category.',
      ...(c ? [`Category ID: ${c.category}\nNew tickets: ${c.staff ? '<@&'+c.staff+'>' : 'Administrators only'}\nUse /ticket disable to pause intake.`] : []),
      ...this.db.overview().filter(t=>t.channel).map(t=>`#${number(t)} · <#${t.channel}>`)].join('\n');
  }

  async fetchChannel(id,type) {
    check(isId(id),'Enter a valid Discord channel ID.');
    const ch = await this.api.send('GET','/channels/'+id);
    check(ch.id === id && ch.guild_id === this.guild && ch.type === type,
      type === 4 ? boundary : 'Use a text channel from this server.');
    return ch;
  }

  // Resolve the allowlist from a live guild text channel, never a modal value.
  async scope(c, ticket) {
    check(c && isId(c.category) && (!ticket || ticket.category === c.category),boundary);
    const ch = await this.fetchChannel(c.channel,0);
    check(ch.parent_id === c.category && c.channel !== this.store.config().channel,boundary);
    await this.fetchChannel(c.category,4);
    if (ticket?.channel) {
      const room = await this.fetchChannel(ticket.channel,0);
      check(room.parent_id === c.category && room.id !== c.channel,boundary);
      const allowed = [ticket.owner,ticket.role,c.bot];
      const rules = room.permission_overwrites ?? [];
      check(rules.some(o=>o.id===this.guild && (BigInt(o.deny)&1024n)) &&
        rules.every(o=>!(BigInt(o.allow)&1024n) || allowed.includes(o.id)),
        'Ticket privacy changed. Restore the private channel permissions before continuing.');
    }
    check(this.config?.key === c.key,boundary);
  }

  async role(id) {
    if (!id) return;
    check(isId(id) && id !== this.guild,'Choose a support role other than @everyone.');
    const roles = await this.api.send('GET',`/guilds/${this.guild}/roles`);
    check(roles.some(r=>r.id===id && !r.managed),'Select an existing, non-managed support role.');
  }

  command(i,action,args) {
    if (action === 'status') return this.status();
    return this.queue(async () => {
      const old = this.config;
      if (action === 'disable') {
        check(old,'No support panel configured.');
        this.store.change(c=>{ c.tickets.enabled = false; });
        try {
          await this.scope(this.config);
          await this.api.edit(old.channel,old.message,panel(false));
        } catch { return 'New tickets paused. The old panel could not be updated. Its button is inactive.'; }
        return 'New tickets paused. Open tickets remain available.';
      }
      check(action === 'setup','Unknown ticket command.');
      const channel = args.channel_id?.trim();
      check(isId(channel),'Enter the numeric ID of your support text channel.');
      check(channel !== this.store.config().channel,'Use a separate public support channel.');
      check(!this.db.byChannel(channel || ''),'Use a support panel channel, not a ticket.');
      const ch = await this.fetchChannel(channel,0);
      check(isId(ch.parent_id),'Move the support channel into a Discord category first. No panel was created.');
      await this.fetchChannel(ch.parent_id,4);
      if (old && (old.category !== ch.parent_id || old.channel !== channel)) {
        check(!old.enabled,'Run /ticket disable before changing the support channel or category.');
        check(old.category === ch.parent_id || !this.db.count(),'Restore the old category and finish open tickets before switching.');
      }
      await this.role(args.staff);
      const c = { channel, category:ch.parent_id, staff:args.staff || null, enabled:true,
        key:randomUUID(), bot:i.application_id, message:old?.channel === channel ? old.message : null };
      check(isId(c.bot),'Invalid Discord application.');
      check((await this.fetchChannel(channel,0)).parent_id === c.category,boundary);
      if (c.message) {
        try { await this.api.edit(channel,c.message,panel(true)); }
        catch(e) { if (e.code !== 10008) throw e; c.message = null; }
      }
      if (!c.message) c.message = (await this.api.post(channel,panel(true),i.id)).id;
      this.store.change(s=>{ s.tickets = c; });
      return `Support ready in <#${channel}>. Locked to category ${c.category}. New tickets: ${c.staff ? '<@&'+c.staff+'>' : 'administrators only'}.`;
    });
  }

  checkPanel(i,key) {
    const c = this.config;
    check(c?.enabled && c.channel === i.channel_id && c.key === key &&
      (i.type === 5 || i.message?.id === c.message),'This support panel is inactive. Use the current Open Ticket button.');
    check(human(i),'Only server members can open tickets.');
    check(i.channel?.parent_id === undefined || i.channel.parent_id === c.category,boundary);
    return c;
  }

  async interact(i) {
    const [,action,id,rev] = i.data.custom_id.split(':');
    if (action === 'open' && i.type === 3) {
      const c = this.checkPanel(i,this.config?.key);
      // Modal responses must meet Discord's initial response deadline.
      // A modal does not create a ticket. Recheck live scope on every submission.
      const existing = this.db.active(i.member.user.id);
      if (existing) return this.existing(existing);
      if (i.channel?.parent_id === undefined) await this.scope(c);
      return intake(c.key);
    }
    if (action === 'submit' && i.type === 5) return this.queue(()=>this.open(i,id));
    if (['resolve','close'].includes(action) && i.type === 3) {
      const t = this.authorize(i,id,rev);
      check(t.state === 'open','This ticket is already closed.');
      await this.scope(this.config,t);
      return endForm(action,t);
    }
    if (action === 'export' && i.type === 3) {
      const t = this.authorize(i,id,rev);
      await this.scope(this.config,t);
      return transcript(this.api,t,()=>this.scope(this.config,t));
    }
    return this.queue(()=>this.update(i,action,id,rev));
  }

  authorize(i,id,rev) {
    const t = this.db.get(id);
    check(t?.channel && t.channel === i.channel_id && t.category === this.config?.category &&
      (i.channel?.parent_id === undefined || i.channel.parent_id === t.category) &&
      (i.type === 5 || i.message?.id === t.message),boundary);
    check(staff(i,t),'Only the support team can use these controls.');
    check(String(t.rev) === rev && !t.dirty,'Ticket updated. Use the latest buttons.');
    return t;
  }

  async existing(t) {
    if (!t.channel) return 'Your ticket is being prepared. Please wait.';
    try { await this.scope(this.config,t); }
    catch(e) {
      if (e.code === 10003) {
        try { await this.fetchChannel(t.channel,0); }
        catch(err) {
          if (err.code === 10003) {
            this.db.forget(t.id);
            return 'Previous ticket was removed. Please click Open Ticket again.';
          }
          throw err;
        }
      }
      throw e;
    }
    return `You already have an open ticket in <#${t.channel}>.`;
  }

  async open(i,key) {
    const c = this.checkPanel(i,key);
    const owner = i.member.user.id;
    const old = this.db.active(owner);
    if (old) return this.existing(old);
    const data = readIntake(i);
    await this.role(c.staff);
    await this.scope(c);
    const t = this.db.create(owner,c,data);
    const overwrites = [
      { id:this.guild,type:0,allow:'0',deny:String(VIEW) },
      { id:owner,...player(false) },
      { id:c.bot,type:1,allow:String(VIEW|SEND|HISTORY|EMBED|FILES),deny:'0' }
    ];
    if (c.staff) overwrites.push({ id:c.staff,type:0,allow:String(VIEW|SEND|HISTORY|FILES),deny:'0' });
    let room;
    try {
      room = await this.api.send('POST',`/guilds/${this.guild}/channels`,{
        type:0, name:'ticket-'+number(t), parent_id:c.category, topic:'Feurio ticket '+t.marker,
        permission_overwrites:overwrites
      });
    } catch(e) {
      if (e.status >= 400 && e.status < 500) this.db.forget(t.id);
      throw e;
    }
    check(isId(room?.id),boundary);
    t.channel = room.id;
    this.db.save(t);
    check(room.parent_id===c.category && room.guild_id===this.guild,boundary);
    try { await this.sync(t); }
    catch(e) {
      if (e instanceof UserError) throw e;
      logError('Ticket delivery',e);
      return `Private ticket <#${t.channel}> created. Retrying the support message. Check bot permissions if it does not appear.`;
    }
    return `Your private ticket is ready in <#${t.channel}>. You can add screenshots there.`;
  }

  async update(i,action,id,rev) {
    const t = this.authorize(i,id,rev);
    const actor = i.member.user.id;
    const end = ['confirm-close','confirm-resolve'].includes(action);
    check(i.type === (end ? 5 : 3),'Invalid ticket action.');
    await this.scope(this.config,t);
    if (action === 'reopen') {
      check(t.state !== 'open','Already open.');
      check(!this.db.active(t.owner),'The player already has an open ticket.');
    } else check(t.state === 'open','This ticket has already ended.');
    if (action === 'claim') {
      check(!t.claimed,'Another staff member already claimed this ticket.');
      t.claimed = actor;
    } else {
      check(!t.claimed || t.claimed===actor || admin(i) || action === 'reopen',
        'The assigned agent or an administrator must do this.');
      if (action === 'release') t.claimed = null;
      else if (end || action === 'reopen') {
        t.reason = end ? reason(i) : null;
        t.state = end ? (action==='confirm-resolve' ? 'resolved' : 'closed') : 'open';
        if (!end) t.claimed = null;
        t.actor = actor;
        // If Discord times out, repair to the last committed access state.
        const prior = this.db.get(t.id);
        this.db.save({ ...prior, repairAccess:true });
        try { await this.access(t); }
        catch (e) {
          if (e.status >= 400 && e.status < 500) this.db.save(prior,false);
          if (e.status === 403) throw new UserError('Ticket unchanged. Allow Manage Permissions (Manage Roles) for the bot in this channel.');
          throw e;
        }
      } else check(false,'Unknown ticket action.');
    }
    t.rev++;
    this.db.save(t);
    await this.sync(t);
    return end ? 'Ticket '+t.state+'. The player can read the channel.' : 'Ticket updated.';
  }

  access(t) {
    return this.api.send('PUT',`/channels/${t.channel}/permissions/${t.owner}`, player(t.state!=='open'));
  }

  async sync(t) {
    const c = this.config;
    // Recover the original channel after a lost create response. Never POST a second channel.
    if (!t.channel) {
      if (Date.now()-t.created < 30000) return;
      await this.scope(c,t);
      const list = await this.api.send('GET',`/guilds/${this.guild}/channels`);
      const room = list.find(ch=>ch.topic === 'Feurio ticket '+t.marker && ch.type===0 &&
        ch.permission_overwrites?.some(o=>o.id===this.guild && (BigInt(o.deny)&1024n)) &&
        ch.permission_overwrites.some(o=>o.id===t.owner && o.type===1));
      if (!room) return this.db.forget(t.id);
      t.channel = room.id;
      this.db.save(t);
    }
    await this.scope(c,t);
    if (t.repairAccess) {
      await this.access(t);
      t.repairAccess = false;
    }
    const payload = card(t);
    if (t.message) {
      try { await this.api.edit(t.channel,t.message,payload); }
      catch(e) { if (e.code !== 10008) throw e; t.message = null; }
    }
    if (!t.message) {
      payload.allowed_mentions = { parse:[], roles:t.role ? [t.role] : [], users:[t.owner] };
      const msg = await this.api.post(t.channel,payload,'tk'+t.marker.slice(0,18)+'-'+t.rev);
      t.message = msg.id;
    }
    this.db.save(t,false);
  }

  removed(type,channel,ids) {
    if (type==='CHANNEL_DELETE') {
      const c = this.config;
      if (c && (ids.includes(c.channel) || ids.includes(c.category))) {
        this.store.change(s=>{ s.tickets.enabled = false; });
      }
      const t = this.db.byChannel(ids[0]);
      if (t) this.db.forget(t.id);
    } else {
      const c = this.config;
      if (c && ids.includes(c.message)) this.store.change(s=>{ s.tickets.enabled = false; });
      if (!isId(channel)) return;
      const t = this.db.byChannel(channel);
      if (t?.message && ids.includes(t.message)) {
        t.message = null;
        t.rev++;
        this.db.save(t);
      }
    }
  }

  tick(now) {
    if (this.busy || now < this.next) return;
    this.next = now+30000;
    this.busy = true;
    this.queue(async()=>{
      for (const {id} of this.db.pending()) {
        const t = this.db.get(id);
        if (!t) continue;
        try { await this.sync(t); }
        catch(e) { logError('Ticket retry',e); }
      }
    }).catch(e=>logError('Ticket recovery',e)).finally(()=>{ this.busy = false; });
  }
}
