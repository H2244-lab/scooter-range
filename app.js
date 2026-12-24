/* ==========================================================================
   app.js — 电瓶车续航记录本 v3 主控制器
   ========================================================================== */
(function () {
  'use strict';

  var Store = window.ScooterStorage;
  var Analyzer = window.CurveAnalyzer;
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  var state = {
    rides: [],
    charges: [],
    meta: null,
    activeTab: 'home',
    activeSeg: 'rides',
    editRideId: null,
    pendingCurve: null,     // { img, extracted, preselectChargeId }
    reuploadChargeId: null,
    toastUndoFn: null
  };

  /* ---------------- 通用工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function nowLocal() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function fmtTime(t) {
    if (!t || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t)) return '—';
    var p = t.split('T'), d = p[0].split('-');
    return parseInt(d[1], 10) + '/' + parseInt(d[2], 10) + ' ' + p[1];
  }
  function fmtFullDate(t) {
    if (!t || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t)) return '—';
    var p = t.split('T'), d = p[0].split('-');
    return d[0] + '/' + pad(parseInt(d[1], 10)) + '/' + pad(parseInt(d[2], 10)) + ' ' + p[1];
  }
  function fmtKm(v) {
    if (v == null || !isFinite(v)) return '—';
    return (Math.round(v * 10) / 10).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  }
  function cmpTime(a, b) { return a.time < b.time ? -1 : a.time > b.time ? 1 : 0; }
  function byId(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  var toastTimer = null;
  function showToast(msg, undoFn) {
    var el = $('#toast');
    $('#toastText').textContent = msg;
    var ubtn = $('#toastUndoBtn');
    state.toastUndoFn = typeof undoFn === 'function' ? undoFn : null;
    ubtn.classList.toggle('hidden', !state.toastUndoFn);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
      state.toastUndoFn = null;
    }, state.toastUndoFn ? 4200 : 2800);
  }

  function openModal(id) {
    $('#toast').classList.remove('show');
    var el = document.getElementById(id);
    if (el) el.classList.add('is-open');
  }
  function closeModal(id) {
    var el = document.getElementById(id);
    if (el) el.classList.remove('is-open');
  }

  /* ---------------- 主题控制 ---------------- */
  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    $$('#themePills .theme-pill').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-theme-opt') === theme);
    });
  }

  /* ---------------- 核心统计计算 ---------------- */
  function compute() {
    state.rides.sort(cmpTime);
    state.charges.sort(cmpTime);

    var open = state.rides.filter(function (r) { return !r.chargeId; });
    var totalKm = 0, openKm = 0;
    state.rides.forEach(function (r) { totalKm += r.km; });
    open.forEach(function (r) { openKm += r.km; });

    var chargeList = state.charges.map(function (c, idx) {
      var ms = state.rides.filter(function (r) { return r.chargeId === c.id; });
      var sum = ms.reduce(function (a, r) { return a + r.km; }, 0);
      return {
        index: idx + 1,
        id: c.id,
        time: c.time,
        note: c.note || '',
        sum: Math.round(sum * 10) / 10,
        cnt: ms.length,
        avg: ms.length ? sum / ms.length : 0,
        curve: c.curve || null
      };
    });

    var settledWithRides = chargeList.filter(function (c) { return c.sum > 0; });
    var avgCharge = settledWithRides.length
      ? settledWithRides.reduce(function (a, c) { return a + c.sum; }, 0) / settledWithRides.length
      : null;

    // 收集所有带曲线的记录（含充电关联曲线和独立上传曲线），按时间排序
    var allCurves = [];
    chargeList.forEach(function (c) {
      if (c.curve && c.curve.samples && c.curve.samples.length) {
        allCurves.push({
          label: '第' + c.index + '次充电 (' + fmtTime(c.time) + ')',
          shortLabel: '第' + c.index + '次',
          chargeId: c.id,
          time: c.time,
          sumKm: c.sum,
          curve: c.curve
        });
      }
    });
    (state.meta.standaloneCurves || []).forEach(function (cv, idx) {
      allCurves.push({
        label: '独立曲线 #' + (idx + 1),
        shortLabel: '独立#' + (idx + 1),
        chargeId: null,
        time: cv.uploadedAt || '',
        sumKm: 0,
        curve: cv
      });
    });

    var latestCurveItem = allCurves.length ? allCurves[allCurves.length - 1] : null;
    var latestReport = latestCurveItem && latestCurveItem.curve.report ? latestCurveItem.curve.report : null;

    // 估算当前这一轮（刚刚充完或正在骑行）的预计满程续航
    var predictedCycleKm = state.meta.vehicle.ratedRangeKm || 45;
    var predSource = '车辆标称参考';
    if (latestReport && latestReport.predictedRangeKm) {
      predictedCycleKm = latestReport.predictedRangeKm;
      predSource = '智能体根据最近充电曲线预测';
    } else if (avgCharge != null) {
      predictedCycleKm = Math.round(avgCharge * 10) / 10;
      predSource = '根据历史平均充电续航估算';
    }

    var remainKm = Math.max(0, Math.round((predictedCycleKm - openKm) * 10) / 10);
    var remainPct = predictedCycleKm > 0 ? Math.max(0, Math.min(100, Math.round((remainKm / predictedCycleKm) * 100))) : 0;

    return {
      allRides: state.rides.length,
      openRides: open.length,
      openKm: Math.round(openKm * 10) / 10,
      totalKm: Math.round(totalKm * 10) / 10,
      chargeList: chargeList,
      chargeCount: chargeList.length,
      avgCharge: avgCharge,
      lastCharge: chargeList.length ? chargeList[chargeList.length - 1] : null,
      allCurves: allCurves,
      latestCurveItem: latestCurveItem,
      latestReport: latestReport,
      predictedCycleKm: predictedCycleKm,
      predSource: predSource,
      remainKm: remainKm,
      remainPct: remainPct
    };
  }

  function persist() {
    var ok = Store.saveCore(state.rides, state.charges);
    if (!ok) $('#warnBanner').style.display = 'block';
    Store.saveMeta(state.meta);
  }

  /* ---------------- 渲染顶部与首页 ---------------- */
  function renderHeader() {
    var v = state.meta.vehicle;
    var chemMap = { lead_acid: '铅酸电池', graphene: '石墨烯电池', lithium: '锂电池' };
    $('#vehicleTitle').textContent = v.name || '电瓶车续航记录本';
    $('#vehicleSpecLine').textContent = v.voltage + 'V ' + v.capacityAh + 'Ah ' + (chemMap[v.chemistry] || '铅酸电池') + ' · 离线智能诊断';
  }

  function renderHome(c) {
    // 实时剩余续航弧形表盘
    var card = $('#heroGaugeCard');
    var level = c.remainPct <= 20 ? 'low' : c.remainPct <= 42 ? 'warn' : 'ok';
    card.setAttribute('data-level', level);

    var arc = $('#gaugeArc');
    var totalLen = 293.2;
    arc.style.strokeDashoffset = String(totalLen * (1 - c.remainPct / 100));
    arc.setAttribute('stroke', level === 'low' ? 'url(#gaugeGradLow)' : level === 'warn' ? 'url(#gaugeGradWarn)' : 'url(#gaugeGradOk)');

    $('#heroRemainKm').textContent = fmtKm(c.remainKm);
    $('#heroRemainPct').textContent = '约 ' + c.remainPct + '%';
    $('#heroOpenKm').innerHTML = esc(fmtKm(c.openKm)) + '<small>km (' + c.openRides + '趟)</small>';
    $('#heroPredKm').innerHTML = esc(fmtKm(c.predictedCycleKm)) + '<small>km</small>';

    var badge = $('#heroStatusBadge');
    if (level === 'low') {
      badge.innerHTML = '<span class="dot"></span>余量偏低 · 建议尽快充电';
    } else if (level === 'warn') {
      badge.innerHTML = '<span class="dot"></span>电量过半 · 留意下一趟行程';
    } else if (c.openRides === 0 && c.chargeCount > 0) {
      badge.innerHTML = '<span class="dot"></span>本轮已就绪 · 满电待发';
    } else {
      badge.innerHTML = '<span class="dot"></span>电量充沛 · 可安心出行';
    }

    if (c.latestReport) {
      $('#heroAgentLine').textContent = c.latestReport.headline;
    } else {
      $('#heroAgentLine').textContent = '当前依据「' + c.predSource + '」估算剩余续航；充完电点右上角「传曲线」即可解锁本地智能诊断。';
    }

    // 常用路线快捷网格
    var rGrid = $('#homeRouteGrid');
    rGrid.innerHTML = state.meta.routes.map(function (rt) {
      return '<button class="route-chip" type="button" data-quick-route="' + esc(rt.id) + '">'
        + '<span class="route-chip-name">' + esc(rt.label) + '</span>'
        + '<div class="route-chip-foot">'
        + '<span class="route-chip-note">' + esc(rt.note || '轻点快记') + '</span>'
        + '<span class="route-chip-km">+' + esc(fmtKm(rt.km)) + ' km</span>'
        + '</div>'
        + '</button>';
    }).join('');

    // 4 项指标
    $('#stTotal').innerHTML = esc(fmtKm(c.totalKm)) + '<small>km</small>';
    $('#stTotalSub').textContent = c.allRides ? ('共 ' + c.allRides + ' 趟骑行') : '等待首次骑行';
    $('#stCount').innerHTML = c.chargeCount + '<small>次</small>';
    $('#stCountSub').textContent = c.lastCharge ? ('最近 ' + fmtTime(c.lastCharge.time)) : '等待首次结算';
    if (c.avgCharge != null) {
      $('#stAvg').innerHTML = esc(fmtKm(c.avgCharge)) + '<small>km</small>';
      $('#stAvgSub').textContent = c.lastCharge && c.lastCharge.sum > 0 ? ('最近一轮 ' + fmtKm(c.lastCharge.sum) + ' km') : '多轮平均';
    } else {
      $('#stAvg').innerHTML = '—';
      $('#stAvgSub').textContent = '完成首次结算后显示';
    }
    if (c.latestReport) {
      $('#stHealth').innerHTML = c.latestReport.healthScore + '<small>分</small>';
      $('#stHealthSub').textContent = '评级：' + c.latestReport.healthGrade;
    } else {
      $('#stHealth').innerHTML = '—';
      $('#stHealthSub').textContent = '传曲线后自动评估';
    }

    // 最近一次智能分析卡片
    var repBox = $('#homeLatestReportBody');
    if (c.latestReport && c.latestCurveItem) {
      var m = c.latestCurveItem.curve.metrics;
      var rp = c.latestReport;
      repBox.innerHTML = '<div class="agent-card">'
        + '<div class="agent-head">'
        + '<span class="badge ' + (m.chargeStatus === 'full' ? 'badge-good' : 'badge-warn') + '">' + esc(rp.statusTag) + '</span>'
        + '<span style="font-size:12px;color:var(--muted)">' + esc(c.latestCurveItem.label) + '</span>'
        + '</div>'
        + '<div class="agent-headline">' + esc(rp.headline) + '</div>'
        + '<div class="agent-metrics-row">'
        + '<div class="am-pill"><span>充入电量</span><strong>' + m.netWh + ' Wh</strong></div>'
        + '<div class="am-pill"><span>预计续航</span><strong>' + fmtKm(rp.predictedRangeKm) + ' km</strong></div>'
        + '<div class="am-pill"><span>电瓶评分</span><strong>' + rp.healthScore + ' 分</strong></div>'
        + '</div>'
        + '<div class="agent-tip-box">💡 ' + esc(rp.tip) + '</div>'
        + '</div>';
    } else {
      repBox.innerHTML = '<div class="empty-state">还没有上传过充电功率曲线。<br><button class="btn btn-soft btn-sm" id="homeQuickUploadInline" type="button" style="margin-top:10px">⚡ 立即上传曲线体验本地智能体</button></div>';
      var inBtn = $('#homeQuickUploadInline');
      if (inBtn) inBtn.addEventListener('click', function () { triggerCurveUpload(null); });
    }
  }

  /* ---------------- 渲染记录页 ---------------- */
  function renderRecords(c) {
    $('#segRideCnt').textContent = c.allRides;
    $('#segChargeCnt').textContent = c.chargeCount;

    var chargeIdxMap = {};
    c.chargeList.forEach(function (ch) { chargeIdxMap[ch.id] = ch.index; });

    // 骑行列表（新 -> 旧）
    var rList = $('#ridesList');
    if (!c.allRides) {
      rList.innerHTML = '<div class="glass-card empty-state">还没有骑行记录，回到首页一键打卡或点上方「记录骑行」吧。</div>';
    } else {
      var sortedRides = state.rides.slice().sort(cmpTime).reverse();
      rList.innerHTML = sortedRides.map(function (r) {
        var isOpen = !r.chargeId;
        var badge = isOpen
          ? '<span class="badge badge-open">本周期 · 待结算</span>'
          : '<span class="badge badge-closed">已计入第 ' + (chargeIdxMap[r.chargeId] || '?') + ' 次充电</span>';
        return '<div class="item-card ' + (isOpen ? 'is-open' : '') + '">'
          + '<div class="item-top">'
          + '<div><div class="item-km">' + esc(fmtKm(r.km)) + '<small>km</small></div>'
          + '<div class="item-meta mono">' + esc(fmtFullDate(r.time)) + '</div></div>'
          + '<div class="item-badges">' + badge + '</div>'
          + '</div>'
          + (r.note ? '<div class="item-note">备注：' + esc(r.note) + '</div>' : '')
          + '<div class="item-foot"><div class="item-actions">'
          + '<button class="btn btn-ghost btn-xs" type="button" data-act="redit" data-id="' + esc(r.id) + '">编辑</button>'
          + '<button class="btn btn-danger-soft btn-xs" type="button" data-act="rdel" data-id="' + esc(r.id) + '">删除</button>'
          + '</div></div></div>';
      }).join('');
    }

    // 充电列表（新 -> 旧）
    var cList = $('#chargesList');
    if (!c.chargeCount) {
      cList.innerHTML = '<div class="glass-card empty-state">还没有充电结算记录。去充电时点「充电结算」，本轮骑行会自动汇总并清零。</div>';
    } else {
      var revCharges = c.chargeList.slice().reverse();
      cList.innerHTML = revCharges.map(function (ch) {
        var hasCurve = !!ch.curve;
        var cvBadges = '<span class="badge badge-open">第 ' + ch.index + ' 次充电</span>';
        if (hasCurve && ch.curve.report) {
          var stGood = ch.curve.metrics && ch.curve.metrics.chargeStatus === 'full';
          cvBadges += '<span class="badge ' + (stGood ? 'badge-good' : 'badge-warn') + '">⚡ ' + esc(ch.curve.report.statusTag) + ' · ' + ch.curve.metrics.netWh + 'Wh</span>';
        } else {
          cvBadges += '<span class="badge badge-closed">未传曲线</span>';
        }
        var extraLine = '';
        if (hasCurve && ch.curve.report) {
          extraLine = '<div class="item-note">智能体：预测下轮 ' + fmtKm(ch.curve.report.predictedRangeKm) + ' km · 健康 ' + ch.curve.report.healthScore + ' 分'
            + (ch.curve.report.whPerKm ? (' · 本轮电耗 ' + ch.curve.report.whPerKm + ' Wh/km') : '') + '</div>';
        }
        return '<div class="item-card">'
          + '<div class="item-top">'
          + '<div><div class="item-km">' + (ch.sum > 0 ? esc(fmtKm(ch.sum)) + '<small>km</small>' : '<span style="font-size:16px">独立曲线记录</span>') + '</div>'
          + '<div class="item-meta mono">' + esc(fmtFullDate(ch.time)) + (ch.cnt ? (' · ' + ch.cnt + ' 趟骑行') : '') + '</div></div>'
          + '<div class="item-badges">' + cvBadges + '</div>'
          + '</div>'
          + (ch.note ? '<div class="item-note">备注：' + esc(ch.note) + '</div>' : '')
          + extraLine
          + '<div class="item-foot"><div class="item-actions">'
          + (hasCurve
              ? '<button class="btn btn-soft btn-xs" type="button" data-act="cview" data-id="' + esc(ch.id) + '">查看曲线报告</button>'
              : '<button class="btn btn-emerald btn-xs" type="button" data-act="cattach" data-id="' + esc(ch.id) + '">⚡ 补传充电曲线</button>')
          + (ch.cnt > 0
              ? '<button class="btn btn-danger-soft btn-xs" type="button" data-act="cunsettle" data-id="' + esc(ch.id) + '">撤销结算</button>'
              : '<button class="btn btn-danger-soft btn-xs" type="button" data-act="cdel" data-id="' + esc(ch.id) + '">删除</button>')
          + '</div></div></div>';
      }).join('');
    }
  }

  /* ---------------- 渲染智能分析页与多维图表 ---------------- */
  function renderAnalyze(c) {
    // 1. SOH 评分卡
    var sohBox = $('#sohBody');
    var gradeBadge = $('#sohGradeBadge');
    if (!c.latestReport) {
      gradeBadge.textContent = '待上传曲线';
      sohBox.innerHTML = '<div class="chart-empty">上传至少 1 张充电功率曲线截图后，本地智能体将自动评估电瓶健康度（SOH）并拆解四维指标。</div>';
    } else {
      var rp = c.latestReport;
      var bd = rp.breakdown;
      gradeBadge.textContent = rp.healthGrade + ' · ' + rp.healthScore + '分';
      gradeBadge.className = 'badge ' + (rp.healthScore >= 82 ? 'badge-good' : 'badge-warn');
      var circ = 2 * Math.PI * 44;
      var offset = circ * (1 - rp.healthScore / 100);
      sohBox.innerHTML = '<div class="soh-grid">'
        + '<div class="soh-ring-box">'
        + '<svg viewBox="0 0 100 100">'
        + '<defs><linearGradient id="sohRingGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#10b981"/></linearGradient></defs>'
        + '<circle cx="50" cy="50" r="44" fill="none" stroke="currentColor" stroke-opacity="0.14" stroke-width="9"/>'
        + '<circle cx="50" cy="50" r="44" fill="none" stroke="url(#sohRingGrad)" stroke-width="9" stroke-linecap="round" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>'
        + '</svg>'
        + '<div class="soh-ring-text"><strong>' + rp.healthScore + '</strong><span>SOH 评分</span></div>'
        + '</div>'
        + '<div class="dim-bars">'
        + dimRow('曲线完整度', bd.curve)
        + dimRow('浮充健康度', bd.floatHealth)
        + dimRow('容量补能比', bd.capacity)
        + dimRow('续航保持率', bd.trend)
        + '</div></div>'
        + '<div class="agent-tip-box" style="margin-top:12px">🔋 ' + esc(rp.tip) + '</div>';
    }

    // 2. 历次充电功率曲线叠加对比图
    renderOverlayCurvesChart(c);

    // 3. 每次充电续航趋势图
    renderRangeTrendChart(c);

    // 4. 充入电量 Wh 与单位电耗 Wh/km 趋势图
    renderEnergyTrendChart(c);
  }

  function dimRow(label, score) {
    return '<div class="dim-row"><span>' + esc(label) + '</span>'
      + '<div class="dim-track"><div class="dim-fill" style="width:' + Math.max(0, Math.min(100, score)) + '%"></div></div>'
      + '<span>' + score + '</span></div>';
  }

  function niceMax(v) {
    if (!(v > 0)) return 10;
    var p = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var n = v / p;
    var m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return m * p;
  }

  function renderOverlayCurvesChart(c) {
    var box = $('#overlayCurvesChart');
    var leg = $('#overlayCurvesLegend');
    var recent = c.allCurves.slice(-5); // 最多叠加最近 5 条，清晰美观
    if (!recent.length) {
      box.innerHTML = '<div class="chart-empty">上传充电曲线后，这里会按真实时间轴（分钟）叠加历次功率波形，方便对比恒流时长和浮充变化。</div>';
      leg.innerHTML = '';
      return;
    }

    var palette = ['#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#f43f5e'];
    var maxW = 0, maxMin = 0;
    recent.forEach(function (it) {
      maxW = Math.max(maxW, it.curve.maxPowerW || 200);
      maxMin = Math.max(maxMin, it.curve.durationMin || 180);
    });
    maxW = niceMax(maxW);
    maxMin = Math.max(60, Math.ceil(maxMin / 30) * 30);

    var W = 540, H = 225, L = 42, R = 16, T = 18, B = 32;
    var pw = W - L - R, ph = H - T - B;
    var gx = function (min) { return L + (min / maxMin) * pw; };
    var gy = function (w) { return T + ph * (1 - w / maxW); };

    var svg = '';
    for (var g = 0; g <= 4; g++) {
      var val = maxW * g / 4, yy = gy(val);
      svg += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="4 4"/>'
        + '<text x="' + (L - 7) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + Math.round(val) + 'W</text>';
    }
    var xSteps = 4;
    for (var xs = 0; xs <= xSteps; xs++) {
      var mVal = Math.round(maxMin * xs / xSteps);
      var xx = gx(mVal);
      svg += '<text x="' + xx + '" y="' + (H - 10) + '" text-anchor="middle" font-size="10.5" fill="var(--muted)">' + (mVal >= 60 ? (Math.round(mVal / 6) / 10 + 'h') : (mVal + 'm')) + '</text>';
    }

    recent.forEach(function (it, idx) {
      var col = palette[idx % palette.length];
      var samples = it.curve.samples;
      var dur = it.curve.durationMin;
      var mx = it.curve.maxPowerW;
      var pts = samples.map(function (v, i) {
        var tMin = (i / (samples.length - 1)) * dur;
        return gx(tMin).toFixed(1) + ',' + gy(v * mx).toFixed(1);
      }).join(' ');
      var isLatest = idx === recent.length - 1;
      svg += '<polyline fill="none" stroke="' + col + '" stroke-width="' + (isLatest ? '2.8' : '1.9') + '" stroke-opacity="' + (isLatest ? '1' : '0.72') + '" stroke-linejoin="round" points="' + pts + '"/>';
    });

    box.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' + svg + '</svg>';
    leg.innerHTML = recent.map(function (it, idx) {
      var col = palette[idx % palette.length];
      return '<span class="legend-item"><i class="legend-dot" style="background:' + col + '"></i>' + esc(it.shortLabel) + ' (' + Analyzer.formatDur(it.curve.durationMin) + ' · ' + it.curve.metrics.netWh + 'Wh)</span>';
    }).join('');
  }

  function renderRangeTrendChart(c) {
    var box = $('#rangeTrendChart');
    var list = c.chargeList.filter(function (ch) { return ch.sum > 0; });
    if (list.length < 2) {
      box.innerHTML = '<div class="chart-empty">' + (list.length ? '再结算 1 次充电（满 2 次）即可绘制续航趋势图。' : '完成 2 次以上充电结算后，这里将展示续航变化趋势。') + '</div>';
      return;
    }
    var maxV = niceMax(list.reduce(function (mx, ch) { return Math.max(mx, ch.sum); }, 0));
    var slot = 64, L = 40, R = 16, T = 24, B = 30, ph = 176;
    var W = Math.max(320, L + R + slot * list.length);
    var H = T + ph + B;
    var y = function (v) { return T + ph * (1 - v / maxV); };

    var s = '<defs><linearGradient id="rngBarG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#10b981" stop-opacity="0.45"/></linearGradient></defs>';
    for (var g = 0; g <= 4; g++) {
      var val = maxV * g / 4, yy = y(val);
      s += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="currentColor" stroke-opacity="0.1"/>'
        + '<text x="' + (L - 7) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + Math.round(val) + '</text>';
    }
    if (c.avgCharge != null) {
      var ay = y(c.avgCharge);
      s += '<line x1="' + L + '" y1="' + ay + '" x2="' + (W - R) + '" y2="' + ay + '" stroke="#0ea5e9" stroke-width="1.3" stroke-dasharray="5 4"/>'
        + '<text x="' + (W - R - 2) + '" y="' + (ay - 5) + '" text-anchor="end" font-size="10" fill="var(--accent-deep)">均值 ' + fmtKm(c.avgCharge) + ' km</text>';
    }
    var linePts = [];
    list.forEach(function (ch, i) {
      var cx = L + i * slot + slot / 2;
      var topY = y(ch.sum);
      var bh = Math.max(2, T + ph - topY);
      linePts.push(cx.toFixed(1) + ',' + topY.toFixed(1));
      s += '<rect x="' + (cx - 15) + '" y="' + topY + '" width="30" height="' + bh + '" rx="7" fill="url(#rngBarG)"/>'
        + '<text x="' + cx + '" y="' + (topY - 6) + '" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">' + fmtKm(ch.sum) + '</text>'
        + '<text x="' + cx + '" y="' + (H - 9) + '" text-anchor="middle" font-size="11" fill="var(--muted)">第' + ch.index + '次</text>';
    });
    s += '<polyline fill="none" stroke="#0284c7" stroke-width="2" points="' + linePts.join(' ') + '"/>';
    box.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;' + (list.length > 5 ? 'min-width:' + W + 'px;' : '') + 'height:auto;display:block">' + s + '</svg>';
  }

  function renderEnergyTrendChart(c) {
    var box = $('#energyTrendChart');
    var list = c.allCurves.slice(-8);
    if (!list.length) {
      box.innerHTML = '<div class="chart-empty">上传充电曲线后，这里会展示每次净充入电量 (Wh) 与每公里电耗 (Wh/km)。</div>';
      return;
    }
    var maxWh = niceMax(list.reduce(function (mx, it) { return Math.max(mx, it.curve.metrics.netWh || 0); }, 0));
    var slot = 68, L = 44, R = 16, T = 24, B = 32, ph = 168;
    var W = Math.max(320, L + R + slot * list.length);
    var H = T + ph + B;
    var y = function (v) { return T + ph * (1 - v / maxWh); };

    var s = '<defs><linearGradient id="whBarG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#10b981"/><stop offset="100%" stop-color="#0ea5e9" stop-opacity="0.35"/></linearGradient></defs>';
    for (var g = 0; g <= 4; g++) {
      var val = maxWh * g / 4, yy = y(val);
      s += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="currentColor" stroke-opacity="0.1"/>'
        + '<text x="' + (L - 7) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + Math.round(val) + '</text>';
    }
    list.forEach(function (it, i) {
      var cx = L + i * slot + slot / 2;
      var wh = it.curve.metrics.netWh || 0;
      var topY = y(wh);
      var bh = Math.max(2, T + ph - topY);
      var whkm = it.curve.report && it.curve.report.whPerKm ? (it.curve.report.whPerKm + 'Wh/km') : '';
      s += '<rect x="' + (cx - 16) + '" y="' + topY + '" width="32" height="' + bh + '" rx="7" fill="url(#whBarG)"/>'
        + '<text x="' + cx + '" y="' + (topY - 6) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="var(--ink)">' + wh + 'Wh</text>'
        + '<text x="' + cx + '" y="' + (H - 12) + '" text-anchor="middle" font-size="10.5" fill="var(--muted)">' + esc(it.shortLabel) + '</text>'
        + (whkm ? '<text x="' + cx + '" y="' + (H - 1) + '" text-anchor="middle" font-size="9" fill="var(--accent-deep)">' + esc(whkm) + '</text>' : '');
    });
    box.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;' + (list.length > 5 ? 'min-width:' + W + 'px;' : '') + 'height:auto;display:block">' + s + '</svg>';
  }

  /* ---------------- 渲染车辆设置页 ---------------- */
  function renderVehicleForm() {
    var v = state.meta.vehicle;
    $('#vName').value = v.name || '';
    $('#vChem').value = v.chemistry || 'lead_acid';
    $('#vVolt').value = String(v.voltage || 48);
    $('#vAh').value = v.capacityAh || 20;
    $('#vRatedKm').value = v.ratedRangeKm || 45;
    $('#vEff').value = String(v.chargerEff || 0.85);
    $('#vDate').value = v.purchaseDate || '';
    applyTheme(state.meta.theme || 'auto');
  }

  function renderAll() {
    var c = compute();
    renderHeader();
    renderHome(c);
    renderRecords(c);
    renderAnalyze(c);
  }

  /* ---------------- 导航与视图切换 ---------------- */
  function switchTab(tab) {
    state.activeTab = tab;
    $$('.tab-view').forEach(function (el) {
      el.classList.toggle('is-active', el.getAttribute('data-tab') === tab);
    });
    $$('.tab-btn').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-go') === tab);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function switchSeg(seg) {
    state.activeSeg = seg;
    $('#segRides').classList.toggle('is-active', seg === 'rides');
    $('#segCharges').classList.toggle('is-active', seg === 'charges');
    $('#recordsRidesPane').classList.toggle('hidden', seg !== 'rides');
    $('#recordsChargesPane').classList.toggle('hidden', seg !== 'charges');
  }

  /* ---------------- 骑行增删改 ---------------- */
  function openRideModal(mode, id) {
    state.editRideId = mode === 'edit' ? id : null;
    $('#rideErr').classList.remove('show');
    if (mode === 'edit') {
      var r = byId(state.rides, id);
      if (!r) return;
      $('#rideModalTitle').textContent = '编辑骑行记录';
      $('#fTime').value = r.time;
      $('#fKm').value = r.km;
      $('#fNote').value = r.note || '';
    } else {
      $('#rideModalTitle').textContent = '记录骑行距离';
      $('#fTime').value = nowLocal();
      $('#fKm').value = '';
      $('#fNote').value = '';
    }
    openModal('rideModal');
    setTimeout(function () { $('#fKm').focus(); }, 100);
  }

  function saveRide() {
    var time = $('#fTime').value;
    var km = parseFloat($('#fKm').value);
    var note = $('#fNote').value.trim().slice(0, 30);
    var err = $('#rideErr');
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time)) { err.textContent = '请填写骑行时间'; err.classList.add('show'); return; }
    if (!isFinite(km) || km <= 0 || km > 1000) { err.textContent = '请输入 0.1 ~ 1000 之间的有效公里数'; err.classList.add('show'); return; }
    km = Math.round(km * 10) / 10;

    if (state.editRideId) {
      var r = byId(state.rides, state.editRideId);
      if (r) { r.time = time; r.km = km; r.note = note; }
      persist();
      renderAll();
      closeModal('rideModal');
      showToast('骑行记录已更新');
    } else {
      var rid = Store.newId('r');
      state.rides.push({ id: rid, time: time, km: km, note: note, chargeId: null });
      persist();
      renderAll();
      closeModal('rideModal');
      showToast('已记录 ' + fmtKm(km) + ' km', function () {
        state.rides = state.rides.filter(function (x) { return x.id !== rid; });
        persist();
        renderAll();
        showToast('已撤销刚记录的骑行');
      });
    }
  }

  function quickLogRoute(routeId) {
    var rt = byId(state.meta.routes, routeId);
    if (!rt) return;
    var rid = Store.newId('r');
    state.rides.push({ id: rid, time: nowLocal(), km: rt.km, note: rt.label, chargeId: null });
    persist();
    renderAll();
    showToast('已一键记录「' + rt.label + '」' + fmtKm(rt.km) + ' km', function () {
      state.rides = state.rides.filter(function (x) { return x.id !== rid; });
      persist();
      renderAll();
      showToast('已撤销该快捷打卡');
    });
  }

  /* ---------------- 充电结算流 ---------------- */
  function openSettleModal() {
    var open = state.rides.filter(function (r) { return !r.chargeId; });
    if (!open.length) {
      showToast('本轮还没有骑行记录，可直接传曲线分析或先记几趟骑行');
      return;
    }
    var sum = open.reduce(function (a, r) { return a + r.km; }, 0);
    $('#settleSummaryBox').innerHTML = '<div class="agent-headline" style="margin-bottom:4px">本轮共 ' + open.length + ' 趟骑行，合计 <b>' + fmtKm(sum) + ' km</b></div>'
      + '<div style="font-size:12.5px;color:var(--muted)">结算后将记为第 ' + (state.charges.length + 1) + ' 次充电的实际续航，并把本轮里程清零开启新一轮。</div>';
    $('#settleNote').value = '';
    openModal('settleModal');
  }

  function executeSettle(thenUploadCurve) {
    var open = state.rides.filter(function (r) { return !r.chargeId; });
    if (!open.length) return;
    var cid = Store.newId('c');
    var note = $('#settleNote').value.trim().slice(0, 40);
    state.charges.push({ id: cid, time: nowLocal(), note: note, curve: null });
    open.forEach(function (r) { r.chargeId = cid; });
    persist();
    renderAll();
    closeModal('settleModal');
    if (thenUploadCurve) {
      showToast('已结算续航，请选择本次充电曲线截图');
      setTimeout(function () { triggerCurveUpload(cid); }, 220);
    } else {
      showToast('已结算第 ' + state.charges.length + ' 次充电，充完电后随时可补传曲线');
    }
  }

  function unSettleCharge(cid) {
    var ch = byId(state.charges, cid);
    if (!ch) return;
    var ms = state.rides.filter(function (r) { return r.chargeId === cid; });
    if (!confirm('撤销本次结算？' + ms.length + ' 趟骑行将退回「本周期 · 待结算」状态。')) return;
    ms.forEach(function (r) { r.chargeId = null; });
    if (ch.curve && ch.curve.imageId) Store.deleteCurveImage(ch.curve.imageId);
    state.charges = state.charges.filter(function (x) { return x.id !== cid; });
    persist();
    renderAll();
    showToast('已撤销结算');
  }

  /* ---------------- 充电曲线上传与本地智能体交互 ---------------- */
  function triggerCurveUpload(preselectChargeId) {
    state.reuploadChargeId = preselectChargeId || null;
    var input = $('#curveFileInput');
    input.value = '';
    input.click();
  }

  function handleCurveFileSelected(file) {
    if (!file) return;
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      URL.revokeObjectURL(url);
      var extracted = Analyzer.extractFromImage(img);
      if (!extracted.ok) {
        showToast(extracted.reason || '曲线提取失败');
        return;
      }

      state.pendingCurve = {
        img: img,
        extracted: extracted,
        preselectChargeId: state.reuploadChargeId
      };

      var maxW = extracted.ocr.maxPowerW || 200;
      var startHms = extracted.ocr.startTime || '';
      var endHms = extracted.ocr.endTime || '';
      var durMin = extracted.ocr.durationMin || 180;

      $('#curveModalTitle').textContent = '核对曲线识别结果';
      $('#curveConfirmStage').classList.remove('hidden');
      $('#curveReportStage').classList.add('hidden');
      $('#curveErr').classList.remove('show');

      var chip = $('#ocrStatusChip');
      if (extracted.ocr.maxPowerW && extracted.ocr.durationMin) {
        chip.textContent = '✨ 已自动识别上限 ' + maxW + 'W · 时长 ' + Analyzer.formatDur(durMin) + '（可直接微调）';
        chip.style.background = 'var(--good-soft)';
        chip.style.color = 'var(--good)';
      } else {
        chip.textContent = '已自动提取波形！请核对或补充功率上限与时长';
        chip.style.background = 'var(--warn-soft)';
        chip.style.color = 'var(--warn)';
      }

      $('#cMaxW').value = maxW;
      $('#cDurMin').value = durMin;
      $('#cStartHms').value = startHms;
      $('#cEndHms').value = endHms;

      // 填充可关联的充电记录选项
      var sel = $('#cTargetCharge');
      var c = compute();
      var opts = '';
      if (c.chargeList.length) {
        c.chargeList.slice().reverse().forEach(function (ch) {
          var lbl = '第 ' + ch.index + ' 次充电（' + fmtTime(ch.time) + (ch.sum > 0 ? ' · ' + fmtKm(ch.sum) + ' km' : '') + (ch.curve ? ' · 覆盖旧曲线' : '') + '）';
          opts += '<option value="' + esc(ch.id) + '">' + esc(lbl) + '</option>';
        });
      }
      opts += '<option value="__new__">新建一条独立充电曲线记录</option>';
      sel.innerHTML = opts;
      if (state.reuploadChargeId && byId(state.charges, state.reuploadChargeId)) {
        sel.value = state.reuploadChargeId;
      } else if (c.lastCharge && !c.lastCharge.curve) {
        sel.value = c.lastCharge.id;
      } else if (c.chargeList.length) {
        sel.value = c.lastCharge.id;
      } else {
        sel.value = '__new__';
      }

      Analyzer.renderVerificationOverlay($('#curveVerifyCanvas'), img, extracted, maxW);
      openModal('curveModal');
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      showToast('无法读取该图片，请重新选择');
    };
    img.src = url;
  }

  function runAgentOnPendingCurve() {
    var pc = state.pendingCurve;
    if (!pc) return;
    var maxW = parseFloat($('#cMaxW').value);
    var durMin = parseInt($('#cDurMin').value, 10);
    var startHms = $('#cStartHms').value.trim();
    var endHms = $('#cEndHms').value.trim();
    var targetId = $('#cTargetCharge').value;
    var err = $('#curveErr');

    if (!isFinite(maxW) || maxW < 20 || maxW > 2000) { err.textContent = '请输入有效的最大功率（20 ~ 2000 W）'; err.classList.add('show'); return; }
    if (!isFinite(durMin) || durMin < 5 || durMin > 1440) { err.textContent = '请输入有效的充电时长（5 ~ 1440 分钟）'; err.classList.add('show'); return; }

    var c = compute();
    var targetChargeObj = targetId !== '__new__' ? byId(state.charges, targetId) : null;
    var prevKm = 0;
    if (targetChargeObj) {
      prevKm = state.rides.filter(function (r) { return r.chargeId === targetChargeObj.id; })
        .reduce(function (a, r) { return a + r.km; }, 0);
    }

    var metrics = Analyzer.analyzeMetrics(pc.extracted.samples, maxW, durMin, state.meta.vehicle);
    var report = Analyzer.generateAgentReport(metrics, {
      prevCycleKm: prevKm,
      chargeHistory: c.chargeList,
      vehicle: state.meta.vehicle
    });

    var imageId = Store.newId('img');
    var dataUrl = Store.compressImageToDataUrl(pc.img, 780, 0.78);
    Store.saveCurveImage(imageId, dataUrl);

    var curveObj = {
      imageId: imageId,
      uploadedAt: new Date().toISOString(),
      maxPowerW: Math.round(maxW),
      startTime: startHms,
      endTime: endHms,
      durationMin: durMin,
      samples: pc.extracted.samples,
      metrics: metrics,
      report: report
    };

    if (targetChargeObj) {
      if (targetChargeObj.curve && targetChargeObj.curve.imageId) {
        Store.deleteCurveImage(targetChargeObj.curve.imageId);
      }
      targetChargeObj.curve = curveObj;
    } else {
      var newCid = Store.newId('c');
      state.charges.push({ id: newCid, time: nowLocal(), note: '充电曲线分析', curve: curveObj });
      targetId = newCid;
    }

    persist();
    renderAll();
    showCurveReportModal(targetId, dataUrl);
    showToast('本地智能体分析完成！');
  }

  function showCurveReportModal(chargeId, preloadedDataUrl) {
    var ch = byId(state.charges, chargeId);
    if (!ch || !ch.curve) return;
    var cv = ch.curve;
    var m = cv.metrics;
    var rp = cv.report;

    $('#curveModalTitle').textContent = '充电曲线智能诊断报告';
    $('#curveConfirmStage').classList.add('hidden');
    $('#curveReportStage').classList.remove('hidden');

    var reBtn = $('#curveReuploadBtn');
    reBtn.classList.remove('hidden');
    reBtn.onclick = function () {
      closeModal('curveModal');
      setTimeout(function () { triggerCurveUpload(chargeId); }, 180);
    };

    var imgWrap = $('#curveSavedImgWrap');
    var imgEl = $('#curveSavedImg');
    if (preloadedDataUrl) {
      imgEl.src = preloadedDataUrl;
      imgWrap.classList.remove('hidden');
    } else if (cv.imageId) {
      imgWrap.classList.add('hidden');
      Store.getCurveImage(cv.imageId).then(function (url) {
        if (url) { imgEl.src = url; imgWrap.classList.remove('hidden'); }
      });
    } else {
      imgWrap.classList.add('hidden');
    }

    var findingsHtml = (rp.findings || []).map(function (f) {
      return '<div class="finding-item tone-' + esc(f.tone || 'info') + '"><b>' + esc(f.title) + '</b>' + esc(f.text) + '</div>';
    }).join('');

    $('#curveReportContent').innerHTML = '<div class="agent-card">'
      + '<div class="agent-head">'
      + '<span class="badge ' + (m.chargeStatus === 'full' ? 'badge-good' : 'badge-warn') + '">' + esc(rp.statusTag) + '</span>'
      + '<span style="font-size:12px;color:var(--muted)">' + esc(cv.startTime && cv.endTime ? (cv.startTime + ' ~ ' + cv.endTime) : Analyzer.formatDur(cv.durationMin)) + '</span>'
      + '</div>'
      + '<div class="agent-headline">' + esc(rp.headline) + '</div>'
      + '<div class="agent-metrics-row">'
      + '<div class="am-pill"><span>净充入电量</span><strong>' + m.netWh + ' Wh</strong></div>'
      + '<div class="am-pill"><span>本轮预测续航</span><strong>' + fmtKm(rp.rangeLowKm) + '~' + fmtKm(rp.rangeHighKm) + ' km</strong></div>'
      + '<div class="am-pill"><span>电瓶健康度</span><strong>' + rp.healthScore + ' 分</strong></div>'
      + '</div>'
      + '<div class="finding-list">' + findingsHtml + '</div>'
      + '<div class="agent-tip-box">✨ 养护建议：' + esc(rp.tip) + '</div>'
      + '</div>';

    openModal('curveModal');
  }

  /* ---------------- 常用路线管理弹窗 ---------------- */
  function openRoutesModal() {
    renderRoutesEditor();
    openModal('routesModal');
  }
  function renderRoutesEditor() {
    $('#routesEditList').innerHTML = state.meta.routes.map(function (rt) {
      return '<div class="item-card" style="padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px">'
        + '<div><strong>' + esc(rt.label) + '</strong> <span style="font-size:12.5px;color:var(--accent-deep);font-weight:700">' + fmtKm(rt.km) + ' km</span></div>'
        + '<button class="btn btn-danger-soft btn-xs" type="button" data-del-route="' + esc(rt.id) + '">删除</button>'
        + '</div>';
    }).join('');
  }

  /* ---------------- 导出 / 导入（兼容旧版 JSON） ---------------- */
  function exportData() {
    var d = new Date();
    var name = 'scooter-range-v3-backup-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
    var payload = {
      app: 'scooter-range-log',
      version: 3,
      exportedAt: new Date().toISOString(),
      rides: state.rides,
      charges: state.charges,
      meta: state.meta
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 300);
    showToast('已导出备份（' + state.rides.length + ' 骑行 / ' + state.charges.length + ' 充电）');
  }

  function importData(file) {
    var rd = new FileReader();
    rd.onload = function () {
      try {
        var data = JSON.parse(rd.result);
        var nr = (Array.isArray(data.rides) ? data.rides : []).map(Store.normRide).filter(Boolean);
        var nc = (Array.isArray(data.charges) ? data.charges : []).map(Store.normCharge).filter(Boolean);
        if (!nr.length && !nc.length) { showToast('文件中没有有效记录'); return; }
        if (!confirm('将导入 ' + nr.length + ' 条骑行 / ' + nc.length + ' 次充电并覆盖当前数据，确定继续？')) return;
        state.rides = nr;
        state.charges = nc;
        if (data.meta && typeof data.meta === 'object') {
          if (data.meta.vehicle) state.meta.vehicle = Object.assign({}, Store.DEFAULT_VEHICLE, data.meta.vehicle);
          if (Array.isArray(data.meta.routes) && data.meta.routes.length) state.meta.routes = data.meta.routes;
        }
        persist();
        renderVehicleForm();
        renderAll();
        showToast('备份数据已成功导入！');
      } catch (e) {
        showToast('导入失败：JSON 格式不正确');
      }
    };
    rd.readAsText(file);
  }

  /* ---------------- 绑定全部事件 ---------------- */
  function bindEvents(splashCtrl) {
    // 底部导航
    $$('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-go')); });
    });

    // 记录页分段
    $('#segRides').addEventListener('click', function () { switchSeg('rides'); });
    $('#segCharges').addEventListener('click', function () { switchSeg('charges'); });

    // 快捷按钮
    $('#homeAddRideBtn').addEventListener('click', function () { openRideModal('add'); });
    $('#recAddRideBtn').addEventListener('click', function () { openRideModal('add'); });
    $('#homeSettleBtn').addEventListener('click', openSettleModal);
    $('#recSettleBtn').addEventListener('click', openSettleModal);
    $('#topUploadBtn').addEventListener('click', function () { triggerCurveUpload(null); });
    $('#analyzeUploadZone').addEventListener('click', function () { triggerCurveUpload(null); });
    $('#homeGoAnalyzeBtn').addEventListener('click', function () { switchTab('analyze'); });
    $('#manageRoutesBtn').addEventListener('click', openRoutesModal);

    // 常用路线一键打卡
    $('#homeRouteGrid').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-quick-route]');
      if (btn) quickLogRoute(btn.getAttribute('data-quick-route'));
    });

    // 弹窗关闭
    $$('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); });
    });
    $$('.modal-backdrop').forEach(function (bd) {
      bd.addEventListener('click', function (e) { if (e.target === bd) bd.classList.remove('is-open'); });
    });

    // 骑行弹窗
    $$('#quickKmRow button').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var add = parseFloat(btn.getAttribute('data-km')) || 0;
        var cur = parseFloat($('#fKm').value) || 0;
        $('#fKm').value = Math.round((cur + add) * 10) / 10;
      });
    });
    $('#rideSaveBtn').addEventListener('click', saveRide);
    $('#fKm').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveRide(); });

    // 结算弹窗
    $('#settleWithCurveBtn').addEventListener('click', function () { executeSettle(true); });
    $('#settleOnlyBtn').addEventListener('click', function () { executeSettle(false); });

    // 曲线文件选择与联动
    $('#curveFileInput').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) handleCurveFileSelected(e.target.files[0]);
    });
    $('#cMaxW').addEventListener('input', function () {
      if (state.pendingCurve) {
        Analyzer.renderVerificationOverlay($('#curveVerifyCanvas'), state.pendingCurve.img, state.pendingCurve.extracted, $('#cMaxW').value);
      }
    });
    function syncDurationFromTimes() {
      var d = Analyzer.diffMinutesFromHms($('#cStartHms').value.trim(), $('#cEndHms').value.trim());
      if (d && d >= 5 && d <= 1200) $('#cDurMin').value = d;
    }
    $('#cStartHms').addEventListener('change', syncDurationFromTimes);
    $('#cEndHms').addEventListener('change', syncDurationFromTimes);
    $('#curveRunAgentBtn').addEventListener('click', runAgentOnPendingCurve);

    // 骑行与充电列表操作委托
    $('#ridesList').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act'), id = btn.getAttribute('data-id');
      if (act === 'redit') { openRideModal('edit', id); return; }
      if (act === 'rdel') {
        var r = byId(state.rides, id);
        if (!r) return;
        if (confirm('删除这条骑行记录（' + fmtKm(r.km) + ' km）？')) {
          state.rides = state.rides.filter(function (x) { return x.id !== id; });
          state.charges = state.charges.filter(function (ch) {
            return ch.curve || state.rides.some(function (x) { return x.chargeId === ch.id; });
          });
          persist();
          renderAll();
          showToast('已删除骑行记录');
        }
      }
    });

    $('#chargesList').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act'), id = btn.getAttribute('data-id');
      if (act === 'cview') showCurveReportModal(id);
      else if (act === 'cattach') triggerCurveUpload(id);
      else if (act === 'cunsettle') unSettleCharge(id);
      else if (act === 'cdel') {
        if (confirm('删除这条充电曲线记录？')) {
          var ch = byId(state.charges, id);
          if (ch && ch.curve && ch.curve.imageId) Store.deleteCurveImage(ch.curve.imageId);
          state.charges = state.charges.filter(function (x) { return x.id !== id; });
          persist();
          renderAll();
          showToast('已删除');
        }
      }
    });

    // 路线管理弹窗
    $('#routesEditList').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-del-route]');
      if (!btn) return;
      var id = btn.getAttribute('data-del-route');
      state.meta.routes = state.meta.routes.filter(function (x) { return x.id !== id; });
      persist();
      renderRoutesEditor();
      renderAll();
    });
    $('#addRouteBtn').addEventListener('click', function () {
      var lbl = $('#newRouteLabel').value.trim().slice(0, 16);
      var km = parseFloat($('#newRouteKm').value);
      if (!lbl || !isFinite(km) || km <= 0) { showToast('请填写路线名称与有效公里数'); return; }
      state.meta.routes.push({ id: Store.newId('rt'), label: lbl, km: Math.round(km * 10) / 10, note: '自定义路线' });
      $('#newRouteLabel').value = '';
      $('#newRouteKm').value = '';
      persist();
      renderRoutesEditor();
      renderAll();
      showToast('已添加快捷路线');
    });

    // 车辆设置保存
    $('#saveVehicleBtn').addEventListener('click', function () {
      var v = state.meta.vehicle;
      v.name = $('#vName').value.trim().slice(0, 20) || '我的小电瓶车';
      v.chemistry = $('#vChem').value;
      v.voltage = parseInt($('#vVolt').value, 10) || 48;
      v.capacityAh = Math.max(8, Math.min(80, parseFloat($('#vAh').value) || 20));
      v.ratedRangeKm = Math.max(10, Math.min(200, parseFloat($('#vRatedKm').value) || 45));
      v.chargerEff = parseFloat($('#vEff').value) || 0.85;
      v.purchaseDate = $('#vDate').value || '';
      persist();
      renderAll();
      showToast('车辆参数已保存');
    });

    // 主题切换 & 重播动画
    $$('#themePills .theme-pill').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.meta.theme = btn.getAttribute('data-theme-opt');
        applyTheme(state.meta.theme);
        persist();
      });
    });
    $('#replaySplashBtn').addEventListener('click', function () {
      splashCtrl.play(true);
    });

    // 导出导入清空
    $('#exportBtn').addEventListener('click', exportData);
    $('#importBtn').addEventListener('click', function () { $('#importFile').click(); });
    $('#importFile').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) importData(e.target.files[0]);
      e.target.value = '';
    });
    $('#clearBtn').addEventListener('click', function () {
      if (!confirm('确定清空所有本地骑行与充电记录吗？此操作不可撤销。')) return;
      state.rides = [];
      state.charges = [];
      state.meta.standaloneCurves = [];
      Store.clearAllCurveImages();
      persist();
      renderAll();
      showToast('已清空全部记录');
    });

    // Toast 撤销
    $('#toastUndoBtn').addEventListener('click', function () {
      if (state.toastUndoFn) {
        var fn = state.toastUndoFn;
        state.toastUndoFn = null;
        $('#toast').classList.remove('show');
        fn();
      }
    });
  }

  /* ---------------- 启动入口 ---------------- */
  function init() {
    var core = Store.loadCore();
    state.rides = core.rides;
    state.charges = core.charges;
    if (!core.storageOK) $('#warnBanner').style.display = 'block';
    state.meta = Store.loadMeta();

    renderVehicleForm();
    renderAll();

    var splashCtrl = window.SplashController();
    bindEvents(splashCtrl);
    window.replaySplash = function () { splashCtrl.play(true); };
    splashCtrl.play(false);
  }

  init();
})();
