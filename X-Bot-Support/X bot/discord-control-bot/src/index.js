import { healthServer } from './http.js';
import { Gateway } from './discord/gateway.js';
import { Rest } from './discord/rest.js';
import { Store } from './storage.js';
import { Bot } from './bot.js';
import { isId, logError } from './common.js';

const token = process.env.DISCORD_TOKEN?.trim();
const guild = process.env.GUILD_ID?.trim();
const port = Number(process.env.PORT || 10000);
if (!token || !isId(guild) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Provide DISCORD_TOKEN, a valid GUILD_ID and a valid PORT.');
}
const store = new Store(process.env.DB_PATH || './data/bot.sqlite', guild);
const gateway = new Gateway(token, (t,d) => bot.event(t,d));
const bot = new Bot(store, new Rest(token), gateway);
const http = healthServer();

http.listen(port, '0.0.0.0', () => console.info('HTTP listening on', port));
gateway.connect();
const tick = setInterval(() => {
  try { bot.tick(); } catch (e) { logError('Scheduler',e); }
}, 1000);

function shutdown() {
  clearInterval(tick);
  gateway.stop();
  http.close();
  // Let pending REST operations settle. SQLite transactions are synchronous.
  setTimeout(() => process.exit(0), 10000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.once('exit', () => store.close());
