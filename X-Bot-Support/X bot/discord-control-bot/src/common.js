export class UserError extends Error {}

export function check(ok, message) {
  if (!ok) throw new UserError(message);
}

export const noMentions = { parse: [], replied_user: false };
export const isId = id => typeof id === 'string' && /^\d{17,20}$/.test(id);
export const row = (...components) => ({ type: 1, components });
export const button = (custom_id, label, style = 2, disabled = false) =>
  ({ type: 2, custom_id, label, style, disabled });
export const channels = (custom_id, placeholder) =>
  row({ type: 8, custom_id, placeholder, channel_types: [0, 5] });

export function logError(where, err) {
  // Never print request URLs, signed attachments, interaction tokens or payloads.
  console.error(where, err.name, err.status ?? '', err.code ?? '');
}

export function serial() {
  let tail = Promise.resolve();
  return task => {
    const result = tail.then(task);
    tail = result.catch(() => {});
    return result;
  };
}
