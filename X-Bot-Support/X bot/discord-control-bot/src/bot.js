import { check, UserError, logError } from './common.js';
import { commands, values } from './commands.js';
import { canManage } from './discord/access.js';
import { Presence } from './services/presence.js';
import { Dashboard } from './services/dashboard.js';
import { Welcome } from './services/welcome.js';
import { Giveaways } from './services/giveaways.js';
import { Drafts } from './services/announcements.js';
import { Tickets, opensTicketModal } from './services/tickets.js';

export class Bot {
  ready = false;
  nextRegister = Infinity;
  nextSync = 0;
  nextPanel = 0;
  syncing = false;
  refreshing = false;

  constructor(store, api, gateway) {
    Object.assign(this, { store, api, gateway });
    this.presence = new Presence(store, gateway);
    this.welcome = new Welcome(store, api, this.presence);
    this.tickets = new Tickets(store, api);
    this.panel = new Dashboard(store, api, this.presence, this.welcome, this.tickets);
    this.giveaways = new Giveaways(store, api);
    this.drafts = new Drafts(store, api);
  }

  async register() {
    this.nextRegister = Infinity;
    try {
      await this.api.send('PUT', `/applications/${this.app}/guilds/${this.store.guild}/commands`, commands);
      console.info('Server commands registered.');
    } catch (e) {
      this.nextRegister = Date.now() + 60000;
      logError('Command registration (check GUILD_ID and installation)', e);
    }
  }

  async route(i) {
    check(i.guild_id === this.store.guild && i.member, 'This bot is configured for a different server.');
    const data = i.data;
    if (i.type === 3 && data.custom_id === 'enter') return this.giveaways.enter(i);
    if ([3,5].includes(i.type) && data.custom_id?.startsWith('tk:')) return this.tickets.interact(i);
    check(canManage(i), 'You need Manage Server or Administrator to use this control.');
    if (i.type === 2 && data.name === 'setup') {
      return this.tickets.queue(()=>this.panel.setup(values(data.options).channel));
    }
    const c = this.store.config();
    check(c.channel && i.channel_id === c.channel, c.channel
      ? `Use the control channel <#${c.channel}>.` : 'Run /setup first.');
    if (i.type === 5 && data.custom_id.startsWith('welcome-save:')) {
      check(c.message && data.custom_id === `welcome-save:${c.message}`,
        'This dashboard has changed. Reopen the template editor.');
      return this.welcome.action(i, 'welcome-save', c);
    }
    if (i.type === 3) {
      const [group, action] = data.custom_id.split(':');
      if (group === 'draft') return this.drafts.action(i);
      if (group === 'panel') return this.panel.action(i, action);
    }
    if (i.type === 2) {
      if (data.name === 'Prepare announcement') return this.drafts.prepare(i);
      const sub = data.options?.[0];
      if (data.name === 'ticket') return this.tickets.command(i, sub.name, values(sub.options));
      if (data.name === 'presence') return this.presence.manage(sub.name, values(sub.options));
      if (data.name === 'giveaway') return this.giveaways.command(i, sub.name, values(sub.options));
    }
    throw new UserError('Unknown command. Reopen the current dashboard.');
  }

  async handle(i) {
    try {
      return await this.route(i);
    } catch (err) {
      if (err instanceof UserError) return err.message;
      logError('Interaction', err);
      if (err.status === 403) return 'The bot is missing permission. Check the selected channel and its overrides.';
      if (err.status === 404) return 'The selected channel, role or message is unavailable.';
      if ([400,413].includes(err.status)) return 'Discord rejected the message. Check message length, file size and bot permissions.';
      return 'Could not confirm the operation. Check the destination and saved state before retrying.';
    }
  }

  event(t, d) {
    const join = t === 'GUILD_MEMBER_ADD' && d.guild_id === this.store.guild;
    if (join && !this.welcome.newJoin(d)) return;
    this.presence.event(t, d);
    if (join) return this.welcome.deliver(d);
    if ((t === 'GUILD_CREATE' || t === 'GUILD_UPDATE') && d.id === this.store.guild && d.name) {
      this.welcome.server = d.name;
    }
    if (t === 'READY') {
      this.app = d.application.id;
      this.ready = false;
      this.nextRegister = 0;
      this.panel.verified = 0;
      if (!d.guilds.some(g => g.id === this.store.guild)) console.warn('Configured guild missing. Check installation and GUILD_ID.');
    }
    if (t === 'GUILD_CREATE' && d.id === this.store.guild) {
      this.ready = true;
      this.nextSync = this.nextPanel = 0;
      console.info('Configured guild available.');
    }
    if (t === 'GUILD_DELETE' && d.id === this.store.guild) this.ready = false;
    if (t === 'INTERACTION_CREATE' && [2,3,5].includes(d.type)) {
      const openModal = d.type === 3 && (d.data.custom_id === 'panel:welcome-edit' || opensTicketModal(d.data.custom_id));
      return this.api.respond(d, () => this.handle(d), openModal);
    }
    if (d.guild_id !== this.store.guild) return;
    if (t === 'MESSAGE_DELETE' || t === 'MESSAGE_DELETE_BULK' || t === 'CHANNEL_DELETE') {
      const removed = d.ids ?? [d.id];
      this.tickets.removed(t, d.channel_id, removed);
      const c = this.store.config();
      if (removed.includes(c.message)) this.panel.verified = 0;
      if (t === 'CHANNEL_DELETE') this.store.change(s => {
        if (s.channel === d.id) s.channel = s.message = null;
        if (s.target === d.id) s.target = null;
      });
      for (const g of this.store.active()) {
        if (removed.includes(g.id) || (t === 'CHANNEL_DELETE' && g.channel === d.id)) {
          this.store.finish(g.id, 'cancel');
          this.store.mark(g.id, this.store.get(g.id).revision);
        }
      }
    }
  }

  tick(now = Date.now()) {
    this.drafts.sweep();
    if (!this.gateway.online) return;
    if (now >= this.nextRegister) void this.register();
    if (!this.ready) return;
    this.presence.tick(now);
    this.tickets.tick(now);
    if (!this.syncing && now >= this.nextSync) {
      this.syncing = true;
      this.nextSync = now + 5000;
      this.giveaways.tick(now).catch(e => logError('Giveaway scheduler',e))
        .finally(() => { this.syncing = false; });
    }
    if (!this.refreshing && now >= this.nextPanel) {
      this.refreshing = true;
      this.nextPanel = now + 3000;
      this.panel.refresh().catch(e => logError('Dashboard',e))
        .finally(() => { this.refreshing = false; });
    }
  }
}
