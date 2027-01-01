import { logError } from '../common.js';

const base = 'wss://gateway.discord.gg';
const fatal = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export class Gateway {
  #token;
  session = null;
  seq = null;
  url = base;
  online = false;
  stopped = false;
  failures = 0;
  lastIdentify = 0;

  constructor(token, onEvent, Socket = WebSocket) {
    this.#token = token;
    this.onEvent = onEvent;
    this.Socket = Socket;
  }

  send(op, d) {
    if (this.socket?.readyState !== 1) return false;
    this.socket.send(JSON.stringify({ op, d }));
    return true;
  }

  invalidate() {
    this.session = this.seq = null;
    this.url = base;
  }

  connect() {
    if (this.stopped) return;
    const ws = this.socket = new this.Socket(this.url + '/?v=10&encoding=json');
    let heartbeat, awaiting = false;
    let watchdog = setTimeout(() => reconnect(0), 25000);
    const reconnect = code => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.online = false;
      clearTimeout(watchdog);
      clearTimeout(heartbeat);
      if (ws.readyState < 2) ws.close(4000, 'Reconnect');
      if (this.stopped) return;
      if (fatal.has(code)) {
        console.error('Discord rejected login. Check token and privileged intents. Close code', code);
        return;
      }
      if ([4003, 4005, 4007, 4009].includes(code)) this.invalidate();
      const delay = Math.max(1000 * 2 ** Math.min(this.failures++, 6),
        this.session ? 0 : this.lastIdentify + 6000 - Date.now()) + Math.random() * 1500;
      console.warn('Gateway disconnected', code, 'retrying in', Math.ceil(delay / 1000), 'seconds');
      this.retry = setTimeout(() => this.connect(), delay);
    };
    ws.onclose = e => reconnect(e.code);
    ws.onerror = () => reconnect(0);
    ws.onmessage = event => {
      if (this.socket !== ws) return;
      let packet;
      try { packet = JSON.parse(event.data); } catch { return reconnect(0); }
      const { op, d, t, s } = packet;
      if (s != null) this.seq = s;
      switch (op) {
        case 10: {
          clearTimeout(watchdog);
          watchdog = setTimeout(() => reconnect(0), 45000);
          const pulse = () => {
            if (awaiting || !this.send(1, this.seq)) return reconnect(0);
            awaiting = true;
            heartbeat = setTimeout(pulse, d.heartbeat_interval);
          };
          heartbeat = setTimeout(pulse, Math.random() * d.heartbeat_interval);
          if (this.session) {
            this.send(6, { token: this.#token, session_id: this.session, seq: this.seq });
          } else {
            this.lastIdentify = Date.now();
            this.send(2, { token: this.#token, intents: 1 | 2 | 512,
              properties: { os: process.platform, browser: 'control-bot', device: 'control-bot' } });
          }
          break;
        }
        case 1: this.send(1, this.seq); break;
        case 11: awaiting = false; break;
        case 7: reconnect(7); break;
        case 9:
          if (!d) this.invalidate();
          reconnect(9);
          break;
        case 0:
          if (t === 'READY') {
            this.session = d.session_id;
            this.url = d.resume_gateway_url || base;
          }
          if (t === 'READY' || t === 'RESUMED') {
            clearTimeout(watchdog);
            this.online = true;
            this.failures = 0;
          }
          Promise.resolve().then(() => this.onEvent(t, d)).catch(err => logError(t, err));
      }
    };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.socket?.close(1000, 'Shutdown');
  }
}
