import { check, row, button, channels, noMentions, isId, serial } from '../common.js';
import { permissions, textChannel } from '../discord/access.js';

const limit = 20 * 1024 * 1024;
const ttl = 10 * 60 * 1000;

export function publication(d) {
  const body = d.content;
  let prefix = '';
  let allowed_mentions = noMentions;
  if (d.ping === 'everyone') {
    check(!/@here/i.test(body), 'Remove @here before enabling @everyone. Discord groups both under the same permission.');
    prefix = '@everyone';
    allowed_mentions = { parse: ['everyone'], replied_user: false };
  } else if (d.ping) {
    check(isId(d.ping), 'Invalid role.');
    prefix = `<@&${d.ping}>`;
    allowed_mentions = { parse: [], roles: [d.ping], replied_user: false };
  }
  const content = prefix && !body.includes(prefix) ? prefix + (body ? '\n' + body : '') : body;
  check(content.length <= 2000, 'The message including its optional ping exceeds 2,000 characters. Shorten the draft.');
  return { content, allowed_mentions };
}

export async function download(files, request = fetch) {
  const ready = [];
  check(files.length <= 10 && files.reduce((sum, f) => sum + f.size, 0) <= limit,
    'Use at most 10 attachments totaling 20 MiB or less.');
  for (const f of files) {
    const url = new URL(f.url);
    check(url.origin === 'https://cdn.discordapp.com' && url.pathname.startsWith('/attachments/'),
      'Only original Discord message attachments are supported.');
    const res = await request(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    check(res.ok && res.body, 'Could not fetch a file. Prepare a fresh draft.');
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      check(size <= f.size, 'Attachment size changed. Nothing sent.');
      chunks.push(chunk);
    }
    check(size === f.size, 'Incomplete attachment. Nothing sent.');
    ready.push({ filename: f.filename, description: f.description,
      data: new Blob(chunks, { type: f.content_type ?? 'application/octet-stream' }) });
  }
  return ready;
}

export class Drafts {
  drafts = new Map();
  uploads = serial();
  constructor(store, api, request = fetch) {
    Object.assign(this, { store, api, request });
  }

  sweep() {
    for (const [id, draft] of this.drafts) {
      if (draft.until <= Date.now()) this.drafts.delete(id);
    }
  }

  prepare(i) {
    const m = i.data.resolved?.messages?.[i.data.target_id];
    check(m && m.channel_id === i.channel_id && m.author.id === i.member.user.id && !m.webhook_id,
      'Select your own message in the control channel.');
    const content = m.content ?? '';
    const files = m.attachments ?? [];
    check(content.trim() || files.length, 'Select a text or attachment message.');
    check(files.length <= 10 && files.reduce((sum, f) => sum + f.size, 0) <= limit,
      'Use up to 10 attachments totaling at most 20 MiB.');
    const d = { id: i.id, owner: m.author.id, source: m.id, channel: m.channel_id, content, files,
      ping: null, target: this.store.config().target, revision: 0, until: Date.now() + ttl };
    const preview = this.preview(d);
    this.drafts.set(d.id, d);
    return preview;
  }

  preview(d) {
    const payload = publication(d);
    const key = `draft:${d.id}:${d.revision}:`;
    const ping = !d.ping ? 'Off' : d.ping === 'everyone' ? '@everyone' : `<@&${d.ping}>`;
    const names = d.files.map(f => f.filename.slice(0, 90)).join('\n');
    return {
      embeds: [{ title: 'Announcement preview', color: d.ping ? 0xee943b : 0x4972ed,
        description: payload.content || '*Attachments only*',
        fields: [
          { name: 'Destination', value: d.target ? `<#${d.target}>` : 'Select below', inline: true },
          { name: 'Notify', value: ping, inline: true },
          { name: `Attachments (${d.files.length})`, value: names || 'None' }
        ], footer: { text: 'Private snapshot · expires in 10 minutes · edits to the original are ignored' }
      }],
      components: [
        channels(key + 'channel', 'Select destination'),
        row({ type: 6, custom_id: key + 'role', placeholder: 'Notify one role instead' }),
        row(button(key + 'silent', 'No ping', d.ping ? 2 : 1),
          button(key + 'everyone', 'Notify @everyone', d.ping === 'everyone' ? 4 : 2)),
        row(button(key + 'publish', d.ping ? 'Publish with ping' : 'Publish silently',
          d.ping ? 4 : 3, !d.target || d.target === d.channel), button(key + 'cancel', 'Discard'))
      ]
    };
  }

  async action(i) {
    const [, id, revision, action] = i.data.custom_id.split(':');
    const d = this.drafts.get(id);
    check(d && d.until > Date.now() && d.channel === i.channel_id && d.owner === i.member.user.id,
      'Draft unavailable. Prepare your own fresh preview.');
    check(String(d.revision) === revision, 'Preview changed. Prepare a fresh preview.');
    if (action === 'cancel') {
      this.drafts.delete(id);
      return 'Draft discarded.';
    }
    if (action === 'publish') {
      check(d.target && d.target !== d.channel, 'Choose a destination outside the control channel.');
      // Consume synchronously before any I/O. Repeated button clicks cannot publish twice.
      this.drafts.delete(id);
      return this.uploads(() => this.publish(d, i.application_id));
    }
    const next = { ...d, revision: d.revision + 1 };
    if (action === 'channel') next.target = i.data.values[0];
    else if (action === 'role') next.ping = i.data.values[0];
    else if (action === 'silent') next.ping = null;
    else if (action === 'everyone') next.ping = 'everyone';
    else check(false, 'Invalid selection.');
    check(next.ping !== this.store.guild, 'Use the explicit @everyone button.');
    const preview = this.preview(next);
    this.drafts.set(id, next);
    return preview;
  }

  async publish(d, botId) {
    const guild = this.store.guild;
    const channel = await textChannel(this.api, guild, d.target);
    const payload = publication(d);
    if (d.ping) {
      const roles = await this.api.send('GET', `/guilds/${guild}/roles`);
      const member = await this.api.send('GET', `/guilds/${guild}/members/${botId}`);
      const canPing = Boolean(permissions(channel, roles, member) & 131072n);
      const role = roles.find(r => r.id === d.ping);
      if (d.ping !== 'everyone') check(role && role.id !== guild, 'That role is unavailable.');
      check(canPing || role?.mentionable, 'The bot cannot mention that audience in this channel. Nothing sent.');
    }
    const files = await download(d.files, this.request);
    check(d.channel === this.store.config().channel && d.until > Date.now(), 'Control channel changed or draft expired. Nothing sent.');
    if (!payload.content) delete payload.content;
    const msg = await this.api.post(d.target, payload, d.id, files);
    return `Published: https://discord.com/channels/${guild}/${d.target}/${msg.id}`;
  }
}
