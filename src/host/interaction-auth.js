function normalizeId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTriggerers(triggerers) {
  const list = [];
  const seen = new Set();
  if (!Array.isArray(triggerers)) return list;
  for (const item of triggerers) {
    const id = normalizeId(typeof item === 'string' ? item : item?.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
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

export function isAdminBatchTriggered(colleague, triggerers = []) {
  const admins = new Set(
    Array.isArray(colleague?.approvals?.whitelist)
      ? colleague.approvals.whitelist.map(normalizeId).filter((id) => id !== '')
      : [],
  );
  if (admins.size === 0) return false;
  const humans = normalizeTriggerers(triggerers);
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
