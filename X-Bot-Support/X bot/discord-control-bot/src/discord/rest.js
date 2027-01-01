import { setTimeout as sleep } from 'node:timers/promises';
import { serial, noMentions } from '../common.js';

export class ApiError extends Error {
  constructor(status, code) {
    super('Discord API request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function multipart(payload, files) {
  const form = new FormData();
  form.set('payload_json', JSON.stringify({ ...payload,
    attachments: files.map(({ filename, description }, id) => ({ id, filename, description }))
  }));
  files.forEach(({ data, filename }, i) => form.set(`files[${i}]`, data, filename));
  return form;
}

export class Rest {
  #token;
  #queue = serial();
  #global = 0;
  #limits = new Map();
  constructor(token, request = fetch) {
    this.#token = token;
    this.request = request;
  }

  async send(method, path, payload, files) {
    const interaction = /^\/(interactions|webhooks)\//.test(path);
    const headers = { 'User-Agent': 'DiscordBot (https://discord.com/developers/docs, 1.0)' };
    if (!interaction) headers.Authorization = 'Bot ' + this.#token;
    let body;
    if (files?.length) body = multipart(payload, files);
    else if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    const route = method + path.split('?')[0].replace(/\/messages\/\d+$/, '/messages/:id');
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        if (!interaction) {
          const wait = Math.max(this.#global, this.#limits.get(route) ?? 0) - Date.now();
          if (wait > 0) await sleep(wait);
          this.#limits.delete(route);
          if (this.#limits.size > 256) {
            for (const [key, reset] of this.#limits) if (reset <= Date.now()) this.#limits.delete(key);
          }
          this.#global = Date.now() + 30;
        }
        const res = await this.request('https://discord.com/api/v10' + path, {
          method, body, headers, redirect: 'error', signal: AbortSignal.timeout(files?.length ? 90000 : 15000)
        });
        const json = res.status === 204 ? null : await res.json().catch(() => null);
        if (res.ok && res.status !== 204 && !json) throw new ApiError(502);
        if (!interaction && res.headers.get('x-ratelimit-remaining') === '0') {
          this.#limits.set(route, Date.now() + Number(res.headers.get('x-ratelimit-reset-after') || 1) * 1000 + 100);
        }
        if (res.ok) return json;
        if (res.status === 429) {
          const delay = Math.ceil(1000 * Number(json?.retry_after ?? res.headers.get('retry-after') ?? 2)) + 100;
          if (!interaction) {
            if (json?.global) this.#global = Date.now() + delay;
            else this.#limits.set(route, Date.now() + delay);
          }
          if (attempt < 3 && delay < 60000) {
            await sleep(delay);
            continue;
          }
        }
        throw new ApiError(res.status, json?.code);
      }
    };
    // Acknowledgements never wait behind an upload. Only retry explicit rate limits.
    return interaction ? run() : this.#queue(run);
  }

  post(channel, payload, nonce, files) {
    return this.send('POST', `/channels/${channel}/messages`, {
      allowed_mentions: noMentions, ...payload, nonce, enforce_nonce: true
    }, files);
  }

  edit(channel, id, payload) {
    return this.send('PATCH', `/channels/${channel}/messages/${id}`,
      { allowed_mentions: noMentions, ...payload });
  }

  async respond(i, task, openModal = false) {
    // Discord requires a modal in the initial response. A denial stays private.
    if (openModal) {
      let timer;
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve('Discord is busy. Please click again in a moment.'), 2100);
      });
      const result = await Promise.race([Promise.resolve().then(task),timeout]).finally(()=>clearTimeout(timer));
      return this.send('POST', `/interactions/${i.id}/${i.token}/callback`,
        typeof result === 'string'
          ? { type: 4, data: { flags: 64, content: result, allowed_mentions: noMentions } }
          : { type: 9, data: result });
    }
    const update = i.type === 3 && i.data.custom_id.startsWith('draft:');
    await this.send('POST', `/interactions/${i.id}/${i.token}/callback`,
      update ? { type: 6 } : { type: 5, data: { flags: 64 } });
    const result = await task();
    const { files, ...message } = typeof result === 'string' ? { content: result } : result;
    return this.send('PATCH', `/webhooks/${i.application_id}/${i.token}/messages/@original`,
      { content: '', embeds: [], components: [], allowed_mentions: noMentions, ...message }, files);
  }
}
