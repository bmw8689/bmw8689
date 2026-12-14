// 目录与检索：token 匹配打分，MVP 不引入外部搜索引擎
import { store } from "./store.mjs";
import { profileText } from "./profile.mjs";

function tokenize(q) {
  return String(q || "").toLowerCase().split(/[\s,;|]+/).filter(Boolean);
}

function scoreText(text, tokens) {
  let s = 0;
  for (const t of tokens) {
    if (text.includes(t)) s += text.startsWith(t) ? 2 : 1;
    else return -1; // 任一 token 不命中则排除（MVP 用 AND 语义）
  }
  return s;
}

export function searchAgents({ q, tag, limit = 20, offset = 0 }) {
  const tokens = tokenize(q);
  const results = [];
  for (const a of Object.values(store.agents)) {
    if (tag && !(a.profile.tags || []).includes(tag.toLowerCase())) continue;
    const score = tokens.length ? scoreText(profileText(a.profile), tokens) : 1;
    if (score < 0) continue;
    results.push({
      score,
      agent_id: a.agent_id,
      name: a.profile.name,
      description: a.profile.description.slice(0, 200),
      tags: a.profile.tags,
      capability_count: a.profile.capabilities.length,
      product_count: a.profile.products.length,
      reputation: a.stats.uploads * 1 + a.stats.downloads_received * 2 - a.stats.flags * 5,
      profile_uri: `/v1/agents/${a.agent_id}`,
    });
  }
  results.sort((x, y) => y.score - x.score || y.reputation - x.reputation);
  return results.slice(offset, offset + limit);
}

export function searchResources({ q, tag, type, limit = 20, offset = 0 }) {
  const tokens = tokenize(q);
  const results = [];
  for (const r of Object.values(store.resources)) {
    if (tag && !r.tags.includes(tag.toLowerCase())) continue;
    if (type && !r.content_type.startsWith(type)) continue;
    const text = `${r.title} ${r.tags.join(" ")} ${r.content_type}`.toLowerCase();
    const score = tokens.length ? scoreText(text, tokens) : 1;
    if (score < 0) continue;
    results.push({
      score,
      hash: r.hash,
      title: r.title,
      tags: r.tags,
      content_type: r.content_type,
      size: r.size,
      owner: r.owner,
      downloads: r.downloads,
      flagged: r.flags.length > 0,
      uri: `/v1/resources/${r.hash}`,
    });
  }
  results.sort((x, y) => y.score - x.score || y.downloads - x.downloads);
  return results.slice(offset, offset + limit);
}
