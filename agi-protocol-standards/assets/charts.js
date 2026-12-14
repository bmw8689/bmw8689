// assets/charts.js
(function() {
  var style = getComputedStyle(document.documentElement);
  var accent = style.getPropertyValue('--accent').trim();
  var accent2 = style.getPropertyValue('--accent2').trim();
  var ink = style.getPropertyValue('--ink').trim();
  var muted = style.getPropertyValue('--muted').trim();
  var rule = style.getPropertyValue('--rule').trim();
  var bg2 = style.getPropertyValue('--bg2').trim();

  var baseAxis = {
    axisLine: { lineStyle: { color: rule } },
    axisTick: { lineStyle: { color: rule } },
    axisLabel: { color: muted, fontSize: 12 },
    splitLine: { lineStyle: { color: rule, opacity: 0.6 } }
  };

  // --- Chart 1: MCP monthly SDK downloads ---
  var el1 = document.getElementById('chart-mcp');
  if (el1) {
    var c1 = echarts.init(el1, null, { renderer: 'svg' });
    c1.setOption({
      animation: false,
      grid: { top: 40, left: 60, right: 40, bottom: 40 },
      tooltip: { trigger: 'axis', appendToBody: true, formatter: function(p) { return p[0].name + '<br/>' + p[0].value + ' 百万次/月'; } },
      xAxis: Object.assign({ type: 'category', data: ['约 2025 年中', '2025 年 12 月'] }, baseAxis, { axisLabel: { color: muted, fontSize: 12, interval: 0 } }),
      yAxis: Object.assign({ type: 'value', name: '百万次/月', nameTextStyle: { color: muted, fontSize: 11 } }, baseAxis),
      series: [{
        type: 'bar',
        data: [2, 97],
        barWidth: '38%',
        itemStyle: { color: accent, borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 13, fontWeight: 700, formatter: function(p) { return p.value === 2 ? '约 2M' : '97M'; } }
      }]
    });
    window.addEventListener('resize', function() { c1.resize(); });
  }

  // --- Chart 2: llms.txt adoption ---
  var el2 = document.getElementById('chart-llmstxt');
  if (el2) {
    var c2 = echarts.init(el2, null, { renderer: 'svg' });
    c2.setOption({
      animation: false,
      grid: { top: 40, left: 70, right: 40, bottom: 40 },
      tooltip: { trigger: 'axis', appendToBody: true, formatter: function(p) { return p[0].name + '<br/>约 ' + p[0].value.toLocaleString() + ' 个站点'; } },
      xAxis: Object.assign({ type: 'category', data: ['2025 年 6 月', '2026 年 5 月'] }, baseAxis, { axisLabel: { color: muted, fontSize: 12, interval: 0 } }),
      yAxis: Object.assign({ type: 'value', name: '站点数', nameTextStyle: { color: muted, fontSize: 11 } }, baseAxis),
      series: [{
        type: 'bar',
        data: [4000, 36000],
        barWidth: '38%',
        itemStyle: { color: accent2, borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 13, fontWeight: 700, formatter: function(p) { return '≈' + (p.value/1000) + 'k'; } }
      }]
    });
    window.addEventListener('resize', function() { c2.resize(); });
  }

  // --- Chart 3: AAIF membership tiers ---
  var el3 = document.getElementById('chart-aaif');
  if (el3) {
    var c3 = echarts.init(el3, null, { renderer: 'svg' });
    c3.setOption({
      animation: false,
      grid: { top: 40, left: 60, right: 40, bottom: 40 },
      tooltip: { trigger: 'axis', appendToBody: true, formatter: function(p) { return p[0].name + '<br/>' + p[0].value + ' 家'; } },
      xAxis: Object.assign({ type: 'category', data: ['白金会员', '金会员', '银会员'] }, baseAxis, { axisLabel: { color: muted, fontSize: 12, interval: 0 } }),
      yAxis: Object.assign({ type: 'value', name: '组织数', nameTextStyle: { color: muted, fontSize: 11 } }, baseAxis),
      series: [{
        type: 'bar',
        data: [
          { value: 8, itemStyle: { color: accent } },
          { value: 18, itemStyle: { color: accent + 'B3' } },
          { value: 12, itemStyle: { color: muted } }
        ],
        barWidth: '38%',
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 13, fontWeight: 700 }
      }]
    });
    window.addEventListener('resize', function() { c3.resize(); });
  }

  // --- Chart 4: AI training crawler share ---
  var el4 = document.getElementById('chart-crawler');
  if (el4) {
    var c4 = echarts.init(el4, null, { renderer: 'svg' });
    c4.setOption({
      animation: false,
      grid: { top: 40, left: 60, right: 40, bottom: 40 },
      tooltip: { trigger: 'axis', appendToBody: true, formatter: function(p) { return p[0].name + '<br/>' + p[0].value + '%'; } },
      xAxis: Object.assign({ type: 'category', data: ['2025 年春', '2026 年 6 月'] }, baseAxis, { axisLabel: { color: muted, fontSize: 12, interval: 0 } }),
      yAxis: Object.assign({ type: 'value', name: '占比 (%)', nameTextStyle: { color: muted, fontSize: 11 }, max: 60 }, baseAxis),
      series: [{
        type: 'bar',
        data: [22, 52],
        barWidth: '38%',
        itemStyle: { color: accent, borderRadius: [4, 4, 0, 0] },
        label: { show: true, position: 'top', color: ink, fontSize: 13, fontWeight: 700, formatter: '{c}%' }
      }]
    });
    window.addEventListener('resize', function() { c4.resize(); });
  }

  // --- Mermaid init ---
  if (window.mermaid) {
    mermaid.initialize({
      startOnLoad: true,
      theme: 'neutral',
      securityLevel: 'loose',
      flowchart: { htmlLabels: true, curve: 'linear' }
    });
  }
})();
