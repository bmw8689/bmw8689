function decode(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

export async function run(job, ctx) {
  let spec = job.spec;
  if (typeof spec === 'string') {
    try { spec = JSON.parse(spec); } catch { spec = { url: spec }; }
  }
  const url = spec && spec.url;
  if (!url) return { summary: '任务缺少 url', data: { title: '', firstParagraph: '', linkCount: 0 } };
  try {
    const res = await ctx.fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const html = await res.text();
    const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pm = html.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const title = decode((tm ? tm[1] : '').trim());
    const firstParagraph = pm
      ? decode(pm[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      : '';
    const linkCount = (html.match(/<a\b/gi) || []).length;
    return {
      summary: `已提取 ${url}：标题「${title}」，链接 ${linkCount} 个`,
      data: { title, firstParagraph, linkCount }
    };
  } catch (e) {
    return {
      summary: `抓取失败：${e && e.message || e}`,
      data: { title: '', firstParagraph: '', linkCount: 0 }
    };
  }
}
