/* 复盘报告：指标、资产曲线、持仓、流水与导出 */
(function () {
  'use strict';
  var U = SB.ui, M = SB.market, E = SB.engine;
  var C = { up: '#C0453B', down: '#2E7D5B', muted: '#6A7280', faint: '#9AA0A8', rule: '#EFEBE2', accent: '#1E3A5F', gold: '#B07A2E' };
  var S = null, rvCurve, rvMark;

  function $(id) { return document.getElementById(id); }

  SB.market.load().then(function () {
    E.init();
    S = E.load();
    U.header('review');
    if (!S) {
      U.requireSession();
      return;
    }

    // 自动加载 setup 页预设的策略（独立跑，公平对比）
    if (S._presetStrats && S._presetStrats.length && window.SB.strategy) {
      S._presetStrats.slice(0, 4).forEach(function (ps, i) {
        try {
          var r = SB.strategy.run(ps.plan);
          STRATS.push({ plan: ps.plan, result: r, equity: r.equity, color: ps.color || CURVE_COLORS[i] });
        } catch (e) { /* 某条策略跑失败不阻塞 */ }
      });
    }

    $('rvSub').textContent = S.startDate + ' → ' + S.date + ' · 初始本金 ' + U.money(S.initCash) +
      ' · ' + E.metrics().days + ' 天';
    rvCurve = echarts.init($('rvCurve'));
    rvMark = echarts.init($('rvMark'));
    render();
    renderStratList(); // 预设策略 chip 也显示
    window.addEventListener('resize', function () { rvCurve.resize(); rvMark.resize(); });
  }).catch(function (e) {
    U.loadFail(e);
  });

  function maxDrawdown(eq) {
    var peak = -Infinity, dd = 0;
    eq.forEach(function (x) {
      if (x.v > peak) peak = x.v;
      var d = peak ? x.v / peak - 1 : 0;
      if (d < dd) dd = d;
    });
    return dd;
  }

  function render() {
    var m = E.metrics();
    var eq = E.equity();
    var rep = replay();
    var dd = maxDrawdown(eq);
    var fees = S.trades.reduce(function (a, t) { return a + t.fee; }, 0);

    $('kpis').innerHTML = [
      ['期末总资产', U.money(m.total), S.date, null],
      ['<span class="gloss" data-term="total_ret">累计收益<span class="info-i">ⓘ</span></span>', U.pct(m.ret), '本金 ' + U.money(S.initCash), 'ret'],
      ['<span class="gloss" data-term="cagr">年化收益<span class="info-i">ⓘ</span></span>', m.cagr === null ? '--' : U.pct(m.cagr), m.days + ' 天', 'cagr'],
      ['<span class="gloss" data-term="mdd">最大回撤<span class="info-i">ⓘ</span></span>', (Math.abs(dd) * 100).toFixed(2) + '%', '按日资产曲线', 'dd'],
      ['累计分红', U.money(m.div), '税后 ' + S.divs.length + ' 笔', null]
    ].map(function (k) {
      var color = k[3] === 'ret' ? U.cls(m.ret) : (k[3] === 'cagr' ? U.cls(m.cagr || 0) : (k[3] === 'dd' && dd < 0 ? 'down' : ''));
      return '<div class="kpi"><span>' + k[0] + '</span><b class="' + color + '">' + k[1] + '</b><em>' + k[2] + '</em></div>';
    }).join('');

    renderCurve(eq, rep);
    renderYears(eq);
    renderStyle(rep);
    renderOps(rep);
    renderMark(m, fees);
    renderHoldings();
    renderDivs();
    renderTrades();

    $('expJson').onclick = function () {
      U.download('snowball-' + S.startDate + '-' + S.date + '.json', JSON.stringify(S, null, 2), 'application/json');
    };
    $('expCsv').onclick = exportCsv;
    $('printBtn').onclick = function () { window.print(); };
    $('restart').onclick = function () {
      if (!confirm('确定结束当前复盘并重新开始？本机记录将被清除。')) return;
      E.clear();
      location.href = 'setup.html';
    };
    $('openStrat').onclick = openStratDialog;
  }

  var KIND = { open: '建仓', add: '加仓', cut: '减仓', close: '清仓' };
  var STRATS = []; // 已添加的自动策略 [{plan, result}]
  var CURVE_COLORS = ['#6B8FB8', '#8B6E5A', '#4A8F6A', '#A57989']; // 蓝、棕、绿、粉（避开深蓝#1E3A5F和铜金#B07A2E）

  /* 条件文案：PB/PE 越低越便宜，股息率越高越便宜 */
  function condText(conds, logic, isSell) {
    if (!conds || !conds.length) return '—';
    var label = { pb: 'PB', pe: 'PE', dy: '股息率' };
    return conds.map(function (c) {
      var op = c.m === 'dy' ? (isSell ? ' ≤ ' : ' ≥ ') : (isSell ? ' ≥ ' : ' ≤ ');
      return (label[c.m] || c.m) + op + c.v + (c.m === 'dy' ? '%' : '');
    }).join(logic === 'all' ? ' 且 ' : ' 或 ');
  }

  function days(a, b) {
    return Math.max(1, Math.round((new Date(b) - new Date(a)) / 86400000));
  }

  /* 统一 x 轴：用户账户与各策略 equity 日期的并集（排序去重）。
     setup 直接跳 review 时用户账户只有建仓日 1 个点，若把策略曲线对齐到这 1 天，
     所有线都会被压成单点而画不出；改用并集后策略完整曲线才能正常展示。 */
  function buildCats() {
    var set = Object.create(null);
    (E.equity() || []).forEach(function (p) { set[p.d] = 1; });
    STRATS.forEach(function (s) {
      (s.equity || []).forEach(function (p) { set[p.d] = 1; });
    });
    return Object.keys(set).sort();
  }
  // 把 [{d,v}] 序列映射到统一 cats，缺失日向前取最近值（开头无值留 null）
  function mapToCats(seriesEq, cats) {
    var map = Object.create(null);
    (seriesEq || []).forEach(function (p) { map[p.d] = p.v; });
    var out = [];
    var last = null;
    cats.forEach(function (d) {
      if (map[d] !== undefined) last = map[d];
      out.push(last);
    });
    return out;
  }

  /* 回放成交：区分建仓/加仓/减仓/清仓，并按移动加权成本算出每笔已实现盈亏 */
  function replay() {
    var hold = {}, events = [], rounds = [];
    S.trades.forEach(function (t) {
      var s = hold[t.code] || (hold[t.code] = { shares: 0, cost: 0, open: null, pnl: 0 });
      var before = s.shares, kind, realized = 0;
      if (t.side === 'buy') {
        if (before === 0) { kind = 'open'; s.open = t.date; s.pnl = 0; }
        else kind = 'add';
        s.shares += t.qty;
        s.cost += t.amount + t.fee;
      } else {
        var avg = s.shares ? s.cost / s.shares : 0;
        realized = (t.amount - t.fee) - avg * t.qty;
        s.pnl += realized;
        kind = (before - t.qty <= 0) ? 'close' : 'cut';
        s.cost -= avg * t.qty;
        s.shares -= t.qty;
        if (kind === 'close') {
          rounds.push({ code: t.code, name: t.name, open: s.open, close: t.date, pnl: s.pnl });
          s.pnl = 0;
          s.open = null;
        }
      }
      events.push({
        date: t.date, code: t.code, name: t.name, side: t.side, kind: kind,
        qty: t.qty, amount: t.amount, price: t.price, cur: t.cur,
        fx: t.fx, realized: realized, sharesAfter: s.shares
      });
    });
    return { events: events, rounds: rounds };
  }

  function benchAt(date) {
    var total = 0, n = 0;
    S.initialWatch.forEach(function (code) {
      if (!M.listed(code, S.startDate)) return;
      var a = M.barAt(code, S.startDate), b = M.barAt(code, date);
      if (!a || !b) return;
      total += M.adjustedClose(code, b.idx, 'qfq') / M.adjustedClose(code, a.idx, 'qfq') - 1;
      n++;
    });
    return n ? S.initCash * (1 + total / n) : S.initCash;
  }

  /* 分年度收益：按自然年切净值曲线，首尾年份可能不完整 */
  function yearlyReturns(eq) {
    if (!eq.length) return [];
    var groups = {}, years = [];
    eq.forEach(function (p) {
      var y = p.d.slice(0, 4);
      if (!groups[y]) { groups[y] = []; years.push(y); }
      groups[y].push(p);
    });
    years.sort();

    var rows = [];
    var baseAcc = eq[0].v;
    var baseBench = benchAt(S.startDate);
    var firstYear = years[0], lastYear = years[years.length - 1];
    years.forEach(function (y) {
      var arr = groups[y];
      var last = arr[arr.length - 1];
      var benchEnd = benchAt(last.d);
      var acc = baseAcc ? last.v / baseAcc - 1 : null;
      var bench = baseBench ? benchEnd / baseBench - 1 : null;
      rows.push({
        year: y, acc: acc, bench: bench,
        excess: acc !== null && bench !== null ? acc - bench : null,
        partial: (y === firstYear && S.startDate.slice(5) !== '01-01') ||
                 (y === lastYear && S.date.slice(5) !== '12-31')
      });
      baseAcc = last.v;
      baseBench = benchEnd;
    });
    return rows;
  }

  function renderYears(eq) {
    var rows = yearlyReturns(eq);
    if (!rows.length) return;
    var maxAbs = 0;
    rows.forEach(function (r) {
      [r.acc, r.bench].forEach(function (v) {
        if (v !== null && isFinite(v)) maxAbs = Math.max(maxAbs, Math.abs(v));
      });
    });
    maxAbs = maxAbs || 1;

    var up = 0, down = 0, best = null, worst = null;
    rows.forEach(function (r) {
      if (r.acc === null) return;
      if (r.acc > 0) up++; else if (r.acc < 0) down++;
      if (!best || r.acc > best.acc) best = r;
      if (!worst || r.acc < worst.acc) worst = r;
    });

    $('yearGrid').innerHTML = rows.map(function (r) {
      var w = Math.max(3, Math.abs(r.acc || 0) / maxAbs * 100);
      return '<div class="yb-item">' +
        '<div class="yb-top"><span>' + r.year + (r.partial ? '<i>未完整</i>' : '') + '</span>' +
        '<b class="' + U.cls(r.acc) + '">' + U.pct(r.acc) + '</b></div>' +
        '<div class="yb-bar"><i class="' + U.cls(r.acc) + '" style="width:' + w.toFixed(1) + '%"></i></div>' +
        '<div class="yb-sub"><span>基准 ' + U.pct(r.bench) + '</span>' +
        '<span class="' + U.cls(r.excess) + '">超额 ' + U.pct(r.excess) + '</span></div>' +
        '</div>';
    }).join('');

    $('yearFoot').innerHTML =
      '<span>盈利 <b>' + up + '</b> 年 · 亏损 <b>' + down + '</b> 年</span>' +
      (best ? '<span>最佳 <b>' + best.year + '</b> <em class="' + U.cls(best.acc) + '">' + U.pct(best.acc) + '</em></span>' : '') +
      (worst ? '<span>最差 <b>' + worst.year + '</b> <em class="' + U.cls(worst.acc) + '">' + U.pct(worst.acc) + '</em></span>' : '');
  }

  function renderCurve(eq, rep) {
    if (!eq.length) return;
    var cats = buildCats();
    var idx = {};
    cats.forEach(function (d, i) { idx[d] = i; });
    var nav = mapToCats(eq, cats);
    var bench = cats.map(function (d) { return benchAt(d); });

    // 策略曲线：动态拼进 series
    var stratSeries = STRATS.slice(0, 4).map(function (s, i) {
      return {
        name: s.plan.name, type: 'line', xAxisIndex: 0, yAxisIndex: 0,
        data: mapToCats(s.equity, cats), symbol: 'none',
        lineStyle: { width: 1.3, color: CURVE_COLORS[i % CURVE_COLORS.length], type: 'solid' }
      };
    });
    var legendData = ['我的账户', '等权买入持有'].concat(STRATS.slice(0, 4).map(function (s) { return s.plan.name; }))
      .concat(['买卖点', '加仓', '减仓']);

    var flowIn = cats.map(function () { return 0; });
    var flowOut = cats.map(function () { return 0; });
    var marks = [];
    rep.events.forEach(function (e) {
      var i = idx[e.date];
      if (i === undefined) return;
      var up = e.side === 'buy';
      if (up) flowIn[i] += e.amount; else flowOut[i] -= e.amount;
      marks.push({
        value: [e.date, nav[i]],
        name: e.name,
        symbol: 'triangle',
        symbolRotate: up ? 0 : 180,
        symbolSize: (e.kind === 'open' || e.kind === 'close') ? 10 : 7,
        itemStyle: { color: up ? C.up : C.down },
        label: {
          show: true, position: up ? 'bottom' : 'top',
          fontSize: 8.5, color: up ? C.up : C.down,
          formatter: e.name.length > 4 ? e.name.slice(0, 4) : e.name
        },
        ext: e
      });
    });

    $('curveTag').textContent = '基准 ' + U.money(E.benchmark()) +
      ' · 超额 ' + U.pct(E.benchmark() ? E.metrics().total / E.benchmark() - 1 : 0) +
      ' · 全部 ' + cats.length + ' 个交易日 · ' + rep.events.length + ' 个买卖点';

    rvCurve.setOption({
      animation: false,
      grid: [
        { left: 56, right: 16, top: 28, height: '54%' },
        { left: 56, right: 16, top: '73%', height: '15%' }
      ],
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      dataZoom: [
        { type: 'inside', xAxisIndex: [0, 1], start: 0, end: 100, zoomOnMouseWheel: true, moveOnMouseMove: true }
      ],
      tooltip: {
        trigger: 'axis', backgroundColor: '#fff', borderColor: '#E3DED3',
        textStyle: { color: '#1C2126', fontSize: 11 },
        formatter: function (ps) {
          var s = '<b>' + ps[0].axisValue + '</b>';
          ps.forEach(function (p) {
            if (p.seriesName === '买卖点') {
              var e = p.data && p.data.ext;
              if (!e) return;
              s += '<br>' + p.marker + '<b>' + KIND[e.kind] + '</b> ' + U.esc(e.name) +
                ' · ' + e.qty.toLocaleString('en-US') + ' 股 @ ' + U.px(e.price, e.cur);
              if (e.side === 'sell') s += ' · 实现 <b class="' + U.cls(e.realized) + '">' + U.money(e.realized) + '</b>';
            } else if (p.seriesName === '加仓' || p.seriesName === '减仓') {
              if (!p.value) return;
              s += '<br>' + p.marker + p.seriesName + '：' + U.money(Math.abs(p.value));
            } else if (typeof p.value === 'number') {
              s += '<br>' + p.marker + p.seriesName + '：' + U.money(p.value);
            }
          });
          return s;
        }
      },
      legend: {
        top: 0, right: 0, icon: 'roundRect', itemWidth: 9, itemHeight: 9,
        textStyle: { fontSize: 10, color: C.muted },
        data: legendData
      },
      xAxis: [
        {
          type: 'category', gridIndex: 0, data: cats,
          axisLine: { lineStyle: { color: C.rule } }, axisTick: { show: false },
          axisLabel: { show: false }
        },
        {
          type: 'category', gridIndex: 1, data: cats,
          axisLine: { lineStyle: { color: C.rule } }, axisTick: { show: false },
          axisLabel: { fontSize: 9, color: C.faint, hideOverlap: true }
        }
      ],
      yAxis: [
        {
          type: 'value', gridIndex: 0, scale: true,
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { fontSize: 9, color: C.faint, formatter: function (v) { return (v / 1e4).toFixed(0) + '万'; } },
          splitLine: { lineStyle: { color: C.rule, type: 'dashed' } }
        },
        {
          type: 'value', gridIndex: 1, splitNumber: 2,
          axisLine: { show: false }, axisTick: { show: false },
          axisLabel: { fontSize: 8, color: C.faint, formatter: function (v) { return Math.abs(v) >= 1e4 ? (v / 1e4).toFixed(0) + '万' : ''; } },
          splitLine: { show: false }
        }
      ],
      series: [
        {
          name: '我的账户', type: 'line', xAxisIndex: 0, yAxisIndex: 0,
          data: nav, symbol: 'none', z: 3,
          lineStyle: { width: 1.8, color: C.accent },
          areaStyle: { color: 'rgba(30,58,95,.06)' }
        },
        {
          name: '等权买入持有', type: 'line', xAxisIndex: 0, yAxisIndex: 0,
          data: bench, symbol: 'none',
          lineStyle: { width: 1.2, color: C.gold, type: 'dashed' }
        }
      ].concat(stratSeries).concat([
        {
          name: '买卖点', type: 'scatter', xAxisIndex: 0, yAxisIndex: 0,
          data: marks, z: 10,
          labelLayout: { hideOverlap: true }
        },
        {
          name: '加仓', type: 'bar', xAxisIndex: 1, yAxisIndex: 1,
          data: flowIn, barMaxWidth: 8, itemStyle: { color: C.up }
        },
        {
          name: '减仓', type: 'bar', xAxisIndex: 1, yAxisIndex: 1,
          data: flowOut, barMaxWidth: 8, itemStyle: { color: C.down }
        }
      ])
    }, true);
  }

  function renderStyle(rep) {
    var m = E.metrics();
    var eq = E.equity();
    var years = Math.max(0.08, m.days / 365);

    /* 现金随时间的变化：用于还原股票仓位 */
    var deltas = S.trades.map(function (t) {
      return { d: t.date, v: t.side === 'buy' ? -(t.amount + t.fee) : (t.amount - t.fee) };
    }).concat(S.divs.map(function (d) { return { d: d.date, v: d.net }; }))
      .sort(function (a, b) { return a.d < b.d ? -1 : a.d > b.d ? 1 : 0; });

    var di = 0, cash = S.initCash;
    var sumAll = 0, nAll = 0, sumPost = 0, nPost = 0;
    var eqMap = {};
    var firstBuy = null;
    rep.events.forEach(function (e) { if (!firstBuy) firstBuy = e.date; });
    eq.forEach(function (p) {
      while (di < deltas.length && deltas[di].d <= p.d) { cash += deltas[di].v; di++; }
      eqMap[p.d] = p.v;
      var sr = p.v > 0 ? 1 - cash / p.v : 0;
      if (sr < 0) sr = 0;
      if (sr > 1) sr = 1;
      sumAll += sr; nAll++;
      if (firstBuy && p.d >= firstBuy) { sumPost += sr; nPost++; }
    });
    var avgStock = nAll ? sumAll / nAll : 0;
    var avgPost = nPost ? sumPost / nPost : avgStock;
    var finalCashRatio = m.total > 0 ? m.cash / m.total : 0;

    /* 最高单票权重：在每次成交日按成交后股数估算 */
    var maxW = 0, maxWName = '';
    rep.events.forEach(function (e) {
      var total = eqMap[e.date];
      if (!total) return;
      var st = M.stock(e.code);
      if (!e.sharesAfter) return;
      var px = M.priceAt(e.code, e.date) || e.price;
      var mv = e.sharesAfter * px * M.toCNY(1, st.currency, e.date);
      if (mv / total > maxW) { maxW = mv / total; maxWName = e.name; }
    });

    var turnover = S.trades.reduce(function (a, t) { return a + t.amount; }, 0);
    var yearTurnover = turnover / years / Math.max(1, (S.initCash + m.total) / 2);

    var wins = rep.rounds.filter(function (r) { return r.pnl > 0; });
    var losses = rep.rounds.filter(function (r) { return r.pnl < 0; });
    var winRate = rep.rounds.length ? wins.length / rep.rounds.length : null;
    var avgWin = wins.length ? wins.reduce(function (a, r) { return a + r.pnl; }, 0) / wins.length : 0;
    var avgLoss = losses.length ? losses.reduce(function (a, r) { return a + r.pnl; }, 0) / losses.length : 0;
    var pf = avgLoss ? Math.abs(avgWin / avgLoss) : (avgWin ? Infinity : null);
    var holdDays = rep.rounds.length
      ? Math.round(rep.rounds.reduce(function (a, r) { return a + days(r.open, r.close); }, 0) / rep.rounds.length)
      : null;

    /* 风格标签 */
    var tags = [];
    if (avgPost >= 0.8) tags.push(['建仓后接近满仓', 'hi']);
    else if (avgPost >= 0.5) tags.push(['建仓后均衡仓位', '']);
    else if (avgPost >= 0.2) tags.push(['轻仓试探', 'warn']);
    else tags.push(['极度耐心·长期持币', 'warn']);

    if (maxW >= 0.4) tags.push(['集中持股', 'hi']);
    else if (maxW >= 0.22) tags.push(['适度分散', '']);
    else tags.push(['高度分散', '']);

    var perYear = S.trades.length / years;
    if (perYear >= 10) tags.push(['高频调仓', 'warn']);
    else if (perYear >= 3) tags.push(['适度交易', '']);
    else tags.push(['低频长期持有', 'hi']);

    if (winRate !== null) {
      if (winRate >= 0.6) tags.push(['胜率偏高', 'hi']);
      else if (winRate <= 0.35) tags.push(['胜率偏低', 'warn']);
    }
    if (pf !== null && pf >= 2) tags.push(['盈亏比优秀', 'hi']);
    if (finalCashRatio >= 0.5) tags.push(['现金尚未部署完', 'warn']);

    var items = [
      ['平均股票仓位', (avgStock * 100).toFixed(1) + '%', '全程'],
      ['建仓后仓位', (avgPost * 100).toFixed(1) + '%', '首次买入起'],
      ['最高单票权重', (maxW * 100).toFixed(1) + '%', maxWName || '--'],
      ['<span class="gloss" data-term="turnover">年化换手率<span class="info-i">ⓘ</span></span>', (yearTurnover * 100).toFixed(0) + '%', S.trades.length + ' 笔'],
      ['<span class="gloss" data-term="winrate">已实现胜率<span class="info-i">ⓘ</span></span>', winRate === null ? '--' : (winRate * 100).toFixed(0) + '%', rep.rounds.length + ' 次清仓'],
      ['<span class="gloss" data-term="pl_ratio">盈亏比<span class="info-i">ⓘ</span></span>', pf === null ? '--' : (pf === Infinity ? '∞' : pf.toFixed(2)), '平均盈利 / 平均亏损'],
      ['平均持有', holdDays === null ? '--' : holdDays + ' 天', '已清仓回合'],
      ['期末现金占比', (finalCashRatio * 100).toFixed(1) + '%', U.money(m.cash)]
    ];

    $('rvStyle').innerHTML =
      '<h3>策略风格总结 <span>' + S.startDate + ' → ' + S.date + ' · ' + years.toFixed(1) + ' 年</span></h3>' +
      '<div class="sty-tags">' + tags.map(function (t) {
        return '<span class="sty-tag ' + t[1] + '">' + t[0] + '</span>';
      }).join('') + '</div>' +
      '<div class="sty-grid">' + items.map(function (it) {
        return '<div class="sty-item"><span>' + it[0] + '</span><b>' + it[1] + '</b>' +
          '<span>' + it[2] + '</span></div>';
      }).join('') + '</div>' +
      '<p class="sty-note">全程股票仓位 <b>' + (avgStock * 100).toFixed(1) + '%</b>，首次买入后平均 <b>' +
      (avgPost * 100).toFixed(1) + '%</b>。共 <b>' + S.trades.length + '</b> 笔成交、覆盖 <b>' +
      Object.keys(rep.events.reduce(function (o, e) { o[e.code] = 1; return o; }, {})).length +
      '</b> 只标的，年化换手约 <b>' + (yearTurnover * 100).toFixed(0) + '%</b>。' +
      (winRate === null ? '尚未产生完整清仓回合，风格判定偏重仓位与节奏。' :
        '已清仓 <b>' + rep.rounds.length + '</b> 次，胜率 <b>' + (winRate * 100).toFixed(0) +
        '%</b>，盈亏比 <b>' + (pf === Infinity ? '∞' : pf.toFixed(2)) + '</b>，平均持有 <b>' +
        holdDays + '</b> 天。') +
      (finalCashRatio >= 0.5 ? ' 期末仍有 <b>' + (finalCashRatio * 100).toFixed(0) + '%</b> 现金未部署，资金效率还有提升空间。' : '') +
      '</p>';
  }

  function valAt(code, date) {
    var vs = M.valuationSeries(code, date);
    if (!vs.length) return null;
    var v = vs[vs.length - 1];
    return v && (v.pe || v.pb) ? v : null;
  }

  /* 主要操作复盘：建仓、清仓必列；加减仓超过当时总资产 5% 才算主要 */
  function renderOps(rep) {
    var eqMap = {};
    E.equity().forEach(function (p) { eqMap[p.d] = p.v; });
    var openAt = {}, invested = {}, roundPnl = {}, majors = [], small = 0;

    rep.events.forEach(function (e) {
      var pv = eqMap[e.date] || 0;
      var w = pv > 0 ? e.amount / pv : 0;
      var major = e.kind === 'open' || e.kind === 'close' || w >= 0.05;
      if (!major) { small++; return; }

      var note = '';
      if (e.kind === 'open') {
        openAt[e.code] = e.date;
        invested[e.code] = e.amount + e.fee;
        roundPnl[e.code] = 0;
        note = '首次建仓，动用当时总资产的 <b>' + (w * 100).toFixed(1) + '%</b>';
        var v = valAt(e.code, e.date);
        if (v) {
          var kv = [];
          if (v.pe) kv.push('PE <b>' + v.pe.toFixed(1) + '</b> 倍');
          if (v.pb) kv.push('PB <b>' + v.pb.toFixed(2) + '</b> 倍');
          if (kv.length) note += '，成交价对应 ' + kv.join('、');
        }
      } else if (e.kind === 'add') {
        invested[e.code] = (invested[e.code] || 0) + e.amount + e.fee;
        note = '加仓至 <b>' + e.sharesAfter.toLocaleString('en-US') + '</b> 股，累计投入 <b>' + U.money(invested[e.code]) + '</b>';
      } else if (e.kind === 'cut') {
        roundPnl[e.code] = (roundPnl[e.code] || 0) + e.realized;
        note = '减仓，回笼 <b>' + U.money(e.amount) + '</b>，剩余 <b>' + e.sharesAfter.toLocaleString('en-US') + '</b> 股';
      } else {
        roundPnl[e.code] = (roundPnl[e.code] || 0) + e.realized;
        var hold = openAt[e.code] ? days(openAt[e.code], e.date) : null;
        var basis = invested[e.code] || (e.amount - e.realized);
        var pct = basis > 0 ? roundPnl[e.code] / basis : 0;
        note = '清仓离场' + (hold ? '，持有 <b>' + hold + '</b> 天' : '') +
          '，累计实现 <b class="' + U.cls(roundPnl[e.code]) + '">' + U.money(roundPnl[e.code]) +
          '</b>（<b class="' + U.cls(pct) + '">' + U.pct(pct) + '</b>）';
        delete openAt[e.code]; delete invested[e.code]; delete roundPnl[e.code];
      }

      majors.push({ e: e, w: w, note: note });
    });

    $('opTag').textContent = majors.length + ' 笔主要操作' +
      (small ? ' · 另有 ' + small + ' 笔小额调仓未列出' : '');
    if (!majors.length) {
      $('opBody').innerHTML = '<div class="empty">期间没有成交记录。</div>';
      return;
    }
    $('opBody').innerHTML = majors.map(function (o) {
      var e = o.e, buy = e.side === 'buy';
      return '<div class="op-row">' +
        '<div class="op-when"><b>' + e.date + '</b><span class="tag' + (buy ? '' : ' sell') + '">' +
          KIND[e.kind] + '</span></div>' +
        '<div class="op-main"><span class="t">' + U.esc(e.name) + '</span>' +
          '<span class="q">' + (buy ? '买入' : '卖出') + ' ' + e.qty.toLocaleString('en-US') +
          ' 股 @ ' + U.px(e.price, e.cur) + '</span>' +
          '<div class="op-note">' + o.note + '</div></div>' +
        '<div class="op-amt">' + U.money(e.amount) + '</div>' +
      '</div>';
    }).join('');
  }

  function renderMark(m, fees) {
    var pricePnl = m.total - S.initCash - m.div + fees;
    var rows = [
      { name: '价差收益', value: pricePnl, color: pricePnl >= 0 ? C.up : C.down },
      { name: '税后分红', value: m.div, color: C.gold },
      { name: '交易费用', value: -fees, color: C.faint }
    ];
    rvMark.setOption({
      animation: false,
      grid: { left: 72, right: 30, top: 20, bottom: 16 },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'shadow' }, backgroundColor: '#fff', borderColor: '#E3DED3',
        textStyle: { color: '#1C2126', fontSize: 11 },
        formatter: function (ps) { return ps[0].name + '：' + U.money(ps[0].value); }
      },
      xAxis: { type: 'value', scale: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { fontSize: 9, color: C.faint, formatter: function (v) { return Math.abs(v) >= 1e4 ? (v / 1e4).toFixed(0) + '万' : Math.round(v).toLocaleString('en-US'); } }, splitLine: { lineStyle: { color: C.rule, type: 'dashed' } } },
      yAxis: { type: 'category', data: rows.map(function (r) { return r.name; }), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { fontSize: 11, color: C.ink } },
      series: [{
        type: 'bar', data: rows.map(function (r) { return { value: +r.value.toFixed(0), itemStyle: { color: r.color, borderRadius: [0, 3, 3, 0] } }; }),
        barWidth: 18,
        label: { show: true, position: 'right', fontSize: 10, color: C.muted, formatter: function (p) { return U.short(p.value); } }
      }]
    }, true);
  }

  function renderHoldings() {
    var codes = Object.keys(S.pos).filter(function (c) { return S.pos[c].shares > 0; });
    var totalMv = E.marketValue(S.date);
    $('holdTag').textContent = codes.length + ' 只 · 市值 ' + U.money(totalMv);
    if (!codes.length) {
      $('holdBody').innerHTML = '<div class="empty">期末无持仓。</div>';
      return;
    }
    codes.sort(function (a, b) { return E.shares(b) - E.shares(a); });
    $('holdBody').innerHTML = '<table><thead><tr><th>标的</th><th class="n">股数</th><th class="n">成本(¥)</th><th class="n">现价</th><th class="n">市值(¥)</th><th class="n">盈亏</th><th class="n">占比</th></tr></thead><tbody>' +
      codes.map(function (code) {
        var st = M.stock(code), p = S.pos[code];
        var px = M.priceAt(code, S.date) || 0;
        var mv = p.shares * px * M.toCNY(1, st.currency, S.date);
        var pnl = mv - p.cost;
        return '<tr><td><b>' + U.esc(st.name) + '</b><br><span class="small mono">' + code + '</span></td>' +
          '<td class="n">' + p.shares.toLocaleString('en-US') + '</td>' +
          '<td class="n">' + (p.cost / p.shares).toFixed(2) + '</td>' +
          '<td class="n">' + U.px(px, st.currency) + '</td>' +
          '<td class="n">' + Math.round(mv).toLocaleString('en-US') + '</td>' +
          '<td class="n ' + U.cls(pnl) + '">' + (pnl >= 0 ? '+' : '-') + Math.round(Math.abs(pnl)).toLocaleString('en-US') + '</td>' +
          '<td class="n">' + (totalMv ? (mv / totalMv * 100).toFixed(1) : '0.0') + '%</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderDivs() {
    var ds = S.divs.slice().reverse();
    $('divTag').textContent = ds.length + ' 笔';
    if (!ds.length) {
      $('divBody').innerHTML = '<div class="empty">期间没有分红记录。</div>';
      return;
    }
    $('divBody').innerHTML = '<table><thead><tr><th>除权日</th><th>标的</th><th class="n">每股</th><th class="n">股数</th><th class="n">税后(¥)</th><th class="n">复投</th></tr></thead><tbody>' +
      ds.map(function (d) {
        return '<tr><td class="mono">' + d.date + '</td><td>' + U.esc(d.name) + '</td>' +
          '<td class="n">' + d.dps.toFixed(3) + '</td>' +
          '<td class="n">' + d.qty.toLocaleString('en-US') + '</td>' +
          '<td class="n">' + Math.round(d.net).toLocaleString('en-US') + '</td>' +
          '<td class="n">' + (d.shares ? d.shares.toLocaleString('en-US') : '--') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function renderTrades() {
    var ts = S.trades.slice().reverse();
    $('tradeTag').textContent = ts.length + ' 笔';
    if (!ts.length) {
      $('tradeBody').innerHTML = '<div class="empty">期间没有成交。</div>';
      return;
    }
    $('tradeBody').innerHTML = '<table><thead><tr><th>日期</th><th>标的</th><th>方向</th><th class="n">股数</th><th class="n">价格</th><th class="n">费用(¥)</th><th class="n">金额(¥)</th></tr></thead><tbody>' +
      ts.map(function (t) {
        return '<tr><td class="mono">' + t.date + '</td><td>' + U.esc(t.name) + '</td>' +
          '<td class="' + (t.side === 'buy' ? 'up' : 'down') + '">' + (t.side === 'buy' ? '买入' : '卖出') + '</td>' +
          '<td class="n">' + t.qty.toLocaleString('en-US') + '</td>' +
          '<td class="n">' + U.px(t.price, t.cur) + '</td>' +
          '<td class="n">' + t.fee.toFixed(2) + '</td>' +
          '<td class="n">' + Math.round(t.amount).toLocaleString('en-US') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function exportCsv() {
    var rows = [['日期', '代码', '名称', '方向', '股数', '价格', '币种', '汇率', '费用CNY', '金额CNY']];
    S.trades.forEach(function (t) {
      rows.push([t.date, t.code, t.name, t.side === 'buy' ? '买入' : '卖出', t.qty, t.price, t.cur, t.fx, t.fee, t.amount]);
    });
    U.download('snowball-trades-' + S.startDate + '-' + S.date + '.csv', '\ufeff' + U.csv(rows), 'text/csv;charset=utf-8');
  }

  /* ============ 自动策略管理器 ============ */

  function renderStratList() {
    var el = $('stratList');
    if (!STRATS.length) { el.innerHTML = ''; return; }
    el.innerHTML = STRATS.map(function (s, i) {
      var r = s.result;
      var base = r.startCash || s.plan.capital;
      var ret = r.equity.length ? (r.equity[r.equity.length - 1].v / base - 1) : 0;
      var cagr = days(s.plan.start, s.plan.end) > 30 ? Math.pow(1 + ret, 365 / days(s.plan.start, s.plan.end)) - 1 : null;
      return '<div class="strat-chip" style="border-color:' + CURVE_COLORS[i % CURVE_COLORS.length] + '">' +
        '<span class="sw" style="background:' + CURVE_COLORS[i % CURVE_COLORS.length] + '"></span>' +
        '<span class="sn">' + s.plan.name + '</span>' +
        '<span class="sr">' + U.pct(ret) + (cagr === null ? '' : ' · 年化 ' + U.pct(cagr)) + '</span>' +
        '<button data-ri="' + i + '" class="sx">×</button>' +
        '</div>';
    }).join('');
    el.querySelectorAll('.sx').forEach(function (b) {
      b.onclick = function () {
        STRATS.splice(+b.getAttribute('data-ri'), 1);
        renderStratList();
        renderCurve(E.equity(), replay());
      };
    });
  }

  function openStratDialog() {
    if (STRATS.length >= 4) { U.toast('最多叠加 4 条策略'); return; }
    var mask = document.createElement('div');
    mask.className = 'mask on';
    var stepperHTML = function (id, val, step) {
      return '<span class="stepper">' +
        '<button type="button" data-st="-1" data-step="' + step + '" data-for="' + id + '">−</button>' +
        '<input id="' + id + '" type="number" value="' + val + '" step="' + step + '" min="0">' +
        '<button type="button" data-st="1" data-step="' + step + '" data-for="' + id + '">+</button>' +
      '</span>';
    };
    var condRow = function (pfx, m, label, op, val, on, step) {
      var id = pfx + '_' + m;
      return '<div class="cond-row">' +
        '<input type="checkbox" id="' + id + '_on"' + (on ? ' checked' : '') + '>' +
        '<span class="cr-name">' + label + '</span>' +
        '<span class="cr-op">' + op + '</span>' +
        '<span class="stepper">' +
          '<button type="button" data-st="-1" data-step="' + step + '" data-for="' + id + '">−</button>' +
          '<input id="' + id + '" type="number" value="' + val + '" step="' + step + '" min="0">' +
          '<button type="button" data-st="1" data-step="' + step + '" data-for="' + id + '">+</button>' +
        '</span>' +
      '</div>';
    };
    mask.innerHTML =
      '<div class="modal strat-modal">' +
        '<h4>添加自动策略</h4>' +
        '<div class="fld"><span class="fld-t">策略类型</span>' +
          '<div class="seg" id="stType">' +
            '<button data-t="dca" class="on">等权定投</button>' +
            '<button data-t="value">估值触发</button>' +
          '</div>' +
        '</div>' +
        '<div class="fld"><span class="fld-t">定投标的</span>' +
          '<span class="code-head"><span id="stCnt">已选 ' + S.watch.length + ' / ' + S.watch.length + '</span>' +
            '<button type="button" id="stAll">全选</button>' +
            '<button type="button" id="stNone">清空</button></span>' +
          '<span class="pick-codes" id="stCodes">' +
            S.watch.map(function (c) {
              var st = M.stock(c);
              return '<span class="code-chip on" data-c="' + c + '">' +
                U.esc(st ? st.name : c) + '<i>' + c + '</i></span>';
            }).join('') +
          '</span>' +
          '<span class="k tiny">策略资金在这些标的之间等权分配</span>' +
        '</div>' +
        '<div class="s-row"><label>曲线名 <input id="stName" value="" placeholder="留空自动命名"></label></div>' +
        '<div class="st-dca">' +
          '<div class="s-row">' +
            '<div class="fld thin"><span class="fld-t">定投周期</span>' +
              '<div class="seg" id="stPeriod">' +
                '<button data-p="week">每周</button>' +
                '<button data-p="month" class="on">每月</button>' +
                '<button data-p="quarter">每季度</button>' +
              '</div>' +
            '</div>' +
            '<label class="thin">定期再平衡' +
              '<select id="stRebal">' +
                '<option value="">关闭</option>' +
                '<option value="month">每月</option>' +
                '<option value="quarter" selected>每季度</option>' +
                '<option value="year">每年</option>' +
              '</select>' +
            '</label>' +
          '</div>' +
          '<div class="fld thin"><span class="fld-t">每期总金额（CNY）</span>' + stepperHTML('stAmount', 20000, 1000) +
            '<span class="quick-amt" id="stAmtQuick">' +
              [2000,10000,20000,50000,100000].map(function (v) {
                return '<button type="button" data-v="' + v + '">' + (v>=10000 ? (v/10000)+' 万' : (v/1000)+' 千') + '</button>';
              }).join('') +
            '</span>' +
          '</div>' +
          '<div class="fld thin"><span class="fld-t">定投总额（CNY）<i class="k tiny">投完即止，不再有新增买入</i></span>' +
            stepperHTML('stDcaTotal', S.initCash || 200000, 50000) +
            '<span class="quick-amt" id="stTotalQuick">' +
              [100000,200000,500000,1000000].map(function (v) {
                return '<button type="button" data-v="' + v + '">' + (v/10000) + ' 万</button>';
              }).join('') +
            '</span>' +
          '</div>' +
        '</div>' +
        '<div class="st-value" style="display:none">' +
          '<div class="fld"><span class="fld-t">买入条件 <i class="k tiny">勾选需要的指标，触发即买入</i></span>' +
            '<div class="cond-list">' +
              condRow('stB', 'pb', 'PB 市净率', '≤', 1.0, true, 0.1) +
              condRow('stB', 'pe', 'PE(TTM)', '≤', 15, false, 1) +
              condRow('stB', 'dy', '股息率', '≥', 4, false, 0.5) +
            '</div>' +
            '<div class="logic-line"><span>触发方式</span>' +
              '<div class="seg" id="stBuyLogic">' +
                '<button data-l="any" class="on">任一满足</button>' +
                '<button data-l="all">全部满足</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
          '<div class="s-row">' +
            '<div class="fld thin"><span class="fld-t">每次买入金额（CNY）</span>' + stepperHTML('stValAmount', 50000, 1000) + '</div>' +
            '<div class="fld thin"><span class="fld-t">买入间隔（天）</span>' + stepperHTML('stValGap', 30, 5) + '</div>' +
          '</div>' +
          '<label class="chk-inline"><input type="checkbox" id="stValAll"> 全仓买入：触发时用账户全部可用资金（当天多只触发则等分）</label>' +
          '<div class="fld"><span class="fld-t">卖出条件 <i class="k tiny">留空=不卖，长期持有</i></span>' +
            '<div class="cond-list">' +
              condRow('stS', 'pb', 'PB 市净率', '≥', 2.0, false, 0.1) +
              condRow('stS', 'pe', 'PE(TTM)', '≥', 30, false, 1) +
              condRow('stS', 'dy', '股息率', '≤', 2, false, 0.5) +
            '</div>' +
            '<div class="logic-line"><span>触发方式</span>' +
              '<div class="seg" id="stSellLogic">' +
                '<button data-l="any" class="on">任一满足</button>' +
                '<button data-l="all">全部满足</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>' +

        '<div class="sell-block">' +
          '<div class="sell-head">卖出规则（留空=不触发）</div>' +
          '<div class="s-row">' +
            '<label>目标收益率止盈 ' + stepperHTML('stTpPct', '', 5) + '</label>' +
            '<label>止盈方式' +
              '<select id="stTpMode">' +
                '<option value="full" selected>一次性全清</option>' +
                '<option value="part">分批（1/3 起步）</option>' +
              '</select>' +
            '</label>' +
            '<label class="thin">止损（浮亏 ≥） ' + stepperHTML('stSlPct', '', 5) + '</label>' +
            '<label class="thin">持有期到期（天） ' + stepperHTML('stHoldDays', '', 30) + '</label>' +
          '</div>' +
        '</div>' +

        '<div class="s-row"><label>初始本金（默认和当前复盘一致）<input id="stCapital" type="number" value="' + S.initCash + '" step="10000"></label></div>' +
        '<p class="s-note">独立账户，和你手动操作完全分开。参数相同、数据相同，这样对比才公平。<br>定投默认关闭止盈，会一直持有；开启后浮盈达标先卖，剩余现金继续投。</p>' +
        '<div class="m-act">' +
          '<button class="btn ghost" id="stCancel">取消</button>' +
          '<button class="btn" id="stAdd">添加</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);

    function updateVisibility() {
      var t = mask.querySelector('#stType button.on').getAttribute('data-t');
      mask.querySelector('.st-dca').style.display = t === 'dca' ? '' : 'none';
      mask.querySelector('.st-value').style.display = t === 'value' ? '' : 'none';
    }
    mask.querySelectorAll('#stType button').forEach(function (b) {
      b.onclick = function () {
        mask.querySelectorAll('#stType button').forEach(function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        updateVisibility();
      };
    });
    updateVisibility();

    // 标的勾选
    function refreshCnt() {
      var n = mask.querySelectorAll('#stCodes .code-chip.on').length;
      mask.querySelector('#stCnt').textContent = '已选 ' + n + ' / ' + S.watch.length;
    }
    mask.querySelectorAll('#stCodes .code-chip').forEach(function (chip) {
      chip.onclick = function () { chip.classList.toggle('on'); refreshCnt(); };
    });
    mask.querySelector('#stAll').onclick = function () {
      mask.querySelectorAll('#stCodes .code-chip').forEach(function (c) { c.classList.add('on'); });
      refreshCnt();
    };
    mask.querySelector('#stNone').onclick = function () {
      mask.querySelectorAll('#stCodes .code-chip').forEach(function (c) { c.classList.remove('on'); });
      refreshCnt();
    };

    // 分段选择
    ['#stPeriod', '#stBuyLogic', '#stSellLogic'].forEach(function (sel) {
      mask.querySelectorAll(sel + ' button').forEach(function (b) {
        b.onclick = function () {
          mask.querySelectorAll(sel + ' button').forEach(function (x) { x.classList.remove('on'); });
          b.classList.add('on');
        };
      });
    });

    // 步进器 + 快捷金额
    mask.querySelectorAll('.stepper button').forEach(function (b) {
      b.onclick = function () {
        var inp = mask.querySelector('#' + b.getAttribute('data-for'));
        var step = +b.getAttribute('data-step');
        var v = (+inp.value || 0) + (+b.getAttribute('data-st')) * step;
        inp.value = Math.max(0, Math.round(v * 100) / 100);
      };
    });
    function wireQuick(boxId, inputId) {
      mask.querySelectorAll('#' + boxId + ' button').forEach(function (b) {
        b.onclick = function () {
          mask.querySelector('#' + inputId).value = b.getAttribute('data-v');
          mask.querySelectorAll('#' + boxId + ' button').forEach(function (x) { x.classList.remove('on'); });
          b.classList.add('on');
        };
      });
    }
    wireQuick('stAmtQuick', 'stAmount');
    wireQuick('stTotalQuick', 'stDcaTotal');
    // 全仓买入：勾上后金额输入失效
    var allBox = mask.querySelector('#stValAll');
    function syncValAll() {
      var on = allBox.checked;
      mask.querySelectorAll('#stValAmount, .stepper button[data-for="stValAmount"]').forEach(function (el) { el.disabled = on; });
      mask.querySelector('#stValAmount').closest('.fld').style.opacity = on ? .45 : 1;
    }
    allBox.addEventListener('change', syncValAll);
    syncValAll();

    mask.querySelector('#stCancel').onclick = function () { mask.remove(); };
    mask.querySelector('.modal').onclick = function (e) { e.stopPropagation(); };
    mask.onclick = function () { mask.remove(); };

    mask.querySelector('#stAdd').onclick = function () {
      var t = mask.querySelector('#stType button.on').getAttribute('data-t');
      var codes = [];
      mask.querySelectorAll('#stCodes .code-chip.on').forEach(function (c) { codes.push(c.getAttribute('data-c')); });
      if (!codes.length) return U.toast('至少勾选一个定投标的');

      var plan = {
        type: t,
        start: S.startDate,
        end: S.date,
        capital: +mask.querySelector('#stCapital').value || S.initCash,
        codes: codes,
        name: mask.querySelector('#stName').value.trim() || (t === 'dca' ? '等权定投' : '估值触发')
      };
      if (t === 'dca') {
        plan.dcaPeriod = mask.querySelector('#stPeriod button.on').getAttribute('data-p');
        plan.dcaAmount = +mask.querySelector('#stAmount').value || 10000;
        plan.dcaTotal = +mask.querySelector('#stDcaTotal').value || 0;
        var rb = mask.querySelector('#stRebal').value;
        plan.rebalPeriod = rb || null;
        if (!mask.querySelector('#stName').value.trim()) {
          plan.name = (plan.dcaPeriod === 'week' ? '每周定投 ¥' : plan.dcaPeriod === 'month' ? '每月定投 ¥' : '每季度定投 ¥') + plan.dcaAmount.toLocaleString();
        }
      } else {
        function readConds(pfx) {
          var out = [];
          ['pb', 'pe', 'dy'].forEach(function (m) {
            var cb = mask.querySelector('#' + pfx + '_' + m + '_on');
            if (!cb || !cb.checked) return;
            var v = mask.querySelector('#' + pfx + '_' + m).value;
            if (v !== '') out.push({ m: m, v: +v });
          });
          return out;
        }
        var buyConds = readConds('stB');
        if (!buyConds.length) return U.toast('至少勾选一个买入条件');
        plan.valConds = buyConds;
        plan.valLogic = mask.querySelector('#stBuyLogic button.on').getAttribute('data-l');
        plan.valAmount = +mask.querySelector('#stValAmount').value || 20000;
        plan.valAll = mask.querySelector('#stValAll').checked;
        plan.valGapDays = +mask.querySelector('#stValGap').value || 30;
        plan.valSellConds = readConds('stS');
        plan.valSellLogic = mask.querySelector('#stSellLogic button.on').getAttribute('data-l');
        if (!mask.querySelector('#stName').value.trim()) {
          plan.name = condText(plan.valConds, plan.valLogic, false) + ' 估值买入';
        }
      }
      // 通用卖出
      var tp = mask.querySelector('#stTpPct').value;
      var sl = mask.querySelector('#stSlPct').value;
      var hd = mask.querySelector('#stHoldDays').value;
      plan.tpPct = tp ? +tp / 100 : null;
      plan.tpMode = mask.querySelector('#stTpMode').value;
      plan.slPct = sl ? +sl / 100 : null;
      plan.holdDays = hd ? +hd : null;

      try {
        var r = SB.strategy.run(plan);
        STRATS.push({ plan: plan, result: r, equity: r.equity });
        renderStratList();
        renderCurve(E.equity(), replay());
        mask.remove();
      } catch (e) {
        U.toast('策略运行失败：' + e.message);
      }
    };
  }

})();
