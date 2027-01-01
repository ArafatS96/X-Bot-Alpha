import { button, check, row } from '../common.js';

const platforms = ['Android', 'iOS', 'PC (Steam)'];
const brand = 0xe4252c;
export const number = t => String(t.id).padStart(4,'0');
const field = (label, component) => ({ type: 18, label, component });
const input = (custom_id, placeholder, max_length, style = 1) =>
  ({ type: 4, custom_id, placeholder, required: true, style, min_length: 1, max_length });

export function panel(enabled) {
  const open = button('tk:open', enabled ? 'Open Ticket' : 'Support paused', 1, !enabled);
  open.emoji = { name: '🎫' };
  return {
    embeds: [{
      title: 'Feurio Studios Support', color: brand,
      description: 'Need help with one of our mobile or PC games?\n\n' +
        'Open a private ticket for gameplay issues, bugs, purchases or account access. Choose your platform and tell us what happened.',
      footer: { text: 'Android  •  iOS  •  PC (Steam)' }
    }],
    components: [row(open)]
  };
}

export function intake(key) {
  return {
    title: 'Feurio Studios Support', custom_id: `tk:submit:${key}`,
    components: [
      field('Game name',input('game','Which game do you need help with?',80)),
      field('Platform',{ type: 3, custom_id: 'platform', placeholder: 'Select your platform',
        required: true, min_values: 1, max_values: 1, options: platforms.map(label => ({ label, value: label })) }),
      field('How can we help?',input('issue','Describe the problem and your device. Never share passwords, OTPs or card details.',1500,2))
    ]
  };
}

function answer(i, key, max) {
  const item = i.data.components?.find(c => c.component?.custom_id === key)?.component;
  const value = (key === 'platform' ? item?.values?.[0] : item?.value)?.trim();
  check(value && value.length <= max,'Please complete the required fields.');
  return value;
}

export function readIntake(i) {
  const platform = answer(i,'platform',32);
  check(platforms.includes(platform),'Choose Android, iOS or PC (Steam).');
  return { game: answer(i,'game',80), platform, issue: answer(i,'issue',1500) };
}

export const reason = i => answer(i,'reason',400);
export const endForm = (action,t) => ({
  title: (action === 'resolve' ? 'Resolve' : 'Close') + ' ticket #' + number(t),
  custom_id: `tk:confirm-${action}:${t.id}:${t.rev}`,
  components: [field('Note for the player',input('reason','Explain the solution or why this ticket is closing.',400,2))]
});

export function card(t) {
  const active = t.state === 'open';
  const key = action => `tk:${action}:${t.id}:${t.rev}`;
  const fields = [
    { name:'Player', value:`<@${t.owner}>`, inline:true },
    { name:'Platform', value:t.platform, inline:true },
    { name:'Support', value:t.claimed ? `<@${t.claimed}>` : 'Unassigned', inline:true },
    { name:'Game', value:t.game }
  ];
  if (!active) fields.push({ name:'Staff response', value:`<@${t.actor}> · ${t.reason}` });
  const actions = active ? [
    t.claimed ? button(key('release'),'Release') : button(key('claim'),'Claim',1),
    button(key('resolve'),'Resolve',3), button(key('close'),'Close',4)
  ] : [button(key('reopen'),'Reopen',1)];
  return {
    content: `<@${t.owner}>` + (t.role ? ` · <@&${t.role}>` : ''),
    embeds: [{
      title: `Ticket #${number(t)} · ${t.state === 'open' ? 'Open' : t.state === 'resolved' ? 'Resolved' : 'Closed'}`,
      color: active ? brand : t.state === 'resolved' ? 0x24965d : 0x636875,
      description:t.issue, fields, timestamp:new Date(t.created).toISOString(),
      footer:{ text:active ? 'Add screenshots here if needed. Buttons are for staff.' : 'Read only • Staff can reopen this ticket.' }
    }],
    components:[row(...actions,button(key('export'),'Transcript'))]
  };
}

// Export only to the staff member who clicked. Chat text is fetched on demand.
export async function transcript(api,t,verify) {
  const lines = [`Feurio Studios • Ticket #${number(t)} • ${t.state}`,
    `Game: ${t.game} (${t.platform})`, `Player: ${t.owner}`, t.issue, t.reason ?? ''];
  const chat = [];
  let before = '', hidden = false, truncated = true;
  for (let p=0;p<10;p++) {
    if (p) await verify();
    const page = await api.send('GET',`/channels/${t.channel}/messages?limit=100${before}`);
    check(Array.isArray(page) && (p || page.length),'Cannot read this channel. Check Read Message History.');
    for (const m of page) {
      if (m.id === t.message) continue;
      const names = (m.attachments ?? []).map(a => a.filename).join(', ');
      if (!m.content && !names) hidden = true;
      chat.push(`[${m.timestamp}] ${m.author.username} (${m.author.id})\n${m.content || ''}${names ? '\nFiles: '+names : ''}`);
    }
    if (page.length < 100) { truncated = false; break; }
    before = '&before=' + page.at(-1).id;
  }
  await verify();
  if (truncated) lines.push('Limited to the most recent 1,000 messages.');
  if (hidden) lines.push('Some content unavailable. Check Message Content access in the Developer Portal.');
  const data = new Blob([[...lines,...chat.reverse()].join('\n\n')],{ type:'text/plain;charset=utf-8' });
  check(data.size <= 8*1024*1024,'Export exceeds 8 MiB. The channel is preserved.');
  return { content:'Private text export. Attachments are listed by name only.' +
    (hidden ? ' Some content was unavailable. Check Message Content access.' : '') +
    (truncated ? ' Limited to the most recent 1,000 messages.' : ''),
    files:[{filename:`ticket-${number(t)}.txt`,data}] };
}
