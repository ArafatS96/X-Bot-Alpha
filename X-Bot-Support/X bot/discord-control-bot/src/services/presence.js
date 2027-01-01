import { check } from '../common.js';

export const types = { 0: 'Playing', 2: 'Listening to', 3: 'Watching', 5: 'Competing in' };

export function activity(p, members) {
  const { type, name } = p.items[p.index];
  return { type, name: name.replaceAll('{member_count}', String(members ?? '…')) };
}

export class Presence {
  members = null;
  sent = null;
  last = -Infinity;
  constructor(store, gateway) {
    this.store = store;
    this.gateway = gateway;
  }

  event(t, d) {
    if (t === 'READY') {
      this.members = this.sent = null;
    } else if (t === 'GUILD_CREATE' && d.id === this.store.guild) {
      this.members = d.member_count ?? null;
    } else if (d.guild_id === this.store.guild && this.members !== null) {
      if (t === 'GUILD_MEMBER_ADD') this.members++;
      if (t === 'GUILD_MEMBER_REMOVE') this.members = Math.max(0, this.members - 1);
    }
  }

  manage(action, args = {}, now = Date.now()) {
    if (action === 'list') {
      const p = this.store.config().presence;
      return { embeds: [{ title: `Activities · ${p.mode} · ${p.interval}s`,
        description: p.items.map((a, i) =>
          `${i === p.index ? '▶' : '•'} ${i + 1}. ${types[a.type]} ${a.name}`).join('\n') }] };
    }
    const { presence: p } = this.store.change(({ presence: p }) => {
      const i = args.slot - 1;
      if (['remove','switch','pin'].includes(action)) {
        check(Number.isInteger(i) && p.items[i], 'Choose a valid slot from /presence list.');
      }
      switch (action) {
        case 'add': {
          const name = args.text.trim();
          check(p.items.length < 20, 'Remove an activity first. The maximum is 20.');
          check(name && name.replaceAll('{member_count}', '0'.repeat(20)).length <= 128 &&
            !/[\r\n]/.test(name) && Object.hasOwn(types, args.type), 'Use a single line of up to 128 characters including the expanded count.');
          p.items.push({ type: args.type, name });
          break;
        }
        case 'remove':
          check(p.items.length > 1, 'Add another activity before removing the last one.');
          p.items.splice(i, 1);
          if (i < p.index) p.index--;
          else if (i === p.index) {
            p.index %= p.items.length;
            p.mode = 'auto';
          }
          break;
        case 'switch': case 'pin':
          p.index = i;
          p.mode = action === 'pin' ? 'pinned' : 'auto';
          break;
        case 'next':
          p.index = (p.index + 1) % p.items.length;
          p.mode = 'auto';
          break;
        case 'resume': p.mode = 'auto'; break;
        case 'interval':
          check(Number.isInteger(args.seconds) && args.seconds >= 15 && args.seconds <= 86400,
            'Choose 15–86400 seconds.');
          p.interval = args.seconds;
          break;
        default: check(false, 'Unknown presence action.');
      }
      p.next = now + p.interval * 1000;
    });
    return `Saved · ${p.mode} · slot ${p.index + 1} of ${p.items.length} · ${p.interval}s interval.`;
  }

  tick(now = Date.now()) {
    if (!this.gateway.online || this.members === null) return;
    let p = this.store.config().presence;
    if (p.mode === 'auto' && p.next <= now) {
      p = this.store.change(({ presence: a }) => {
        if (a.next) a.index = (a.index + 1) % a.items.length;
        a.next = now + a.interval * 1000;
      }).presence;
    }
    const a = activity(p, this.members);
    if (JSON.stringify(a) === JSON.stringify(this.sent) || now - this.last < 5500) return;
    if (this.gateway.send(3, { since: null, activities: [a], status: 'online', afk: false })) {
      this.sent = a;
      this.last = now;
    }
  }
}
