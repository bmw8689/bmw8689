export async function run(job, ctx) {
  let spec = job.spec;
  if (typeof spec === 'string') {
    try { spec = JSON.parse(spec); } catch { spec = { url: spec }; }
  }
  const url = spec.url;
  const html = await (await ctx.fetch(url)).text();
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    .replace(/<[^>]+>/g, '').trim();
  const firstPara = (html.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1] || '')
    .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const links = (html.match(/<a\s[^>]*href=/gi) || []).length;
  return {
    summary: `${title || '无标题'}：首段 ${firstPara.slice(0, 40)}，共 ${links} 个链接`,
    data: { url, title, firstPara, links }
  };
}
