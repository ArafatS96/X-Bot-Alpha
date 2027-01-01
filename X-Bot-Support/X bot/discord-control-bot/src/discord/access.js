import { check, isId } from '../common.js';

export const canManage = i => (BigInt(i.member?.permissions ?? 0) & 40n) !== 0n;

export async function textChannel(api, guild, id) {
  check(isId(id), 'Select a text channel.');
  const channel = await api.send('GET', '/channels/' + id);
  check(channel.guild_id === guild && [0, 5].includes(channel.type),
    'Select a text or announcement channel in this server.');
  return channel;
}

// Resolve the bot's permissions in the destination, including channel overwrites.
export function permissions(channel, roles, member) {
  let bits = roles.filter(r => r.id === channel.guild_id || member.roles.includes(r.id))
    .reduce((mask, r) => mask | BigInt(r.permissions), 0n);
  if (bits & 8n) return ~0n;
  const apply = overwrites => {
    let allow = 0n, deny = 0n;
    for (const o of overwrites) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
    bits = (bits & ~deny) | allow;
  };
  const all = channel.permission_overwrites ?? [];
  apply(all.filter(o => o.id === channel.guild_id));
  apply(all.filter(o => o.type === 0 && member.roles.includes(o.id)));
  apply(all.filter(o => o.type === 1 && o.id === member.user.id));
  return bits;
}
