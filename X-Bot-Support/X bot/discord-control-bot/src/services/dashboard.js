import { row, button, channels, check, serial, logError } from '../common.js';
import { types } from './presence.js';
import { textChannel } from '../discord/access.js';
import { randomUUID } from 'node:crypto';

export class Dashboard {
  queue = serial();
  last = '';
  verified = 0;
  retry = 0;
  constructor(store, api, presence, welcome, tickets) {
    Object.assign(this, { store, api, presence, welcome, tickets });
  }

  render(c) {
    const p = c.presence;
    const a = this.presence.sent;
    const welcome = this.welcome.controls(c.welcome);
    const fields = [
      { name: 'Bot', value: this.presence.gateway.online ? '🟢 Online' : 'Disconnected', inline: true },
      { name: 'Mode', value: p.mode === 'auto' ? `Auto · ${p.interval}s` : 'Pinned', inline: true },
      { name: 'Giveaways', value: String(this.store.active().length), inline: true },
      { name: 'Current activity', value: a ? `${types[a.type]} ${a.name}` : 'Waiting for server data' },
      { name: 'Default announcements', value: c.target ? `<#${c.target}>` : 'Choose a channel below' },
      { name: 'Support tickets', value: this.tickets?.summary() ?? 'Not configured' },
      welcome.field
    ];
    return { embeds: [{ title: 'Server control', color: 0x4972ed, fields,
      footer: { text: 'Manage Server required  •  /presence list  •  /giveaway start' } }],
      components: [
        row(button('panel:next','Next activity'), button('panel:pin','Pin current'),
          button('panel:resume','Resume auto',1), button('panel:list','Activities')),
        channels('panel:target','Set default announcement channel'),
        row(button('panel:announce','Draft instructions',1), button('panel:giveaways','Giveaways'),
          button('panel:tickets','Support tickets',1), button('panel:refresh','Refresh')),
        ...welcome.rows
      ] };
  }

  setup(channel) {
    return this.queue(async () => {
      check(channel !== this.store.config().tickets?.channel && !this.tickets?.db.byChannel(channel || ''),
        'Keep the management dashboard separate from the public support panel and tickets.');
      await textChannel(this.api, this.store.guild, channel);
      await this.sync(channel, true);
      return `Dashboard ready in <#${channel}>.`;
    });
  }

  refresh(force = false) {
    return this.queue(async () => {
      const { channel } = this.store.config();
      if (channel && (force || Date.now() >= this.retry)) {
        try { await this.sync(channel, force); }
        catch (err) {
          this.retry = Date.now() + 60000;
          throw err;
        }
      }
    });
  }

  async sync(channel, force) {
    const c = this.store.config();
    const payload = this.render(c);
    const signature = JSON.stringify(payload);
    let id = c.channel === channel && c.message;
    if (!force && id && signature === this.last && Date.now() - this.verified < 300000) return;
    if (id) {
      try { await this.api.edit(channel, id, payload); }
      catch (err) {
        if (err.code !== 10008) throw err;
        id = null;
      }
    }
    if (!id) {
      // Persist a nonce before sending to deduplicate retries following a lost response.
      const nonce = c.pending?.channel === channel ? c.pending.nonce : randomUUID().slice(0, 24);
      this.store.change(s => { s.pending = { channel, nonce }; });
      const msg = await this.api.post(channel, payload, nonce);
      this.store.change(s => {
        if (s.message && s.channel !== channel) s.retired.push([s.channel, s.message]);
        s.channel = channel;
        if (s.target === channel) s.target = null;
        s.message = msg.id;
        delete s.pending;
      });
    }
    this.last = signature;
    this.verified = Date.now();
    this.retry = 0;
    for (const [old, message] of this.store.config().retired) {
      try { await this.api.send('DELETE', `/channels/${old}/messages/${message}`); }
      catch (err) {
        if (![10003, 10008].includes(err.code)) {
          logError('Old dashboard cleanup', err);
          continue;
        }
      }
      this.store.change(s => { s.retired = s.retired.filter(pair => pair[1] !== message); });
    }
  }

  async action(i, action) {
    const c = this.store.config();
    check(i.message.id === c.message, 'This panel is obsolete. Use the current dashboard.');
    if (action.startsWith('welcome-')) return this.welcome.action(i, action, c);
    if (action === 'target') {
      const id = i.data.values[0];
      check(id !== c.channel, 'Choose a destination outside the control channel.');
      await textChannel(this.api, this.store.guild, id);
      this.store.change(s => { s.target = id; });
      return `Default set to <#${id}>.`;
    }
    if (action === 'announce') return 'Post your draft and files here. Right-click or long-press the message → Apps → Prepare announcement. Review the private preview and confirm.';
    if (action === 'tickets') return this.tickets.status();
    if (action === 'giveaways') {
      const all = this.store.active();
      return ['Start with /giveaway start. Use the message ID to end, cancel or reroll.',
        ...all.slice(0, 10).map(g => `${g.id} · <#${g.channel}> · ${g.prize.slice(0, 70)} · <t:${Math.floor(g.deadline/1000)}:R>`),
        `${all.length} active`].join('\n');
    }
    if (action === 'refresh') {
      await this.refresh(true);
      return 'Dashboard refreshed.';
    }
    return this.presence.manage(action, { slot: c.presence.index + 1 });
  }
}
