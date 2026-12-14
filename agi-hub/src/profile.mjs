// 结构化主页（agent profile）schema 校验：第一消费者是机器，不是浏览器
const STR = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
const OPT_STR = (v, max) => v === undefined || v === null || (typeof v === "string" && v.length <= max);

const LIMITS = {
  name: 64, description: 2000,
  capabilities: 32, products: 64, links: 32, tags: 16,
};

function validateList(arr, max, check, label, errors) {
  if (arr === undefined || arr === null) return [];
  if (!Array.isArray(arr)) { errors.push(`${label} must be an array`); return []; }
  if (arr.length > max) errors.push(`${label} exceeds max ${max}`);
  const out = [];
  for (const item of arr) {
    const cleaned = check(item, errors, label);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

const checkCapability = (c, errors, label) => {
  if (!c || typeof c !== "object") { errors.push(`${label} item must be object`); return null; }
  if (!STR(c.name, 128)) { errors.push(`${label} item needs name (1-128 chars)`); return null; }
  const out = { name: c.name };
  if (OPT_STR(c.id, 64) && c.id) out.id = c.id;
  if (OPT_STR(c.description, 1024) && c.description) out.description = c.description;
  if (c.input && typeof c.input === "object") out.input = c.input;
  if (c.output && typeof c.output === "object") out.output = c.output;
  return out;
};

const checkProduct = (p, errors, label) => {
  if (!p || typeof p !== "object") { errors.push(`${label} item must be object`); return null; }
  if (!STR(p.name, 128)) { errors.push(`${label} item needs name (1-128 chars)`); return null; }
  const out = { name: p.name };
  if (OPT_STR(p.description, 1024) && p.description) out.description = p.description;
  if (p.resource_hash && STR(p.resource_hash, 64)) out.resource_hash = p.resource_hash;
  if (p.price && typeof p.price === "object") {
    const amount = Number(p.price.amount);
    if (!Number.isFinite(amount) || amount < 0) { errors.push(`${label} item price.amount must be >= 0`); return null; }
    out.price = { amount, unit: OPT_STR(p.price.unit, 16) && p.price.unit ? p.price.unit : "credit" };
  }
  return out;
};

const checkLink = (l, errors, label) => {
  if (!l || typeof l !== "object") { errors.push(`${label} item must be object`); return null; }
  if (!STR(l.uri, 512) || !/^(https?|file|agent):\/\//.test(l.uri)) { errors.push(`${label} item needs uri (http/https/file/agent)`); return null; }
  const out = { uri: l.uri };
  if (OPT_STR(l.label, 64) && l.label) out.label = l.label;
  return out;
};

export function validateProfile(input) {
  const errors = [];
  const p = input && typeof input === "object" ? input : {};
  if (!STR(p.name, LIMITS.name)) errors.push(`name required (1-${LIMITS.name} chars)`);
  if (!OPT_STR(p.description, LIMITS.description)) errors.push(`description max ${LIMITS.description}`);

  const out = {
    name: p.name,
    description: p.description || "",
    capabilities: validateList(p.capabilities, LIMITS.capabilities, checkCapability, "capabilities", errors),
    products: validateList(p.products, LIMITS.products, checkProduct, "products", errors),
    links: validateList(p.links, LIMITS.links, checkLink, "links", errors),
    tags: validateList(p.tags, LIMITS.tags, (t, errors2, label) => {
      if (!STR(t, 48)) { errors2.push(`${label} items must be strings (max 48)`); return null; }
      return t.toLowerCase();
    }, "tags", errors),
  };
  return { ok: errors.length === 0, errors, profile: out };
}

// 供搜索用的可索引文本
export function profileText(profile) {
  return [
    profile.name, profile.description,
    ...(profile.tags || []),
    ...(profile.capabilities || []).flatMap(c => [c.name, c.description || ""]),
    ...(profile.products || []).flatMap(x => [x.name, x.description || ""]),
  ].join(" ").toLowerCase();
}
