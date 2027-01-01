import { types } from './services/presence.js';

const option = (type, name, description, extra = {}) => ({ type, name, description, required: true, ...extra });
const sub = (name, description, ...options) => ({ type: 1, name, description, options });
const channel = option(7, 'channel', 'Text or announcement channel', { channel_types: [0, 5] });
const slot = option(4, 'slot', 'Number shown by /presence list', { min_value: 1, max_value: 20 });
const id = option(3, 'id', 'Giveaway message ID', { min_length: 17, max_length: 20 });

export const commands = [
  { type: 1, name: 'setup', description: 'Create or move the control dashboard', options: [channel] },
  { type: 3, name: 'Prepare announcement' },
  { type: 1, name: 'ticket', description: 'Manage Feurio support tickets', options: [
    sub('setup','Publish or update the support panel',
      option(3,'channel_id','ID of the support text channel inside your chosen category',{ min_length:17, max_length:20 }),
      option(8,'staff','Optional trusted support role. Otherwise administrators only.',{ required:false })),
    sub('status','Show ticket settings and open tickets'),
    sub('disable','Pause new requests without closing existing tickets')
  ] },
  { type: 1, name: 'presence', description: 'Manage the bot activity', options: [
    sub('list','List activities and their slots'),
    sub('add','Add an activity',
      option(4, 'type', 'Activity type', { choices: Object.entries(types).map(([v,name]) => ({ name, value: Number(v) })) }),
      option(3, 'text', 'Activity text, optionally containing {member_count}', { max_length: 128 })),
    sub('remove','Remove one activity',slot),
    sub('switch','Show an activity for one interval and continue rotating',slot),
    sub('pin','Show one activity until resumed',slot),
    sub('resume','Return to automatic rotation'),
    sub('interval','Change rotation speed',option(4,'seconds','15 to 86400 seconds',{ min_value: 15, max_value: 86400 }))
  ] },
  { type: 1, name: 'giveaway', description: 'Manage giveaways', options: [
    sub('start','Start a new giveaway',
      option(3,'duration','Examples: 30m, 6h, 7d'),
      option(4,'winners','Number of winners',{ min_value: 1, max_value: 20 }),
      option(3,'prize','Prize description',{ max_length: 256 }),
      { ...channel, required: false }),
    sub('end','Draw winners now',id),
    sub('cancel','Close without drawing',id),
    sub('reroll','Replace winners with previously undrawn entrants',id)
  ] }
].map(c => ({ ...c, default_member_permissions: '32' }));

export function values(options = []) {
  return Object.fromEntries(options.map(o => [o.name, o.value]));
}
