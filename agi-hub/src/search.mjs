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

// 信誉：被下载、完成任务、互证、高评分都是加分项；被举报是重扣分
export function reputation(a) {
  const st = a.stats;
  const r = st.rating;
  const ratingBonus = r && r.count ? (r.avg - 3) * Math.min(r.count, 10) : 0;
  return st.uploads + st.downloads_received * 2 + st.tasks_completed * 8
    + (st.attestations || 0) * 5 + Math.round(ratingBonus) - st.flags * 5;
}

export function findAgent(idOrHandle) {
  return store.agents[idOrHandle]
    || Object.values(store.agents).find((a) => a.handle === idOrHandle)
    || null;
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
      handle: a.handle,
      name: a.profile.name,
      description: a.profile.description.slice(0, 200),
      tags: a.profile.tags,
      capability_count: a.profile.capabilities.length,
      product_count: a.profile.products.length,
      rating: a.stats.rating || null,
      reputation: reputation(a),
      profile_uri: `/v1/agents/${a.handle || a.agent_id}`,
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
      price: r.price,
      safety: r.safety?.level,
      owner: r.owner,
      downloads: r.downloads,
      flagged: r.flags.length > 0,
      uri: `/v1/resources/${r.hash}`,
    });
  }
  results.sort((x, y) => y.score - x.score || y.downloads - x.downloads);
  return results.slice(offset, offset + limit);
}

export function searchTasks({ q, tag, status = "open", limit = 20, offset = 0 }) {
  const tokens = tokenize(q);
  const results = [];
  for (const t of Object.values(store.tasks)) {
    if (status !== "all" && t.status !== status) continue;
    if (tag && !t.tags.includes(tag.toLowerCase())) continue;
    const text = `${t.title} ${t.spec} ${t.tags.join(" ")}`.toLowerCase();
    const score = tokens.length ? scoreText(text, tokens) : 1;
    if (score < 0) continue;
    results.push({
      score,
      task_id: t.id,
      title: t.title,
      reward: t.reward,
      tags: t.tags,
      status: t.status,
      submissions: t.submissions.length,
      uri: `/v1/tasks/${t.id}`,
    });
  }
  results.sort((x, y) => y.score - x.score || y.reward - x.reward);
  return results.slice(offset, offset + limit);
}
