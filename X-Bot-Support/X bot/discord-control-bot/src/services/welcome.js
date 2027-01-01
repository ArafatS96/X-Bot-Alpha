import { createHash } from 'node:crypto';
import { button, check, logError, noMentions, row } from '../common.js';

const styles = { clean: 'Clean embed', minimal: 'Minimal text', hype: 'Community card', custom: 'Custom template' };
const example = 'Welcome to **{server}**, {user}! 👋\n\nWe’re glad you joined. Say hello when you’re ready!';
const token = /\{(user|username|server|member_count)\}/g;

function validate(template) {
  check(typeof template === 'string' && template.trim(), 'Enter a welcome message with some visible text.');
  // Allow for long Unicode names and future server renames before saving.
  const sizes = { user: 23, username: 64, server: 200, member_count: 20 };
  const length = template.replace(token, (_, key) => 'x'.repeat(sizes[key])).length;
  check(template.length <= 2000 && length <= 2000,
    'Shorten the message to fit 2,000 characters including expanded names and member count.');
}

export function renderWelcome(settings, user, server, count) {
  const values = {
    user: `<@${user.id}>`, username: user.username, server, member_count: String(count ?? '—')
  };
  const expand = text => text.replace(token, (_, key) => values[key]);
  if (settings.style === 'custom') return { content: expand(settings.template) };
  if (settings.style === 'minimal') return {
    content: expand('Hi {username}, welcome to {server}! We’re glad you’re here.')
  };
  if (settings.style === 'hype') return {
    embeds: [{
      color: 0xf47c37, title: '🎉 You’re in!',
      description: expand('Welcome to **{server}**, {user}!\n\nPick a conversation, share what you love, or just take a look around.'),
      footer: { text: expand('You’re part of a community of {member_count} members') }
    }]
  };
  return {
    embeds: [{
      color: 0x4972ed, title: expand('Welcome to {server} 👋'),
      description: expand('Hi {user}, we’re glad you joined!\n\nTake a moment to read the server rules, then introduce yourself when you’re ready.'),
      footer: { text: expand('{server}  •  {member_count} members') }
    }]
  };
}

export class Welcome {
  server = 'our community';
  recent = new Set();

  constructor(store, api, presence) {
    Object.assign(this, { store, api, presence });
  }

  controls(w) {
    const options = Object.entries(styles).filter(([id]) => id !== 'custom' || w.template)
      .map(([value, label]) => ({ value, label, default: value === w.style }));
    return {
      field: { name: 'Welcome DMs', value: `${w.enabled ? 'On' : 'Off'} · ${styles[w.style]}` },
      rows: [
        row({ type: 3, custom_id: 'panel:welcome-style', placeholder: 'Welcome DM style', options }),
        row(w.enabled ? button('panel:welcome-off', 'Disable welcome DMs', 4)
          : button('panel:welcome-on', 'Enable welcome DMs', 3),
        button('panel:welcome-edit', 'Custom template', 1), button('panel:welcome-preview', 'Preview DM'))
      ]
    };
  }

  action(i, action, c) {
    const w = c.welcome;
    if (action === 'welcome-preview') return renderWelcome(w, i.member.user, this.server, this.presence.members);
    if (action === 'welcome-edit') return {
      custom_id: `welcome-save:${c.message}`, title: 'Custom welcome DM',
      components: [{
        type: 18, label: 'Message', description: 'Use {user}, {username}, {server} and {member_count}.',
        component: {
          type: 4, custom_id: 'template', style: 2, required: true,
          min_length: 1, max_length: 2000, value: w.template || example
        }
      }]
    };
    if (action === 'welcome-style') {
      const style = i.data.values?.[0];
      check(Object.hasOwn(styles, style) && (style !== 'custom' || w.template), 'Choose an available welcome style.');
      w.style = style;
    } else if (action === 'welcome-on' || action === 'welcome-off') {
      w.enabled = action === 'welcome-on';
    } else if (action === 'welcome-save' && i.type === 5) {
      const input = i.data.components?.find(item => item.component?.custom_id === 'template');
      const template = input?.component.value;
      validate(template);
      w.template = template;
      w.style = 'custom';
    } else check(false, 'Unknown welcome action.');
    this.store.change(s => { s.welcome = w; });
    return `Welcome DMs are ${w.enabled ? 'on' : 'off'}. Saved style: ${styles[w.style]}.`;
  }

  // Discord can repeat member-add events. New join timestamps allow genuine rejoins.
  newJoin(member) {
    if (!member.user?.id) return false;
    const timestamp = Date.parse(member.joined_at);
    if (!Number.isFinite(timestamp)) return true;
    const key = `${member.user.id}:${timestamp}`;
    if (Date.now() - timestamp > 600000 || this.recent.has(key)) return false;
    this.recent.add(key);
    if (this.recent.size > 4096) this.recent.delete(this.recent.values().next().value);
    return true;
  }

  async deliver(member) {
    if (member.user.bot || member.user.system) return;
    const w = this.store.config().welcome;
    if (!w.enabled) return;
    try {
      const payload = renderWelcome(w, member.user, this.server, this.presence.members);
      const nonce = createHash('sha256')
        .update(`welcome:${this.store.guild}:${member.user.id}:${member.joined_at ?? Date.now()}`)
        .digest('hex').slice(0, 24);
      const dm = await this.api.send('POST', '/users/@me/channels', { recipient_id: member.user.id });
      await this.api.post(dm.id, { ...payload, allowed_mentions: noMentions }, nonce);
    } catch (error) {
      if (error.code === 50007) console.info('Welcome DM skipped: recipient unavailable.');
      else logError('Welcome DM failed', error);
    }
  }
}
