import { check, button, row, logError } from '../common.js';
import { textChannel } from '../discord/access.js';

export function duration(value) {
  const match = /^(\d{1,8})(s|m|h|d)$/i.exec(value.trim());
  const seconds = match && Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2].toLowerCase()];
  check(seconds >= 10 && seconds <= 365 * 86400, 'Use a single duration from 10s to 365d, e.g. 30m, 6h or 7d.');
  return seconds * 1000;
}

export function card(g) {
  const active = g.status === 'active';
  const cancelled = g.status === 'cancelled';
  const result = g.winners.map(w => `<@${w}>`).join(', ') || 'No eligible entrants';
  const fields = [
    { name: 'Entries', value: String(g.total), inline: true },
    { name: 'Winner slots', value: String(g.count), inline: true }
  ];
  if (active) fields.push({ name: 'Ends', value: `<t:${Math.floor(g.deadline / 1000)}:R>`, inline: true });
  else if (!cancelled) fields.push({ name: 'Winners', value: result });
  return {
    embeds: [{ title: active ? '🎉 Giveaway' : cancelled ? 'Giveaway cancelled' : '🎉 Giveaway results',
      description: g.prize, color: active ? 0x4972ed : cancelled ? 0x777777 : 0x228853,
      fields, footer: { text: 'Giveaway ID · ' + g.id } }],
    components: active ? [row(button('enter','Enter giveaway',3))] : []
  };
}

export class Giveaways {
  busy = new Set();
  retry = new Map();
  constructor(store, api) {
    Object.assign(this, { store, api });
  }

  async command(i, action, args) {
    if (action === 'start') {
      const channel = args.channel ?? this.store.config().target ?? i.channel_id;
      const ms = duration(args.duration);
      check(args.prize.trim() && args.prize.length <= 256, 'Enter a prize up to 256 characters.');
      check(Number.isInteger(args.winners) && args.winners >= 1 && args.winners <= 20,
        'Choose 1–20 winners.');
      await textChannel(this.api, this.store.guild, channel);
      // No entry button until the message ID and deadline are durable.
      const msg = await this.api.post(channel, {
        embeds: [{ title: 'Opening giveaway', description: args.prize }],
        components: [row(button('enter','Opening entries…',2,true))]
      }, i.id);
      try {
        this.store.create(msg.id, channel, args.prize, args.winners, Date.now() + ms);
      } catch (err) {
        await this.api.send('DELETE', `/channels/${channel}/messages/${msg.id}`)
          .catch(cleanup => logError('Unregistered giveaway cleanup', cleanup));
        throw err;
      }
      const ok = await this.sync(msg.id);
      return `Giveaway ${msg.id} saved in <#${channel}>.${ok ? '' : ' Display update pending.'}`;
    }
    const winners = this.store.finish(args.id, action);
    this.retry.delete(args.id);
    const ok = await this.sync(args.id);
    const result = action === 'cancel' ? 'Cancelled.' :
      'Winners: ' + (winners.map(id => `<@${id}>`).join(', ') || 'No eligible entrants.');
    return result + (ok ? '' : ' Result saved. Check the original post and bot permissions.');
  }

  enter(i) {
    check(!i.member.user.bot, 'Bots cannot enter.');
    return this.store.enter(i.message.id, i.channel_id, i.member.user.id, Date.now())
      ? 'You’re entered. Good luck!' : 'You’re already entered.';
  }

  async sync(id) {
    if (this.busy.has(id) || Date.now() < (this.retry.get(id) ?? 0)) return false;
    this.busy.add(id);
    try {
      const g = this.store.get(id);
      await this.api.edit(g.channel, id, card(g));
      this.store.mark(id, g.revision);
      this.retry.delete(id);
      return true;
    } catch (err) {
      logError('Giveaway ' + id, err);
      if ([10003,10008].includes(err.code)) {
        const g = this.store.get(id);
        if (g.status === 'active') this.store.finish(id, 'cancel');
        this.store.mark(id, this.store.get(id).revision);
      } else this.retry.set(id, Date.now() + 30000);
      return false;
    } finally {
      this.busy.delete(id);
    }
  }

  async tick(now = Date.now()) {
    for (const g of this.store.active()) {
      if (g.deadline <= now) {
        this.store.finish(g.id, 'end');
        this.retry.delete(g.id);
      }
    }
    await Promise.all(this.store.pending().map(g => this.sync(g.id)));
  }
}
