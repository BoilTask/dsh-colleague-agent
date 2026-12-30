function normalizeId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasExplicitIdentity(item) {
  if (!item || typeof item !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(item, 'senderType')
    || Object.prototype.hasOwnProperty.call(item, 'sender_type')
    || Object.prototype.hasOwnProperty.call(item, 'identityConflict')
    || Object.prototype.hasOwnProperty.call(item, 'identity_conflict')
    || Object.prototype.hasOwnProperty.call(item, 'senderTrusted')
    || Object.prototype.hasOwnProperty.call(item, 'identityTrusted')
    || Boolean(item.sender && typeof item.sender === 'object'
      && Object.prototype.hasOwnProperty.call(item.sender, 'sender_type'));
}

export function isTrustedHumanSender(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.identityConflict === true || message.identity_conflict === true) return false;
  if (message.senderTrusted === false || message.identityTrusted === false) return false;
  const raw = message.senderType ?? message.sender_type ?? message.sender?.sender_type ?? '';
  const senderType = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return senderType === 'user';
}

export function isTrustedHumanBatch(messages) {
  return Array.isArray(messages)
    && messages.length > 0
    && messages.every((message) => isTrustedHumanSender(message));
}

function normalizeTriggerers(triggerers) {
  const list = [];
  const seen = new Set();
  if (!Array.isArray(triggerers)) return list;
  for (const item of triggerers) {
    if (item && typeof item === 'object' && hasExplicitIdentity(item) && !isTrustedHumanSender(item)) continue;
    const id = normalizeId(typeof item === 'string' ? item : (item?.id ?? item?.senderId ?? item?.sender_id));
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const rawName = typeof item === 'string' ? '' : (item?.name ?? item?.senderName ?? item?.sender_name);
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    list.push({ id, ...(name !== '' ? { name } : {}) });
  }
  return list;
}

export function buildAuthorization(colleague, triggerers = [], { adminsOnly = false } = {}) {
  const admins = Array.isArray(colleague?.approvals?.whitelist)
    ? [...new Set(colleague.approvals.whitelist.map(normalizeId).filter((id) => id !== ''))]
    : [];
  const people = new Map();
  for (const id of admins) people.set(id, { id, role: 'admin' });
  if (adminsOnly) return { adminIds: admins, triggerers: [], ids: new Set(people.keys()), list: [...people.values()] };
  const triggers = normalizeTriggerers(triggerers);
  for (const triggerer of triggers) {
    const existing = people.get(triggerer.id);
    if (existing) {
      existing.role = 'admin+triggerer';
      if (triggerer.name) existing.name = triggerer.name;
    } else {
      people.set(triggerer.id, { id: triggerer.id, ...(triggerer.name ? { name: triggerer.name } : {}), role: 'triggerer' });
    }
  }
  const list = [...people.values()];
  return { adminIds: admins, triggerers: triggers, ids: new Set(people.keys()), list };
}

export function isAdminTriggered(colleague, triggerers = []) {
  const admins = new Set(
    Array.isArray(colleague?.approvals?.whitelist)
      ? colleague.approvals.whitelist.map(normalizeId).filter((id) => id !== '')
      : [],
  );
  if (admins.size === 0) return false;
  return normalizeTriggerers(triggerers).some((item) => admins.has(item.id));
}

export function isAdminBatchTriggered(colleague, triggerers = [], options = {}) {
  const admins = new Set(
    Array.isArray(colleague?.approvals?.whitelist)
      ? colleague.approvals.whitelist.map(normalizeId).filter((id) => id !== '')
      : [],
  );
  if (admins.size === 0) return false;
  const opts = typeof options === 'boolean'
    ? { allTrustedHuman: options }
    : (options && typeof options === 'object' ? options : {});
  const list = Array.isArray(triggerers) ? triggerers : [];
  const hasTrustedContext = Object.prototype.hasOwnProperty.call(opts, 'allTrustedHuman')
    || Object.prototype.hasOwnProperty.call(opts, 'messages')
    || opts.hasBotInput === true
    || opts.identityConflict === true;
  if (hasTrustedContext) {
    if (opts.hasBotInput === true || opts.identityConflict === true) return false;
    if (Array.isArray(opts.messages)) {
      if (!isTrustedHumanBatch(opts.messages)) return false;
    } else if (opts.allTrustedHuman !== true) {
      return false;
    }
  }
  for (const item of list) {
    if (item && typeof item === 'object' && hasExplicitIdentity(item) && !isTrustedHumanSender(item)) return false;
  }
  const humans = normalizeTriggerers(list);
  return humans.length > 0 && humans.every((item) => admins.has(item.id));
}

export function roleLabel(role) {
  if (role === 'admin') return '管理员';
  if (role === 'admin+triggerer') return '管理员/触发者';
  return '触发者';
}

function displayName(person) {
  const name = normalizeId(person?.name);
  const id = normalizeId(person?.id);
  return name !== '' && name !== id ? name : '';
}

export function formatPerson(person) {
  const name = displayName(person);
  const role = roleLabel(person?.role);
  return name === '' ? role : `${name} ${role}`;
}

export function describeAuthorized(people) {
  if (!Array.isArray(people) || people.length === 0) return '管理员';
  return people.map(formatPerson).filter((item) => item !== '').join('、');
}
