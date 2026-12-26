/* ==========================================================================
   app.js — 电瓶车续航记录本 v3.2 主控制器
   升级内容：
   1. iOS 弹簧风动效体系：底部液态玻璃滑动胶囊、首页表盘扫圈+发光追踪圆点+数字递增、
      「智能分析」切页重置 + 滚入视野现场触发（SOH圆环/进度条、曲线描边、柱状图错峰升起）
   2. 「能跑完吗？」路况/低温实时折算 + 常用路线可行性红绿灯指示 + 结算标签自动带入
   3. 「正在充电」Tesla 式双态表盘倒计时持久化 + 液态脉冲光效 + .ics iPhone 拔电日历提醒
   4. 叠加功率曲线 60fps 手指按住左右拖动连续读数（Scrubbing）
   ========================================================================== */
(function () {
  'use strict';

  var Store = window.ScooterStorage;
  var Analyzer = window.CurveAnalyzer;
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  var SCENARIOS = {
    cold: { factor: 0.80, label: '低温', envTag: '冬季低温' },
    passenger: { factor: 0.85, label: '载人', envTag: '载人' },
    rain: { factor: 0.88, label: '雨风', envTag: '雨天' }
  };

  var state = {
    rides: [],
    charges: [],
    meta: null,
    activeTab: 'home',
    activeSeg: 'rides',
    chargeModalMode: 'start',
    editRideId: null,
    editChargeId: null,
    editRouteId: null,
    settleDepth: 'auto',
    settleTags: [],
    editChargeDepth: 'auto',
    editChargeTags: [],
    expandedChargeIds: {},
    hiddenOverlayKeys: {},
    overlayProbeFrac: null,
    overlayMeta: null,
    selectedRangeIdx: null,
    selectedEnergyIdx: null,
    pendingCurve: null,
    reuploadChargeId: null,
    toastUndoFn: null,
    animatedCards: {},
    analyzeObserver: null,
    gaugeAnimId: null,
    gaugeCurPct: 0,
    gaugeCurVal: 0,
    sohAnimId: null,
    chargeTickTimer: null
  };

  /* ---------------- 通用工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function prefersReducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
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
  function fmtClock(epochMs) {
    var d = new Date(epochMs);
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function fmtEtaDayClock(epochMs) {
    var now = new Date();
    var target = new Date(epochMs);
    var sameDay = now.getFullYear() === target.getFullYear() && now.getMonth() === target.getMonth() && now.getDate() === target.getDate();
    return (sameDay ? '今日 ' : '明日 ') + fmtClock(epochMs);
  }
  function fmtShortDur(min) {
    min = Math.max(0, Math.round(min));
    var h = Math.floor(min / 60), m = min % 60;
    if (h <= 0) return m + ' 分钟';
    if (m === 0) return h + ' 小时';
    return h + ' 小时 ' + m + ' 分';
  }
  function fmtCountdownClock(min) {
    min = Math.max(0, Math.round(min));
    var h = Math.floor(min / 60), m = min % 60;
    if (h <= 0) return String(m);
    return h + ':' + pad(m);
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

  function routeIconSvg(key) {
    var map = {
      bag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>',
      work: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
      city: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V7l8-4v18"/><path d="M19 21V11l-6-4"/></svg>',
      wind: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.7 7.7A2.5 2.5 0 1 1 19 12H2"/><path d="M9.6 4.6A2 2 0 1 1 11 8H2"/><path d="M12.6 19.4A2 2 0 1 0 14 16H2"/></svg>',
      pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s-7-4.5-7-11a7 7 0 1 1 14 0c0 6.5-7 11-7 11z"/><circle cx="12" cy="11" r="2.5"/></svg>'
    };
    return map[key] || map.pin;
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

  /* ---------------- 路况折算 & 路线可行性判断 ---------------- */
  function getScenarioInfo() {
    var list = (state.meta && Array.isArray(state.meta.activeScenarios)) ? state.meta.activeScenarios : [];
    var factor = 1;
    var labels = [];
    var envTags = [];
    list.forEach(function (k) {
      if (SCENARIOS[k]) {
        factor *= SCENARIOS[k].factor;
        labels.push(SCENARIOS[k].label);
        if (envTags.indexOf(SCENARIOS[k].envTag) === -1) envTags.push(SCENARIOS[k].envTag);
      }
    });
    factor = Math.max(0.55, Math.round(factor * 100) / 100);
    return { keys: list, factor: factor, labels: labels, envTags: envTags };
  }

  function routeFeasibility(rt, remainKm) {
    var isRound = /往返/.test((rt.label || '') + ' ' + (rt.note || ''));
    if (isRound) {
      if (remainKm >= rt.km * 1.15) return { cls: 'is-ok', text: '稳妥' };
      if (remainKm >= rt.km * 0.95) return { cls: 'is-warn', text: '偏紧' };
      return { cls: 'is-low', text: '需充电' };
    }
    if (remainKm >= rt.km * 2 * 1.1) return { cls: 'is-ok', text: '往返稳' };
    if (remainKm >= rt.km * 1.05) return { cls: 'is-warn', text: '够单程' };
    return { cls: 'is-low', text: '需充电' };
  }

  /* ---------------- 核心统计计算（支持浅放补电与路况实时折算） ---------------- */
  function isChargeShallow(ch, vehicle) {
    var d = ch.depth || 'auto';
    if (d === 'topup' || d === 'half') return true;
    if (d === 'empty') return false;
    if (ch.curve && ch.curve.report && typeof ch.curve.report.isShallowTopup === 'boolean') {
      return ch.curve.report.isShallowTopup;
    }
    var rated = (vehicle && vehicle.ratedRangeKm) || 45;
    return ch.sum > 0 && ch.sum < rated * 0.55;
  }

  function compute() {
    state.rides.sort(cmpTime);
    state.charges.sort(cmpTime);
    var v = state.meta.vehicle;

    var open = state.rides.filter(function (r) { return !r.chargeId; });
    var totalKm = 0, openKm = 0;
    state.rides.forEach(function (r) { totalKm += r.km; });
    open.forEach(function (r) { openKm += r.km; });

    var chargeList = state.charges.map(function (c, idx) {
      var ms = state.rides.filter(function (r) { return r.chargeId === c.id; });
      var sum = ms.reduce(function (a, r) { return a + r.km; }, 0);
      var obj = {
        index: idx + 1,
        id: c.id,
        time: c.time,
        note: c.note || '',
        depth: c.depth || 'auto',
        tags: Array.isArray(c.tags) ? c.tags : [],
        rides: ms,
        sum: Math.round(sum * 10) / 10,
        cnt: ms.length,
        avg: ms.length ? sum / ms.length : 0,
        curve: c.curve || null
      };
      obj.isShallow = isChargeShallow(obj, v);
      return obj;
    });

    var fullCycles = chargeList.filter(function (c) { return c.sum > 0 && !c.isShallow; });
    var anyCycles = chargeList.filter(function (c) { return c.sum > 0; });
    var avgFullCharge = fullCycles.length
      ? fullCycles.reduce(function (a, c) { return a + c.sum; }, 0) / fullCycles.length
      : null;
    var avgAnyCharge = anyCycles.length
      ? anyCycles.reduce(function (a, c) { return a + c.sum; }, 0) / anyCycles.length
      : null;

    var allCurves = [];
    chargeList.forEach(function (c) {
      if (c.curve && c.curve.samples && c.curve.samples.length) {
        allCurves.push({
          key: c.id,
          label: '第' + c.index + '次充电 (' + fmtTime(c.time) + ')',
          shortLabel: '第' + c.index + '次',
          chargeId: c.id,
          time: c.time,
          sumKm: c.sum,
          tags: c.tags,
          isShallow: c.isShallow,
          curve: c.curve
        });
      }
    });

    var latestCurveItem = allCurves.length ? allCurves[allCurves.length - 1] : null;
    var latestReport = latestCurveItem && latestCurveItem.curve.report ? latestCurveItem.curve.report : null;

    var basePredictedCycleKm = v.ratedRangeKm || 45;
    var predSource = '车辆标称参考（首次使用）';
    if (latestReport && latestReport.predictedRangeKm) {
      basePredictedCycleKm = latestReport.predictedRangeKm;
      predSource = '智能体根据充电曲线与能耗折算';
    } else if (avgFullCharge != null) {
      basePredictedCycleKm = Math.round(avgFullCharge * 10) / 10;
      predSource = '根据历史满放满充均值估算';
    }

    var scenario = getScenarioInfo();
    var predictedCycleKm = Math.round(basePredictedCycleKm * scenario.factor * 10) / 10;
    var remainKm = Math.max(0, Math.round((predictedCycleKm - openKm) * 10) / 10);
    var remainPct = predictedCycleKm > 0 ? clamp(Math.round((remainKm / predictedCycleKm) * 100), 0, 100) : 0;

    return {
      allRides: state.rides.length,
      openRides: open.length,
      openKm: Math.round(openKm * 10) / 10,
      totalKm: Math.round(totalKm * 10) / 10,
      chargeList: chargeList,
      chargeCount: chargeList.length,
      fullCycleCount: fullCycles.length,
      avgCharge: avgFullCharge,
      avgAnyCharge: avgAnyCharge,
      lastCharge: chargeList.length ? chargeList[chargeList.length - 1] : null,
      allCurves: allCurves,
      latestCurveItem: latestCurveItem,
      latestReport: latestReport,
      basePredictedCycleKm: basePredictedCycleKm,
      scenario: scenario,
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

  /* ---------------- 首页弧形表盘同步 rAF 动效（弧线 + 光点 + 数字） ---------------- */
  function setGaugeVisual(pct, level) {
    var arc = $('#gaugeArc');
    var tipGroup = $('#gaugeTipGroup');
    var tipHalo = $('#gaugeTipHalo');
    var tipDot = $('#gaugeTipDot');
    var tipCore = $('#gaugeTipCore');
    if (!arc) return;

    var totalLen = 303.2;
    try { totalLen = arc.getTotalLength() || 303.2; } catch (e) {}
    var p = clamp(pct / 100, 0, 1);

    arc.setAttribute('stroke-dasharray', totalLen.toFixed(1));
    arc.style.strokeDashoffset = (totalLen * (1 - p)).toFixed(2);
    arc.setAttribute('stroke',
      level === 'charging' ? 'url(#gaugeGradCharge)'
        : level === 'low' ? 'url(#gaugeGradLow)'
        : level === 'warn' ? 'url(#gaugeGradWarn)'
        : 'url(#gaugeGradOk)'
    );

    var dotColor = level === 'charging' ? '#10b981'
      : level === 'low' ? '#f43f5e'
      : level === 'warn' ? '#f59e0b'
      : '#0ea5e9';

    if (tipDot && tipHalo && tipCore && tipGroup) {
      try {
        var pt = arc.getPointAtLength(totalLen * p);
        tipHalo.setAttribute('cx', pt.x.toFixed(2));
        tipHalo.setAttribute('cy', pt.y.toFixed(2));
        tipDot.setAttribute('cx', pt.x.toFixed(2));
        tipDot.setAttribute('cy', pt.y.toFixed(2));
        tipCore.setAttribute('cx', pt.x.toFixed(2));
        tipCore.setAttribute('cy', pt.y.toFixed(2));
        tipHalo.setAttribute('fill', dotColor);
        tipDot.setAttribute('fill', dotColor);
        tipGroup.style.opacity = p <= 0.005 ? '0.25' : '1';
      } catch (e) {}
    }
  }

  function animateHeroGauge(opts) {
    // opts: { targetPct, targetVal, level, fromZero, formatVal, formatPct }
    if (state.gaugeAnimId) {
      cancelAnimationFrame(state.gaugeAnimId);
      state.gaugeAnimId = null;
    }
    var numEl = $('#heroRemainKm');
    var pctEl = $('#heroRemainPct');
    var targetPct = clamp(opts.targetPct, 0, 100);
    var targetVal = opts.targetVal;

    if (prefersReducedMotion()) {
      state.gaugeCurPct = targetPct;
      state.gaugeCurVal = targetVal;
      setGaugeVisual(targetPct, opts.level);
      if (numEl) numEl.textContent = opts.formatVal(targetVal);
      if (pctEl) pctEl.textContent = opts.formatPct(targetPct);
      return;
    }

    var startPct = opts.fromZero ? 0 : state.gaugeCurPct;
    var startVal = opts.fromZero ? 0 : state.gaugeCurVal;
    var duration = opts.fromZero ? 740 : 480;
    var t0 = performance.now();

    function frame(now) {
      var raw = clamp((now - t0) / duration, 0, 1);
      // 柔和 iOS 弹簧减速曲线
      var ease = 1 - Math.pow(1 - raw, 3.15);
      var curPct = startPct + (targetPct - startPct) * ease;
      var curVal = startVal + (targetVal - startVal) * ease;
      state.gaugeCurPct = curPct;
      state.gaugeCurVal = curVal;

      setGaugeVisual(curPct, opts.level);
      if (numEl) numEl.textContent = opts.formatVal(raw >= 1 ? targetVal : curVal);
      if (pctEl) pctEl.textContent = opts.formatPct(Math.round(raw >= 1 ? targetPct : curPct));

      if (raw < 1) {
        state.gaugeAnimId = requestAnimationFrame(frame);
      } else {
        state.gaugeAnimId = null;
      }
    }
    state.gaugeAnimId = requestAnimationFrame(frame);
  }

  /* ---------------- 底部液态玻璃滑动胶囊 ---------------- */
  function updateTabbarPill(instant) {
    var pill = $('#tabbarPill');
    var activeBtn = document.querySelector('.tab-btn[data-go="' + state.activeTab + '"]');
    if (!pill || !activeBtn) return;
    if (instant) pill.style.transition = 'none';
    pill.style.width = activeBtn.offsetWidth + 'px';
    pill.style.transform = 'translateX(' + (activeBtn.offsetLeft - 6) + 'px)';
    if (instant) {
      void pill.offsetWidth;
      pill.style.transition = '';
    }
  }

  /* ---------------- 卡片轻量错峰入场 ---------------- */
  function animateViewCards(viewSelector) {
    if (prefersReducedMotion()) return;
    var view = $(viewSelector);
    if (!view) return;
    var items = Array.prototype.slice.call(view.querySelectorAll('.glass-card, .stat-tile, .item-card')).slice(0, 10);
    items.forEach(function (el) {
      el.classList.remove('is-shown');
      el.classList.add('stagger-item');
      el.style.transitionDelay = '0ms';
    });
    void view.offsetWidth;
    requestAnimationFrame(function () {
      items.forEach(function (el, idx) {
        el.style.transitionDelay = (idx * 45) + 'ms';
        el.classList.add('is-shown');
      });
    });
  }

  /* ---------------- 充电估算 & .ics 日历提醒 ---------------- */
  function estimateChargeMinutes(c) {
    var v = state.meta.vehicle;
    var nomWh = (v.voltage || 48) * (v.capacityAh || 20);
    var usableWh = nomWh * (v.chemistry === 'lithium' ? 0.92 : 0.82);
    var dod = c.openKm > 0
      ? clamp(c.openKm / Math.max(10, c.basePredictedCycleKm), 0.15, 0.95)
      : 0.55;
    var needWh = usableWh * dod;

    var avgNetW = 0;
    var speedSource = '按电池规格估算';
    if (c.allCurves.length) {
      var speeds = c.allCurves.map(function (it) {
        var durH = Math.max(0.25, (it.curve.durationMin || 180) / 60);
        return (it.curve.metrics && it.curve.metrics.netWh ? it.curve.metrics.netWh : 300) / durH;
      }).filter(function (w) { return w >= 40 && w <= 600; });
      if (speeds.length) {
        avgNetW = speeds.reduce(function (a, b) { return a + b; }, 0) / speeds.length;
        speedSource = '参考近 ' + speeds.length + ' 次曲线均速 (~' + Math.round(avgNetW) + 'W)';
      }
    }
    if (!avgNetW) avgNetW = clamp(nomWh * 0.145, 75, 280);

    var rawMin = (needWh / avgNetW) * 60 + (v.chemistry === 'lithium' ? 15 : 30);
    var estMin = Math.round(clamp(rawMin, 30, 600) / 5) * 5;
    return {
      estMin: estMin,
      dodPct: Math.round(dod * 100),
      needWh: Math.round(needWh),
      speedSource: speedSource
    };
  }

  function toIcsUtc(dateObj) {
    return dateObj.getUTCFullYear()
      + pad(dateObj.getUTCMonth() + 1)
      + pad(dateObj.getUTCDate()) + 'T'
      + pad(dateObj.getUTCHours())
      + pad(dateObj.getUTCMinutes())
      + pad(dateObj.getUTCSeconds()) + 'Z';
  }

  function downloadChargeIcs(ac) {
    if (!ac) return;
    var start = new Date(ac.estEndAt);
    var end = new Date(ac.estEndAt + 10 * 60000);
    var now = new Date();
    var vName = (state.meta.vehicle && state.meta.vehicle.name) || '电瓶车';
    var uid = 'scooter-charge-' + ac.startedAt + '@scooter-range.local';
    var desc = vName + '于 ' + fmtClock(ac.startedAt) + ' 开始充电（预计 ' + fmtShortDur(ac.estDurationMin) + '），请及时拔电防止电瓶过充鼓包。' + (ac.note ? (' 备注：' + ac.note) : '');
    var lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//ScooterRangeLog//CN',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      'UID:' + uid,
      'DTSTAMP:' + toIcsUtc(now),
      'DTSTART:' + toIcsUtc(start),
      'DTEND:' + toIcsUtc(end),
      'SUMMARY:⚡ ' + vName + '预计已充满，记得拔电防过充',
      'DESCRIPTION:' + desc.replace(/\r?\n/g, ' '),
      'BEGIN:VALARM',
      'TRIGGER:-PT5M',
      'ACTION:DISPLAY',
      'DESCRIPTION:还有 5 分钟预计充满，准备拔电',
      'END:VALARM',
      'BEGIN:VALARM',
      'TRIGGER:PT0M',
      'ACTION:DISPLAY',
      'DESCRIPTION:电瓶车预计已充满，请及时拔电',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ];
    var blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = '电瓶车拔电提醒.ics';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 400);
    showToast('已生成拔电提醒（预计 ' + fmtClock(ac.estEndAt) + '），请在日历弹窗点「添加」');
  }

  function syncChargeTicker() {
    if (state.chargeTickTimer) {
      clearInterval(state.chargeTickTimer);
      state.chargeTickTimer = null;
    }
    if (state.meta && state.meta.activeCharge) {
      state.chargeTickTimer = setInterval(function () {
        if (state.activeTab === 'home' && state.meta.activeCharge) {
          renderHome(compute(), 'smooth');
        }
      }, 15000);
    }
  }

  /* ---------------- 渲染顶部与首页 ---------------- */
  function renderHeader() {
    var v = state.meta.vehicle;
    var chemMap = { lead_acid: '铅酸电池', graphene: '石墨烯电池', lithium: '锂电池' };
    $('#vehicleTitle').textContent = v.name || '电瓶车续航记录本';
    $('#vehicleSpecLine').textContent = v.voltage + 'V ' + v.capacityAh + 'Ah ' + (chemMap[v.chemistry] || '铅酸电池') + ' · 离线智能诊断';
  }

  function renderHome(c, gaugeAnimMode) {
    // gaugeAnimMode: 'fromZero' | 'smooth' | undefined (defaults to 'smooth')
    var fromZero = gaugeAnimMode === 'fromZero';
    var card = $('#heroGaugeCard');
    var ac = state.meta.activeCharge;

    // 同步路况胶囊状态
    var scKeys = c.scenario.keys;
    $$('#homeScenarioBar .scenario-pill').forEach(function (btn) {
      var k = btn.getAttribute('data-sc');
      var on = k === 'normal' ? scKeys.length === 0 : scKeys.indexOf(k) !== -1;
      btn.classList.toggle('is-active', on);
    });

    if (ac) {
      // ===== 充电进行中双态表盘 =====
      card.setAttribute('data-level', 'charging');
      $('#homeScenarioBar').classList.add('hidden');
      $('#chargingMetaBar').classList.remove('hidden');
      $('#heroNormalCta').classList.add('hidden');
      $('#heroChargingCta').classList.remove('hidden');

      var elapsedMin = Math.max(0, Math.round((Date.now() - ac.startedAt) / 60000));
      var remainMin = Math.max(0, Math.round((ac.estEndAt - Date.now()) / 60000));
      var progressFrac = clamp(elapsedMin / Math.max(1, ac.estDurationMin), 0, 1);
      var estSoc = Math.round(ac.startRemainPct + (100 - ac.startRemainPct) * progressFrac);
      var isDone = remainMin <= 0;

      $('#heroGaugeLabel').textContent = isDone ? '预计已充满' : '预计充满还需';
      $('#heroGaugeUnit').textContent = isDone ? '建议及时拔电' : (remainMin >= 60 ? '小时:分钟' : '分钟');
      $('#heroStatusBadge').innerHTML = isDone
        ? '<span class="dot"></span>预计已充满 · 及时拔电防过充'
        : '<span class="dot"></span>正在充电 · 预计 ' + fmtClock(ac.estEndAt) + ' 充满';

      $('#heroKv1Label').textContent = '已充时长';
      $('#heroOpenKm').innerHTML = esc(fmtShortDur(elapsedMin));
      $('#heroKv2Label').textContent = '预计充满';
      $('#heroPredKm').innerHTML = esc(fmtClock(ac.estEndAt)) + '<small>' + (isDone ? '已到点' : '准点提醒') + '</small>';
      $('#heroAgentLine').textContent = isDone
        ? '已达到预计充满时长！拔电后点下方「拔电结算并传曲线」，智能体将自动分析本次波形与电瓶健康度。'
        : '充电计时后台持久保存（关闭 App 也不丢）。可点「加拔电提醒」同步到 iPhone 日历防过充。';
      $('#chargingMetaText').textContent = '⚡ ' + fmtClock(ac.startedAt) + ' 开始 · 预计 ' + fmtShortDur(ac.estDurationMin) + (ac.note ? (' · ' + ac.note) : '');

      animateHeroGauge({
        targetPct: estSoc,
        targetVal: remainMin,
        level: 'charging',
        fromZero: fromZero,
        formatVal: function (v) {
          var m = Math.max(0, Math.round(v));
          return m <= 0 ? '已满' : fmtCountdownClock(m);
        },
        formatPct: function (p) { return '已充约 ' + p + '%'; }
      });
    } else {
      // ===== 正常续航预估表盘 =====
      var level = c.remainPct <= 20 ? 'low' : c.remainPct <= 42 ? 'warn' : 'ok';
      card.setAttribute('data-level', level);
      $('#homeScenarioBar').classList.remove('hidden');
      $('#chargingMetaBar').classList.add('hidden');
      $('#heroNormalCta').classList.remove('hidden');
      $('#heroChargingCta').classList.add('hidden');

      $('#heroGaugeLabel').textContent = scKeys.length ? '折算剩余续航' : '预计剩余续航';
      $('#heroGaugeUnit').textContent = '公里 (km)';
      $('#heroKv1Label').textContent = '本轮已骑行';
      $('#heroOpenKm').innerHTML = esc(fmtKm(c.openKm)) + '<small>km (' + c.openRides + '趟)</small>';
      $('#heroKv2Label').textContent = scKeys.length ? '折算满程' : '本轮预测满程';
      $('#heroPredKm').innerHTML = esc(fmtKm(c.predictedCycleKm)) + '<small>km</small>';

      var badge = $('#heroStatusBadge');
      if (level === 'low') badge.innerHTML = '<span class="dot"></span>余量偏低 · 建议尽快充电';
      else if (level === 'warn') badge.innerHTML = '<span class="dot"></span>电量过半 · 留意下一趟行程';
      else if (c.openRides === 0 && c.chargeCount > 0) badge.innerHTML = '<span class="dot"></span>本轮已就绪 · 满电待发';
      else badge.innerHTML = '<span class="dot"></span>电量充沛 · 可安心出行';

      if (scKeys.length) {
        $('#heroAgentLine').textContent = '已按「' + c.scenario.labels.join(' + ') + '」实时折算续航（×' + Math.round(c.scenario.factor * 100) + '%），下方路线状态灯已同步更新。';
      } else if (c.latestReport) {
        $('#heroAgentLine').textContent = c.latestReport.headline;
      } else if (c.allRides === 0) {
        $('#heroAgentLine').textContent = '首次使用：当前按车辆标称 ' + fmtKm(c.predictedCycleKm) + ' km 预估，点下方快捷路线或「记录本次骑行」即可开始！';
      } else {
        $('#heroAgentLine').textContent = '当前依据「' + c.predSource + '」估算剩余续航；充完电点右上角「传曲线」解锁精准诊断。';
      }

      animateHeroGauge({
        targetPct: c.remainPct,
        targetVal: c.remainKm,
        level: level,
        fromZero: fromZero,
        formatVal: function (v) { return fmtKm(v); },
        formatPct: function (p) { return '约 ' + p + '%'; }
      });
    }

    // 常用路线快捷网格（带场景图标 + 实时「能跑完吗？」状态指示灯）
    $('#homeRouteGrid').innerHTML = state.meta.routes.map(function (rt) {
      var feas = routeFeasibility(rt, c.remainKm);
      return '<button class="route-chip" type="button" data-quick-route="' + esc(rt.id) + '">'
        + '<div class="route-head"><span class="route-ico">' + routeIconSvg(rt.icon) + '</span>'
        + '<span class="route-chip-name">' + esc(rt.label) + '</span></div>'
        + '<div class="route-chip-foot">'
        + '<span class="route-feas ' + feas.cls + '"><i></i>' + feas.text + '</span>'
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
      $('#stAvgSub').textContent = '基于 ' + c.fullCycleCount + ' 次满放循环';
    } else if (c.avgAnyCharge != null) {
      $('#stAvg').innerHTML = esc(fmtKm(c.avgAnyCharge)) + '<small>km</small>';
      $('#stAvgSub').textContent = '当前均为浅放补电均值';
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
        + '<div class="am-pill"><span>净补能</span><strong>' + m.netWh + ' Wh</strong></div>'
        + '<div class="am-pill"><span>预计满程</span><strong>' + fmtKm(rp.predictedRangeKm) + ' km</strong></div>'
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

  /* ---------------- 渲染记录页（含可展开的骑行明细与编辑入口） ---------------- */
  function renderRecords(c) {
    $('#segRideCnt').textContent = c.allRides;
    $('#segChargeCnt').textContent = c.chargeCount;

    var chargeIdxMap = {};
    c.chargeList.forEach(function (ch) { chargeIdxMap[ch.id] = ch.index; });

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

    var cList = $('#chargesList');
    if (!c.chargeCount) {
      cList.innerHTML = '<div class="glass-card empty-state">还没有充电结算记录。去充电时点「去充电 / 结算」，本轮骑行会自动汇总并清零。</div>';
    } else {
      var revCharges = c.chargeList.slice().reverse();
      cList.innerHTML = revCharges.map(function (ch) {
        var hasCurve = !!ch.curve;
        var cvBadges = '<span class="badge badge-open">第 ' + ch.index + ' 次</span>';
        if (ch.sum > 0 && ch.isShallow) cvBadges += '<span class="badge badge-closed">浅放补电</span>';
        if (hasCurve && ch.curve.report) {
          var stGood = ch.curve.metrics && ch.curve.metrics.chargeStatus === 'full';
          cvBadges += '<span class="badge ' + (stGood ? 'badge-good' : 'badge-warn') + '">⚡ ' + esc(ch.curve.report.statusTag) + ' · ' + ch.curve.metrics.netWh + 'Wh</span>';
        } else {
          cvBadges += '<span class="badge badge-closed">未传曲线</span>';
        }
        (ch.tags || []).forEach(function (tg) {
          cvBadges += '<span class="badge badge-closed">' + esc(tg) + '</span>';
        });

        var extraLine = '';
        if (hasCurve && ch.curve.report) {
          extraLine = '<div class="item-note">智能体：预测下轮 ' + fmtKm(ch.curve.report.predictedRangeKm) + ' km · 健康 ' + ch.curve.report.healthScore + ' 分'
            + (ch.curve.report.whPerKm ? (' · 电耗 ' + ch.curve.report.whPerKm + ' Wh/km') : '') + '</div>';
        }

        var expanded = !!state.expandedChargeIds[ch.id];
        var drawerHtml = '';
        if (expanded && ch.rides.length) {
          drawerHtml = '<div class="charge-rides-drawer">'
            + ch.rides.slice().sort(cmpTime).reverse().map(function (r) {
                return '<div class="drawer-ride-row"><span>' + esc(fmtTime(r.time)) + (r.note ? (' · ' + esc(r.note)) : '') + '</span><b>' + esc(fmtKm(r.km)) + ' km</b></div>';
              }).join('')
            + '</div>';
        }

        return '<div class="item-card">'
          + '<div class="item-top">'
          + '<div><div class="item-km">' + (ch.sum > 0 ? esc(fmtKm(ch.sum)) + '<small>km</small>' : '<span style="font-size:16px">独立曲线记录</span>') + '</div>'
          + '<div class="item-meta mono">' + esc(fmtFullDate(ch.time)) + (ch.cnt ? (' · ' + ch.cnt + ' 趟骑行') : '') + '</div></div>'
          + '<div class="item-badges">' + cvBadges + '</div>'
          + '</div>'
          + (ch.note ? '<div class="item-note">备注：' + esc(ch.note) + '</div>' : '')
          + extraLine
          + drawerHtml
          + '<div class="item-foot">'
          + (ch.cnt > 0
              ? '<button class="btn btn-ghost btn-xs" type="button" data-act="cexpand" data-id="' + esc(ch.id) + '">' + (expanded ? '收起明细' : ('明细 (' + ch.cnt + ')')) + '</button>'
              : '')
          + '<div class="item-actions">'
          + '<button class="btn btn-ghost btn-xs" type="button" data-act="cedit" data-id="' + esc(ch.id) + '">编辑</button>'
          + (hasCurve
              ? '<button class="btn btn-soft btn-xs" type="button" data-act="cview" data-id="' + esc(ch.id) + '">曲线报告</button>'
              : '<button class="btn btn-emerald btn-xs" type="button" data-act="cattach" data-id="' + esc(ch.id) + '">⚡ 补传曲线</button>')
          + (ch.cnt > 0
              ? '<button class="btn btn-danger-soft btn-xs" type="button" data-act="cunsettle" data-id="' + esc(ch.id) + '">撤销</button>'
              : '<button class="btn btn-danger-soft btn-xs" type="button" data-act="cdel" data-id="' + esc(ch.id) + '">删除</button>')
          + '</div></div></div>';
      }).join('');
    }
  }

  /* ---------------- 渲染智能分析页与滚动触发动效 ---------------- */
  function renderAnalyze(c) {
    renderSohCard(c, !!state.animatedCards.soh);
    renderOverlayCurvesChart(c, !!state.animatedCards.overlay);
    renderRangeTrendChart(c, !!state.animatedCards.range);
    renderEnergyTrendChart(c, !!state.animatedCards.energy);
  }

  function renderSohCard(c, isRevealed) {
    var sohBox = $('#sohBody');
    var gradeBadge = $('#sohGradeBadge');
    if (!c.latestReport) {
      gradeBadge.textContent = '待上传曲线';
      gradeBadge.className = 'badge badge-open';
      sohBox.innerHTML = '<div class="chart-empty">上传至少 1 张充电功率曲线截图后，本地智能体将自动评估电瓶健康度（SOH）并拆解四维指标。</div>';
      return;
    }
    var rp = c.latestReport;
    var bd = rp.breakdown;
    gradeBadge.textContent = rp.healthGrade + ' · ' + rp.healthScore + '分';
    gradeBadge.className = 'badge ' + (rp.healthScore >= 82 ? 'badge-good' : 'badge-warn');
    var circ = 2 * Math.PI * 44;
    var targetOffset = circ * (1 - rp.healthScore / 100);
    var initOffset = (isRevealed || prefersReducedMotion()) ? targetOffset : circ;
    var initScore = (isRevealed || prefersReducedMotion()) ? rp.healthScore : 0;

    sohBox.innerHTML = '<div class="soh-grid">'
      + '<div class="soh-ring-box">'
      + '<svg viewBox="0 0 100 100">'
      + '<defs><linearGradient id="sohRingGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#10b981"/></linearGradient></defs>'
      + '<circle cx="50" cy="50" r="44" fill="none" stroke="currentColor" stroke-opacity="0.14" stroke-width="9"/>'
      + '<circle id="sohRingProgress" class="soh-ring-progress" cx="50" cy="50" r="44" fill="none" stroke="url(#sohRingGrad)" stroke-width="9" stroke-linecap="round" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + initOffset.toFixed(1) + '" data-target-offset="' + targetOffset.toFixed(1) + '" data-circ="' + circ.toFixed(1) + '"/>'
      + '</svg>'
      + '<div class="soh-ring-text"><strong id="sohScoreNum" data-target-score="' + rp.healthScore + '">' + initScore + '</strong><span>SOH 评分</span></div>'
      + '</div>'
      + '<div class="dim-bars">'
      + dimRow('曲线完整度', bd.curve, isRevealed, 0)
      + dimRow('浮充健康度', bd.floatHealth, isRevealed, 1)
      + dimRow('容量补能比', bd.capacity, isRevealed, 2)
      + dimRow('续航保持率', bd.trend, isRevealed, 3)
      + '</div></div>'
      + '<div class="agent-tip-box" style="margin-top:12px">🔋 ' + esc(rp.tip) + '</div>';
  }

  function dimRow(label, score, isRevealed, idx) {
    var pct = clamp(score, 0, 100);
    var initW = (isRevealed || prefersReducedMotion()) ? pct : 0;
    return '<div class="dim-row"><span>' + esc(label) + '</span>'
      + '<div class="dim-track"><div class="dim-fill" data-target-w="' + pct + '" style="width:' + initW + '%;transition-delay:' + (idx * 75) + 'ms"></div></div>'
      + '<span>' + score + '</span></div>';
  }

  function niceMax(v) {
    if (!(v > 0)) return 10;
    var p = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var n = v / p;
    var m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return m * p;
  }

  function primeStrokeDrawPaths(container, isRevealed) {
    if (!container) return;
    var paths = Array.prototype.slice.call(container.querySelectorAll('.curve-draw-path'));
    paths.forEach(function (p) {
      var len = 0;
      try { len = p.getTotalLength() || 600; } catch (e) { len = 600; }
      p.setAttribute('data-len', len.toFixed(1));
      p.style.strokeDasharray = len.toFixed(1);
      if (isRevealed || prefersReducedMotion()) {
        p.style.transition = 'none';
        p.style.strokeDashoffset = '0';
      } else {
        p.style.transition = 'none';
        p.style.strokeDashoffset = len.toFixed(1);
      }
    });
  }

  function renderOverlayCurvesChart(c, isRevealed) {
    var box = $('#overlayCurvesChart');
    var leg = $('#overlayCurvesLegend');
    var dbar = $('#overlayDetailBar');
    var recent = c.allCurves.slice(-5);
    if (!recent.length) {
      box.innerHTML = '<div class="chart-empty">上传充电曲线后，这里会按真实时间轴（分钟）叠加历次功率波形，方便对比恒流时长和浮充变化。</div>';
      leg.innerHTML = '';
      dbar.classList.remove('show');
      state.overlayMeta = null;
      return;
    }

    var palette = ['#0ea5e9', '#10b981', '#f59e0b', '#8b5cf6', '#f43f5e'];
    var visible = recent.filter(function (it) { return !state.hiddenOverlayKeys[it.key]; });
    var activeSet = visible.length ? visible : recent;

    var maxW = 0, maxMin = 0;
    activeSet.forEach(function (it) {
      maxW = Math.max(maxW, it.curve.maxPowerW || 200);
      maxMin = Math.max(maxMin, it.curve.durationMin || 180);
    });
    maxW = niceMax(maxW);
    maxMin = Math.max(60, Math.ceil(maxMin / 30) * 30);

    var W = 540, H = 228, L = 42, R = 16, T = 18, B = 32;
    var pw = W - L - R, ph = H - T - B;
    var gx = function (min) { return L + (min / maxMin) * pw; };
    var gy = function (w) { return T + ph * (1 - w / maxW); };

    var svg = '';
    for (var g = 0; g <= 4; g++) {
      var val = maxW * g / 4, yy = gy(val);
      svg += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="currentColor" stroke-opacity="0.12" stroke-dasharray="4 4"/>'
        + '<text x="' + (L - 7) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + Math.round(val) + 'W</text>';
    }
    for (var xs = 0; xs <= 4; xs++) {
      var mVal = Math.round(maxMin * xs / 4);
      svg += '<text x="' + gx(mVal) + '" y="' + (H - 10) + '" text-anchor="middle" font-size="10.5" fill="var(--muted)">' + (mVal >= 60 ? (Math.round(mVal / 6) / 10 + 'h') : (mVal + 'm')) + '</text>';
    }

    var metaSeries = [];
    var drawIdx = 0;
    recent.forEach(function (it, idx) {
      if (state.hiddenOverlayKeys[it.key] && visible.length) return;
      var col = palette[idx % palette.length];
      var samples = it.curve.samples;
      var dur = it.curve.durationMin;
      var mx = it.curve.maxPowerW;
      var dStr = samples.map(function (v, i) {
        var tMin = (i / (samples.length - 1)) * dur;
        return (i === 0 ? 'M' : 'L') + gx(tMin).toFixed(1) + ' ' + gy(v * mx).toFixed(1);
      }).join(' ');
      var isLatest = idx === recent.length - 1;
      svg += '<path class="curve-draw-path" data-draw-idx="' + drawIdx + '" fill="none" stroke="' + col + '" stroke-width="' + (isLatest ? '2.8' : '2') + '" stroke-opacity="' + (isLatest ? '1' : '0.82') + '" stroke-linejoin="round" stroke-linecap="round" d="' + dStr + '"/>';
      metaSeries.push({
        shortLabel: it.shortLabel,
        col: col,
        samples: samples,
        dur: dur,
        mx: mx
      });
      drawIdx++;
    });

    // 独立 60fps 探针层（手指拖动不重绘曲线、不重触发动画）
    svg += '<g id="overlayProbeGroup" pointer-events="none"></g>';

    box.innerHTML = '<svg id="overlaySvg" class="overlay-svg" viewBox="0 0 ' + W + ' ' + H + '">' + svg + '</svg>';
    state.overlayMeta = { W: W, H: H, L: L, T: T, pw: pw, ph: ph, maxMin: maxMin, maxW: maxW, series: metaSeries };

    primeStrokeDrawPaths(box, isRevealed);
    bindOverlayScrubbing();
    updateOverlayProbe(state.overlayProbeFrac);

    leg.innerHTML = recent.map(function (it, idx) {
      var col = palette[idx % palette.length];
      var muted = !!state.hiddenOverlayKeys[it.key];
      return '<button type="button" class="legend-item ' + (muted ? 'is-muted' : '') + '" data-toggle-curve="' + esc(it.key) + '">'
        + '<i class="legend-dot" style="background:' + col + '"></i>'
        + esc(it.shortLabel) + ' · ' + Analyzer.formatDur(it.curve.durationMin) + ' · ' + it.curve.metrics.netWh + 'Wh'
        + '</button>';
    }).join('');
  }

  function updateOverlayProbe(frac) {
    var meta = state.overlayMeta;
    var pg = $('#overlayProbeGroup');
    var dbar = $('#overlayDetailBar');
    if (!meta || !pg || !dbar) return;

    if (frac == null || !isFinite(frac)) {
      pg.innerHTML = '';
      dbar.classList.remove('show');
      return;
    }
    var probeMin = Math.round(clamp(frac, 0, 1) * meta.maxMin);
    var gx = function (min) { return meta.L + (min / meta.maxMin) * meta.pw; };
    var gy = function (w) { return meta.T + meta.ph * (1 - w / meta.maxW); };
    var px = gx(probeMin);

    var html = '<line x1="' + px.toFixed(1) + '" y1="' + meta.T + '" x2="' + px.toFixed(1) + '" y2="' + (meta.T + meta.ph) + '" stroke="var(--accent)" stroke-width="1.4" stroke-dasharray="3 3"/>';
    var items = [];
    meta.series.forEach(function (sr) {
      if (probeMin <= sr.dur) {
        var f = (probeMin / Math.max(1, sr.dur)) * (sr.samples.length - 1);
        var i0 = Math.floor(f), i1 = Math.min(sr.samples.length - 1, i0 + 1);
        var wNow = Math.round((sr.samples[i0] * (1 - (f - i0)) + sr.samples[i1] * (f - i0)) * sr.mx);
        var py = gy(wNow);
        html += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="7" fill="' + sr.col + '" fill-opacity="0.22"/>'
          + '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="4.3" fill="' + sr.col + '" stroke="#fff" stroke-width="1.6"/>';
        items.push('<span style="color:' + sr.col + ';font-weight:750">' + esc(sr.shortLabel) + ' ' + wNow + 'W</span>');
      }
    });
    pg.innerHTML = html;

    if (items.length) {
      dbar.innerHTML = '<span>⏱ 第 <b>' + Analyzer.formatDur(probeMin) + '</b></span><div style="display:flex;gap:10px;flex-wrap:wrap">' + items.join('') + '</div>';
      dbar.classList.add('show');
    } else {
      dbar.innerHTML = '<span>⏱ 第 <b>' + Analyzer.formatDur(probeMin) + '</b> · 此时已结束充电</span>';
      dbar.classList.add('show');
    }
  }

  function bindOverlayScrubbing() {
    var svgEl = $('#overlaySvg');
    if (!svgEl || !state.overlayMeta) return;
    var scrubbing = false;

    function probeFromClientX(clientX) {
      var meta = state.overlayMeta;
      if (!meta) return;
      var rect = svgEl.getBoundingClientRect();
      if (!rect.width) return;
      var relX = ((clientX - rect.left) / rect.width) * meta.W;
      var frac = clamp((relX - meta.L) / meta.pw, 0, 1);
      state.overlayProbeFrac = frac;
      updateOverlayProbe(frac);
    }

    svgEl.addEventListener('pointerdown', function (ev) {
      scrubbing = true;
      try { svgEl.setPointerCapture(ev.pointerId); } catch (e) {}
      probeFromClientX(ev.clientX);
    });
    svgEl.addEventListener('pointermove', function (ev) {
      if (!scrubbing) return;
      if (ev.cancelable) ev.preventDefault();
      probeFromClientX(ev.clientX);
    });
    function stopScrub(ev) {
      if (!scrubbing) return;
      scrubbing = false;
      try { svgEl.releasePointerCapture(ev.pointerId); } catch (e) {}
    }
    svgEl.addEventListener('pointerup', stopScrub);
    svgEl.addEventListener('pointercancel', stopScrub);
  }

  function renderRangeTrendChart(c, isRevealed) {
    var box = $('#rangeTrendChart');
    var dbar = $('#rangeDetailBar');
    var list = c.chargeList.filter(function (ch) { return ch.sum > 0; });
    if (list.length < 2) {
      box.innerHTML = '<div class="chart-empty">' + (list.length ? '再结算 1 次充电（满 2 次）即可绘制续航趋势图。' : '完成 2 次以上充电结算后，这里将展示续航变化趋势。') + '</div>';
      dbar.classList.remove('show');
      return;
    }
    var maxV = niceMax(list.reduce(function (mx, ch) { return Math.max(mx, ch.sum); }, 0));
    var slot = 64, L = 40, R = 16, T = 24, B = 32, ph = 176;
    var W = Math.max(320, L + R + slot * list.length);
    var H = T + ph + B;
    var baseY = T + ph;
    var y = function (v) { return T + ph * (1 - v / maxV); };

    var s = '<defs>'
      + '<linearGradient id="rngBarG" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#10b981" stop-opacity="0.45"/></linearGradient>'
      + '<linearGradient id="rngBarShallow" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#94a3b8"/><stop offset="100%" stop-color="#cbd5e1" stop-opacity="0.35"/></linearGradient>'
      + '</defs>';
    for (var g = 0; g <= 4; g++) {
      var val = maxV * g / 4, yy = y(val);
      s += '<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="currentColor" stroke-opacity="0.1"/>'
        + '<text x="' + (L - 7) + '" y="' + (yy + 4) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + Math.round(val) + '</text>';
    }
    if (c.avgCharge != null) {
      var ay = y(c.avgCharge);
      s += '<line x1="' + L + '" y1="' + ay + '" x2="' + (W - R) + '" y2="' + ay + '" stroke="#0ea5e9" stroke-width="1.3" stroke-dasharray="5 4"/>'
        + '<text x="' + (W - R - 2) + '" y="' + (ay - 5) + '" text-anchor="end" font-size="10" fill="var(--accent-deep)">满放均值 ' + fmtKm(c.avgCharge) + ' km</text>';
    }
    var lineSegs = [];
    list.forEach(function (ch, i) {
      var cx = L + i * slot + slot / 2;
      var topY = y(ch.sum);
      var bh = Math.max(2, baseY - topY);
      var sel = state.selectedRangeIdx === i;
      var delay = i * 55;
      lineSegs.push((i === 0 ? 'M' : 'L') + cx.toFixed(1) + ' ' + topY.toFixed(1));
      s += '<g class="bar-hit" data-range-bar="' + i + '" style="cursor:pointer">'
        + '<g transform="translate(' + cx.toFixed(1) + ',' + baseY + ')">'
        + '<g class="bar-grow" style="transition-delay:' + delay + 'ms">'
        + '<rect x="-17" y="' + (-bh).toFixed(1) + '" width="34" height="' + bh.toFixed(1) + '" rx="7" fill="' + (ch.isShallow ? 'url(#rngBarShallow)' : 'url(#rngBarG)') + '"' + (sel ? ' stroke="var(--ink)" stroke-width="1.8"' : '') + '/>'
        + '</g></g>'
        + '<text class="bar-val-lbl" style="transition-delay:' + (delay + 120) + 'ms" x="' + cx + '" y="' + (topY - 6) + '" text-anchor="middle" font-size="11" font-weight="700" fill="var(--ink)">' + fmtKm(ch.sum) + '</text>'
        + '<text x="' + cx + '" y="' + (H - 10) + '" text-anchor="middle" font-size="11" fill="var(--muted)">第' + ch.index + '次</text>'
        + '</g>';
    });
    s += '<path class="curve-draw-path" data-draw-idx="1" fill="none" stroke="#0284c7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" pointer-events="none" d="' + lineSegs.join(' ') + '"/>';
    box.innerHTML = '<svg class="' + (isRevealed ? 'chart-in' : '') + '" viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;' + (list.length > 5 ? 'min-width:' + W + 'px;' : '') + 'height:auto;display:block">' + s + '</svg>';
    primeStrokeDrawPaths(box, isRevealed);

    if (state.selectedRangeIdx != null && list[state.selectedRangeIdx]) {
      var selCh = list[state.selectedRangeIdx];
      var tagTxt = selCh.tags && selCh.tags.length ? (' · ' + selCh.tags.join('/')) : '';
      dbar.innerHTML = '<span><b>第' + selCh.index + '次</b> (' + esc(fmtTime(selCh.time)) + ') · <b>' + fmtKm(selCh.sum) + ' km</b>（' + selCh.cnt + ' 趟' + (selCh.isShallow ? ' · 浅放补电' : '') + esc(tagTxt) + '）</span>'
        + (selCh.curve ? '<button class="btn btn-soft btn-xs" type="button" data-open-report="' + esc(selCh.id) + '">看曲线</button>' : '');
      dbar.classList.add('show');
    } else {
      dbar.classList.remove('show');
    }
  }

  function renderEnergyTrendChart(c, isRevealed) {
    var box = $('#energyTrendChart');
    var dbar = $('#energyDetailBar');
    var list = c.allCurves.slice(-8);
    if (!list.length) {
      box.innerHTML = '<div class="chart-empty">上传充电曲线后，这里会展示每次净充入电量 (Wh) 与每公里电耗 (Wh/km)。</div>';
      dbar.classList.remove('show');
      return;
    }
    var maxWh = niceMax(list.reduce(function (mx, it) { return Math.max(mx, it.curve.metrics.netWh || 0); }, 0));
    var slot = 68, L = 44, R = 16, T = 24, B = 34, ph = 168;
    var W = Math.max(320, L + R + slot * list.length);
    var H = T + ph + B;
    var baseY = T + ph;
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
      var bh = Math.max(2, baseY - topY);
      var sel = state.selectedEnergyIdx === i;
      var delay = i * 55;
      var whkm = it.curve.report && it.curve.report.whPerKm ? (it.curve.report.whPerKm + 'Wh/km') : '';
      s += '<g data-energy-bar="' + i + '" style="cursor:pointer">'
        + '<g transform="translate(' + cx.toFixed(1) + ',' + baseY + ')">'
        + '<g class="bar-grow" style="transition-delay:' + delay + 'ms">'
        + '<rect x="-17" y="' + (-bh).toFixed(1) + '" width="34" height="' + bh.toFixed(1) + '" rx="7" fill="url(#whBarG)"' + (sel ? ' stroke="var(--ink)" stroke-width="1.8"' : '') + '/>'
        + '</g></g>'
        + '<text class="bar-val-lbl" style="transition-delay:' + (delay + 120) + 'ms" x="' + cx + '" y="' + (topY - 6) + '" text-anchor="middle" font-size="10.5" font-weight="700" fill="var(--ink)">' + wh + 'Wh</text>'
        + '<text x="' + cx + '" y="' + (H - 13) + '" text-anchor="middle" font-size="10.5" fill="var(--muted)">' + esc(it.shortLabel) + '</text>'
        + (whkm ? '<text x="' + cx + '" y="' + (H - 2) + '" text-anchor="middle" font-size="9" fill="var(--accent-deep)">' + esc(whkm) + '</text>' : '')
        + '</g>';
    });
    box.innerHTML = '<svg class="' + (isRevealed ? 'chart-in' : '') + '" viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;' + (list.length > 5 ? 'min-width:' + W + 'px;' : '') + 'height:auto;display:block">' + s + '</svg>';

    if (state.selectedEnergyIdx != null && list[state.selectedEnergyIdx]) {
      var item = list[state.selectedEnergyIdx];
      var m = item.curve.metrics;
      var rp = item.curve.report;
      dbar.innerHTML = '<span><b>' + esc(item.shortLabel) + '</b> · 净充 <b>' + m.netWh + ' Wh</b>（电表 ' + m.acKwh.toFixed(2) + '度 · ' + Analyzer.formatDur(m.durationMin) + '）'
        + (rp && rp.whPerKm ? (' · <b>' + rp.whPerKm + ' Wh/km</b>') : '') + '</span>'
        + (item.chargeId ? '<button class="btn btn-soft btn-xs" type="button" data-open-report="' + esc(item.chargeId) + '">看报告</button>' : '');
      dbar.classList.add('show');
    } else {
      dbar.classList.remove('show');
    }
  }

  /* ---------------- 智能分析页：切页重置 + 滑入视野触发动效 ---------------- */
  function playAnalyzeCardAnim(key) {
    if (state.animatedCards[key]) return;
    state.animatedCards[key] = true;

    if (key === 'soh') {
      var ring = $('#sohRingProgress');
      var scoreEl = $('#sohScoreNum');
      if (ring) {
        var targetOff = ring.getAttribute('data-target-offset');
        requestAnimationFrame(function () {
          ring.style.strokeDashoffset = targetOff;
        });
      }
      $$('#sohBody .dim-fill').forEach(function (el) {
        var tw = el.getAttribute('data-target-w') || '0';
        requestAnimationFrame(function () { el.style.width = tw + '%'; });
      });
      if (scoreEl) {
        var targetScore = parseInt(scoreEl.getAttribute('data-target-score'), 10) || 0;
        if (prefersReducedMotion()) {
          scoreEl.textContent = targetScore;
        } else {
          if (state.sohAnimId) cancelAnimationFrame(state.sohAnimId);
          var t0 = performance.now();
          var step = function (now) {
            var p = clamp((now - t0) / 760, 0, 1);
            var ease = 1 - Math.pow(1 - p, 3);
            scoreEl.textContent = Math.round(targetScore * ease);
            if (p < 1) state.sohAnimId = requestAnimationFrame(step);
            else state.sohAnimId = null;
          };
          state.sohAnimId = requestAnimationFrame(step);
        }
      }
      return;
    }

    if (key === 'overlay') {
      var paths = $$('#overlayCurvesChart .curve-draw-path');
      requestAnimationFrame(function () {
        paths.forEach(function (p, idx) {
          p.style.transition = 'stroke-dashoffset 0.84s cubic-bezier(0.22, 1, 0.36, 1) ' + (idx * 95) + 'ms';
          p.style.strokeDashoffset = '0';
        });
      });
      return;
    }

    if (key === 'range') {
      var rSvg = $('#rangeTrendChart svg');
      if (rSvg) {
        requestAnimationFrame(function () {
          rSvg.classList.add('chart-in');
          $$('#rangeTrendChart .curve-draw-path').forEach(function (p) {
            p.style.transition = 'stroke-dashoffset 0.72s cubic-bezier(0.22, 1, 0.36, 1) 240ms';
            p.style.strokeDashoffset = '0';
          });
        });
      }
      return;
    }

    if (key === 'energy') {
      var eSvg = $('#energyTrendChart svg');
      if (eSvg) {
        requestAnimationFrame(function () { eSvg.classList.add('chart-in'); });
      }
    }
  }

  function armAnalyzeScrollAnimations() {
    if (state.analyzeObserver) {
      state.analyzeObserver.disconnect();
      state.analyzeObserver = null;
    }
    state.animatedCards = {};
    // 每次切入智能分析页，先将全部图形重新渲染为“待触发 0 态”
    renderAnalyze(compute());

    var cards = $$('#view-analyze [data-anim-card]');
    if (!cards.length) return;

    if (prefersReducedMotion() || typeof IntersectionObserver === 'undefined') {
      cards.forEach(function (el) { playAnalyzeCardAnim(el.getAttribute('data-anim-card')); });
      return;
    }

    state.analyzeObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var key = entry.target.getAttribute('data-anim-card');
          if (key) playAnalyzeCardAnim(key);
          if (state.analyzeObserver) state.analyzeObserver.unobserve(entry.target);
        }
      });
    }, { threshold: 0.16, rootMargin: '0px 0px -30px 0px' });

    // 等浏览器完成布局后再挂观测器，首屏内卡片会在下一帧立即触发，下方卡片滚到眼前时现场绘制
    requestAnimationFrame(function () {
      cards.forEach(function (el) {
        if (state.analyzeObserver) state.analyzeObserver.observe(el);
      });
    });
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

  function renderAll(gaugeAnimMode) {
    var c = compute();
    renderHeader();
    renderHome(c, gaugeAnimMode || 'smooth');
    renderRecords(c);
    renderAnalyze(c);
    syncChargeTicker();
  }

  /* ---------------- 导航与切页动效总控 ---------------- */
  function switchTab(tab) {
    state.activeTab = tab;
    $$('.tab-view').forEach(function (el) { el.classList.toggle('is-active', el.getAttribute('data-tab') === tab); });
    $$('.tab-btn').forEach(function (btn) { btn.classList.toggle('is-active', btn.getAttribute('data-go') === tab); });
    updateTabbarPill(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (tab === 'home') {
      renderHome(compute(), 'fromZero');
      animateViewCards('#view-home');
    } else if (tab === 'analyze') {
      armAnalyzeScrollAnimations();
    } else if (tab === 'records') {
      animateViewCards('#view-records');
    } else if (tab === 'vehicle') {
      animateViewCards('#view-vehicle');
    }
  }

  function switchSeg(seg) {
    state.activeSeg = seg;
    $('#segRides').classList.toggle('is-active', seg === 'rides');
    $('#segCharges').classList.toggle('is-active', seg === 'charges');
    $('#recordsRidesPane').classList.toggle('hidden', seg !== 'rides');
    $('#recordsChargesPane').classList.toggle('hidden', seg !== 'charges');
    animateViewCards(seg === 'rides' ? '#recordsRidesPane' : '#recordsChargesPane');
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
      persist(); renderAll('smooth'); closeModal('rideModal');
      showToast('骑行记录已更新');
    } else {
      var rid = Store.newId('r');
      state.rides.push({ id: rid, time: time, km: km, note: note, chargeId: null });
      persist(); renderAll('smooth'); closeModal('rideModal');
      showToast('已记录 ' + fmtKm(km) + ' km', function () {
        state.rides = state.rides.filter(function (x) { return x.id !== rid; });
        persist(); renderAll('smooth'); showToast('已撤销刚记录的骑行');
      });
    }
  }

  function quickLogRoute(routeId) {
    var rt = byId(state.meta.routes, routeId);
    if (!rt) return;
    var rid = Store.newId('r');
    state.rides.push({ id: rid, time: nowLocal(), km: rt.km, note: rt.label, chargeId: null });
    persist(); renderAll('smooth');
    showToast('已一键记录「' + rt.label + '」' + fmtKm(rt.km) + ' km', function () {
      state.rides = state.rides.filter(function (x) { return x.id !== rid; });
      persist(); renderAll('smooth'); showToast('已撤销该快捷打卡');
    });
  }

  /* ---------------- 充电管家（倒计时启动 + 结算 + 编辑） ---------------- */
  function syncPillGroup(containerSel, attr, valueOrArr) {
    $$(containerSel + ' .tag-pill').forEach(function (btn) {
      var v = btn.getAttribute(attr);
      var on = Array.isArray(valueOrArr) ? valueOrArr.indexOf(v) !== -1 : valueOrArr === v;
      btn.classList.toggle('is-active', on);
    });
  }

  function switchChargeModalMode(mode) {
    state.chargeModalMode = mode;
    $('#modeStartChargeBtn').classList.toggle('is-active', mode === 'start');
    $('#modeSettleNowBtn').classList.toggle('is-active', mode === 'settle');
    $('#chargeStartPane').classList.toggle('hidden', mode !== 'start');
    $('#chargeSettlePane').classList.toggle('hidden', mode !== 'settle');
    $('#settleModalTitle').textContent = mode === 'start' ? '开始充电 · 防过充倒计时' : '本次充电 · 结算续航';
  }

  function refreshStartEtaHint() {
    var mins = clamp(parseInt($('#startChargeDurInput').value, 10) || 180, 15, 720);
    var eta = Date.now() + mins * 60000;
    $('#startChargeEtaHint').textContent = '⏱ 预计 ' + fmtEtaDayClock(eta) + ' 充满（耗时 ' + fmtShortDur(mins) + '）';
  }

  function openSettleModal(defaultMode, prefillNote) {
    var c = compute();
    var open = state.rides.filter(function (r) { return !r.chargeId; });
    var est = estimateChargeMinutes(c);

    // 准备「刚开始充」面板
    $('#startChargeEstimateBox').innerHTML = '<div class="agent-headline" style="margin-bottom:4px">智能估算需充 <b>' + fmtShortDur(est.estMin) + '</b>（约补入 ' + est.needWh + ' Wh）</div>'
      + '<div style="font-size:12px;color:var(--muted)">'
      + (c.openKm > 0 ? ('本轮已骑 ' + fmtKm(c.openKm) + ' km（约消耗 ' + est.dodPct + '% 电量）· ') : '本轮尚无骑行记录（按半电补能预估）· ')
      + esc(est.speedSource) + '</div>';
    $('#startChargeDurInput').value = est.estMin;
    $('#startChargeNote').value = '';
    refreshStartEtaHint();

    // 准备「已经充完（结算）」面板，自动带入首页勾选的路况标签
    state.settleDepth = 'auto';
    state.settleTags = c.scenario.envTags.slice();
    syncPillGroup('#settleDepthRow', 'data-depth', state.settleDepth);
    syncPillGroup('#settleTagsRow', 'data-env', state.settleTags);
    if (open.length) {
      $('#settleSummaryBox').innerHTML = '<div class="agent-headline" style="margin-bottom:4px">本轮共 ' + open.length + ' 趟骑行，合计 <b>' + fmtKm(c.openKm) + ' km</b></div>'
        + '<div style="font-size:12.5px;color:var(--muted)">结算后记为第 ' + (state.charges.length + 1) + ' 次充电并清零开始新一轮。'
        + (state.settleTags.length ? ('已自动勾选首页路况：' + esc(state.settleTags.join('、')) + '。') : '若只是顺手补电，选对应标签可避免拉低满电均值。') + '</div>';
      $('#settleWithCurveBtn').disabled = false;
      $('#settleOnlyBtn').disabled = false;
    } else {
      $('#settleSummaryBox').innerHTML = '<div class="agent-headline" style="margin-bottom:4px">本轮暂无待结算的骑行记录</div>'
        + '<div style="font-size:12.5px;color:var(--muted)">你可以切换到上方「刚开始充」开启防过充倒计时，或直接点右上角「传曲线」独立分析充电曲线。</div>';
      $('#settleWithCurveBtn').disabled = true;
      $('#settleOnlyBtn').disabled = true;
    }
    $('#settleNote').value = prefillNote || '';

    var initialMode = defaultMode || (open.length ? 'start' : 'start');
    switchChargeModalMode(initialMode);
    openModal('settleModal');
  }

  function startChargingCountdown(withCalendarAlarm) {
    var mins = clamp(parseInt($('#startChargeDurInput').value, 10) || 180, 15, 720);
    var note = $('#startChargeNote').value.trim().slice(0, 40);
    var c = compute();
    var now = Date.now();
    state.meta.activeCharge = {
      startedAt: now,
      estDurationMin: mins,
      estEndAt: now + mins * 60000,
      startOpenKm: c.openKm,
      startRemainPct: c.remainPct,
      note: note
    };
    persist();
    closeModal('settleModal');
    renderAll('fromZero');
    if (withCalendarAlarm) {
      downloadChargeIcs(state.meta.activeCharge);
    } else {
      showToast('已开启充电倒计时，预计 ' + fmtClock(state.meta.activeCharge.estEndAt) + ' 充满');
    }
  }

  function finishActiveCharge() {
    var ac = state.meta.activeCharge;
    if (!ac) return;
    var elapsedMin = Math.max(1, Math.round((Date.now() - ac.startedAt) / 60000));
    var preNote = '充电约 ' + fmtShortDur(elapsedMin) + (ac.note ? (' · ' + ac.note) : '');
    var open = state.rides.filter(function (r) { return !r.chargeId; });
    if (open.length) {
      openSettleModal('settle', preNote.slice(0, 40));
    } else {
      state.meta.activeCharge = null;
      persist();
      renderAll('fromZero');
      showToast('充电计时已结束，请选择本次充电曲线截图');
      setTimeout(function () { triggerCurveUpload(null); }, 220);
    }
  }

  function cancelActiveCharge() {
    if (!state.meta.activeCharge) return;
    if (!confirm('取消当前充电倒计时？不会影响已记录的骑行数据。')) return;
    state.meta.activeCharge = null;
    persist();
    renderAll('fromZero');
    showToast('已取消充电倒计时');
  }

  function executeSettle(thenUploadCurve) {
    var open = state.rides.filter(function (r) { return !r.chargeId; });
    if (!open.length) {
      showToast('本轮暂无骑行记录可结算');
      return;
    }
    var cid = Store.newId('c');
    var note = $('#settleNote').value.trim().slice(0, 40);
    state.charges.push({
      id: cid,
      time: nowLocal(),
      note: note,
      depth: state.settleDepth,
      tags: state.settleTags.slice(),
      curve: null
    });
    open.forEach(function (r) { r.chargeId = cid; });
    state.meta.activeCharge = null;
    persist(); renderAll('fromZero'); closeModal('settleModal');
    if (thenUploadCurve) {
      showToast('已结算续航，请选择本次充电曲线截图');
      setTimeout(function () { triggerCurveUpload(cid); }, 220);
    } else {
      showToast('已结算第 ' + state.charges.length + ' 次充电，充完电后随时可补传曲线');
    }
  }

  function openChargeEditModal(cid) {
    var ch = byId(state.charges, cid);
    if (!ch) return;
    state.editChargeId = cid;
    state.editChargeDepth = ch.depth || 'auto';
    state.editChargeTags = Array.isArray(ch.tags) ? ch.tags.slice() : [];
    syncPillGroup('#editChargeDepthRow', 'data-depth', state.editChargeDepth);
    syncPillGroup('#editChargeTagsRow', 'data-env', state.editChargeTags);
    $('#editChargeNote').value = ch.note || '';
    openModal('chargeEditModal');
  }

  function saveChargeEdit() {
    var ch = byId(state.charges, state.editChargeId);
    if (!ch) return;
    ch.depth = state.editChargeDepth;
    ch.tags = state.editChargeTags.slice();
    ch.note = $('#editChargeNote').value.trim().slice(0, 40);
    if (ch.curve && ch.curve.metrics) {
      var c = compute();
      var prevKm = state.rides.filter(function (r) { return r.chargeId === ch.id; }).reduce(function (a, r) { return a + r.km; }, 0);
      ch.curve.report = Analyzer.generateAgentReport(ch.curve.metrics, {
        prevCycleKm: prevKm,
        chargeDepth: ch.depth,
        envTags: ch.tags,
        chargeHistory: c.chargeList,
        vehicle: state.meta.vehicle
      });
    }
    persist(); renderAll('smooth'); closeModal('chargeEditModal');
    showToast('充电记录已更新');
  }

  function unSettleCharge(cid) {
    var ch = byId(state.charges, cid);
    if (!ch) return;
    var ms = state.rides.filter(function (r) { return r.chargeId === cid; });
    if (!confirm('撤销本次结算？' + ms.length + ' 趟骑行将退回「本周期 · 待结算」状态。')) return;
    ms.forEach(function (r) { r.chargeId = null; });
    if (ch.curve && ch.curve.imageId) Store.deleteCurveImage(ch.curve.imageId);
    state.charges = state.charges.filter(function (x) { return x.id !== cid; });
    persist(); renderAll('smooth'); showToast('已撤销结算');
  }

  /* ---------------- 充电曲线上传与本地智能体 ---------------- */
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
      if (!extracted.ok) { showToast(extracted.reason || '曲线提取失败'); return; }

      state.pendingCurve = { img: img, extracted: extracted, preselectChargeId: state.reuploadChargeId };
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
      if (state.reuploadChargeId && byId(state.charges, state.reuploadChargeId)) sel.value = state.reuploadChargeId;
      else if (c.lastCharge && !c.lastCharge.curve) sel.value = c.lastCharge.id;
      else if (c.chargeList.length) sel.value = c.lastCharge.id;
      else sel.value = '__new__';

      Analyzer.renderVerificationOverlay($('#curveVerifyCanvas'), img, extracted, maxW);
      openModal('curveModal');
    };
    img.onerror = function () { URL.revokeObjectURL(url); showToast('无法读取该图片，请重新选择'); };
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
      chargeDepth: targetChargeObj ? targetChargeObj.depth : 'auto',
      envTags: targetChargeObj ? targetChargeObj.tags : [],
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
      if (targetChargeObj.curve && targetChargeObj.curve.imageId) Store.deleteCurveImage(targetChargeObj.curve.imageId);
      targetChargeObj.curve = curveObj;
    } else {
      var newCid = Store.newId('c');
      state.charges.push({ id: newCid, time: nowLocal(), note: '充电曲线分析', depth: 'auto', tags: [], curve: curveObj });
      targetId = newCid;
    }

    persist(); renderAll('smooth');
    showCurveReportModal(targetId, dataUrl);
    showToast('本地智能体分析完成！');
  }

  function showCurveReportModal(chargeId, preloadedDataUrl) {
    var ch = byId(state.charges, chargeId);
    if (!ch || !ch.curve) return;
    var cv = ch.curve, m = cv.metrics, rp = cv.report;

    $('#curveModalTitle').textContent = '充电曲线智能诊断报告';
    $('#curveConfirmStage').classList.add('hidden');
    $('#curveReportStage').classList.remove('hidden');

    var reBtn = $('#curveReuploadBtn');
    reBtn.classList.remove('hidden');
    reBtn.onclick = function () { closeModal('curveModal'); setTimeout(function () { triggerCurveUpload(chargeId); }, 180); };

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
      + '<div class="am-pill"><span>净补能</span><strong>' + m.netWh + ' Wh</strong></div>'
      + '<div class="am-pill"><span>本轮预测续航</span><strong>' + fmtKm(rp.rangeLowKm) + '~' + fmtKm(rp.rangeHighKm) + ' km</strong></div>'
      + '<div class="am-pill"><span>电瓶健康度</span><strong>' + rp.healthScore + ' 分</strong></div>'
      + '</div>'
      + '<div class="finding-list">' + findingsHtml + '</div>'
      + '<div class="agent-tip-box">✨ 养护建议：' + esc(rp.tip) + '</div>'
      + '</div>';

    openModal('curveModal');
  }

  /* ---------------- 常用路线管理（支持在线编辑 + 新增 + 删除） ---------------- */
  function resetRouteForm() {
    state.editRouteId = null;
    $('#routeFormLabel').textContent = '新路线名称';
    $('#newRouteLabel').value = '';
    $('#newRouteKm').value = '';
    $('#addRouteBtn').textContent = '+ 添加路线';
    $('#cancelRouteEditBtn').classList.add('hidden');
  }
  function openRoutesModal() {
    resetRouteForm();
    renderRoutesEditor();
    openModal('routesModal');
  }
  function renderRoutesEditor() {
    $('#routesEditList').innerHTML = state.meta.routes.map(function (rt) {
      return '<div class="item-card" style="padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:8px">'
        + '<div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><strong>' + esc(rt.label) + '</strong> <span style="font-size:12.5px;color:var(--accent-deep);font-weight:700">' + fmtKm(rt.km) + ' km</span></div>'
        + '<div style="display:flex;gap:6px;flex:0 0 auto">'
        + '<button class="btn btn-ghost btn-xs" type="button" data-edit-route="' + esc(rt.id) + '">编辑</button>'
        + '<button class="btn btn-danger-soft btn-xs" type="button" data-del-route="' + esc(rt.id) + '">删除</button>'
        + '</div></div>';
    }).join('');
  }

  /* ---------------- 导出 / 导入 ---------------- */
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
        persist(); renderVehicleForm(); renderAll('fromZero');
        showToast('备份数据已成功导入！');
      } catch (e) { showToast('导入失败：JSON 格式不正确'); }
    };
    rd.readAsText(file);
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents(splashCtrl) {
    $$('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-go')); });
    });
    window.addEventListener('resize', function () { updateTabbarPill(true); });

    $('#segRides').addEventListener('click', function () { switchSeg('rides'); });
    $('#segCharges').addEventListener('click', function () { switchSeg('charges'); });

    // 首页实时路况折算胶囊条
    $('#homeScenarioBar').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-sc]');
      if (!btn) return;
      var k = btn.getAttribute('data-sc');
      if (k === 'normal') {
        state.meta.activeScenarios = [];
      } else {
        var idx = state.meta.activeScenarios.indexOf(k);
        if (idx === -1) state.meta.activeScenarios.push(k);
        else state.meta.activeScenarios.splice(idx, 1);
      }
      persist();
      renderHome(compute(), 'smooth');
    });

    // 首页主按钮 & 充电双态按钮
    $('#homeAddRideBtn').addEventListener('click', function () { openRideModal('add'); });
    $('#recAddRideBtn').addEventListener('click', function () { openRideModal('add'); });
    $('#homeSettleBtn').addEventListener('click', function () { openSettleModal('start'); });
    $('#recSettleBtn').addEventListener('click', function () { openSettleModal('settle'); });
    $('#finishChargeBtn').addEventListener('click', finishActiveCharge);
    $('#addCalendarAlarmBtn').addEventListener('click', function () { downloadChargeIcs(state.meta.activeCharge); });
    $('#cancelChargingBtn').addEventListener('click', cancelActiveCharge);

    $('#topUploadBtn').addEventListener('click', function () { triggerCurveUpload(null); });
    $('#analyzeUploadZone').addEventListener('click', function () { triggerCurveUpload(null); });
    $('#homeGoAnalyzeBtn').addEventListener('click', function () { switchTab('analyze'); });
    $('#manageRoutesBtn').addEventListener('click', openRoutesModal);

    $('#homeRouteGrid').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-quick-route]');
      if (btn) quickLogRoute(btn.getAttribute('data-quick-route'));
    });

    $$('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); });
    });
    $$('.modal-backdrop').forEach(function (bd) {
      bd.addEventListener('click', function (e) { if (e.target === bd) bd.classList.remove('is-open'); });
    });

    $$('#quickKmRow button').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var add = parseFloat(btn.getAttribute('data-km')) || 0;
        var cur = parseFloat($('#fKm').value) || 0;
        $('#fKm').value = Math.round((cur + add) * 10) / 10;
      });
    });
    $('#rideSaveBtn').addEventListener('click', saveRide);
    $('#fKm').addEventListener('keydown', function (e) { if (e.key === 'Enter') saveRide(); });

    // 充电弹窗：模式切换 + 倒计时调节 + 结算标签
    $('#chargeModeSeg').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-cmode]');
      if (btn) switchChargeModalMode(btn.getAttribute('data-cmode'));
    });
    $$('[data-dur-delta]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var delta = parseInt(btn.getAttribute('data-dur-delta'), 10) || 0;
        var cur = parseInt($('#startChargeDurInput').value, 10) || 180;
        $('#startChargeDurInput').value = clamp(cur + delta, 15, 720);
        refreshStartEtaHint();
      });
    });
    $('#startChargeDurInput').addEventListener('input', refreshStartEtaHint);
    $('#confirmStartChargeBtn').addEventListener('click', function () { startChargingCountdown(false); });
    $('#confirmStartAndAlarmBtn').addEventListener('click', function () { startChargingCountdown(true); });

    $('#settleDepthRow').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-depth]');
      if (!btn) return;
      state.settleDepth = btn.getAttribute('data-depth');
      syncPillGroup('#settleDepthRow', 'data-depth', state.settleDepth);
    });
    $('#settleTagsRow').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-env]');
      if (!btn) return;
      var v = btn.getAttribute('data-env');
      var idx = state.settleTags.indexOf(v);
      if (idx === -1) state.settleTags.push(v); else state.settleTags.splice(idx, 1);
      syncPillGroup('#settleTagsRow', 'data-env', state.settleTags);
    });
    $('#settleWithCurveBtn').addEventListener('click', function () { executeSettle(true); });
    $('#settleOnlyBtn').addEventListener('click', function () { executeSettle(false); });

    // 编辑充电弹窗
    $('#editChargeDepthRow').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-depth]');
      if (!btn) return;
      state.editChargeDepth = btn.getAttribute('data-depth');
      syncPillGroup('#editChargeDepthRow', 'data-depth', state.editChargeDepth);
    });
    $('#editChargeTagsRow').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-env]');
      if (!btn) return;
      var v = btn.getAttribute('data-env');
      var idx = state.editChargeTags.indexOf(v);
      if (idx === -1) state.editChargeTags.push(v); else state.editChargeTags.splice(idx, 1);
      syncPillGroup('#editChargeTagsRow', 'data-env', state.editChargeTags);
    });
    $('#saveChargeEditBtn').addEventListener('click', saveChargeEdit);

    // 曲线选择与交互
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

    // 分析页图表交互委托（点击/切换图例时保持已展现状态，不重复播放入场动画）
    $('#overlayCurvesLegend').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-toggle-curve]');
      if (!btn) return;
      var key = btn.getAttribute('data-toggle-curve');
      state.hiddenOverlayKeys[key] = !state.hiddenOverlayKeys[key];
      renderOverlayCurvesChart(compute(), true);
    });
    $('#rangeTrendChart').addEventListener('click', function (e) {
      var g = e.target.closest('[data-range-bar]');
      if (!g) return;
      var idx = parseInt(g.getAttribute('data-range-bar'), 10);
      state.selectedRangeIdx = state.selectedRangeIdx === idx ? null : idx;
      renderRangeTrendChart(compute(), true);
    });
    $('#energyTrendChart').addEventListener('click', function (e) {
      var g = e.target.closest('[data-energy-bar]');
      if (!g) return;
      var idx = parseInt(g.getAttribute('data-energy-bar'), 10);
      state.selectedEnergyIdx = state.selectedEnergyIdx === idx ? null : idx;
      renderEnergyTrendChart(compute(), true);
    });
    $('#view-analyze').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-open-report]');
      if (btn) showCurveReportModal(btn.getAttribute('data-open-report'));
    });

    // 列表操作委托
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
          persist(); renderAll('smooth'); showToast('已删除骑行记录');
        }
      }
    });

    $('#chargesList').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act'), id = btn.getAttribute('data-id');
      if (act === 'cexpand') {
        state.expandedChargeIds[id] = !state.expandedChargeIds[id];
        renderRecords(compute());
      } else if (act === 'cedit') openChargeEditModal(id);
      else if (act === 'cview') showCurveReportModal(id);
      else if (act === 'cattach') triggerCurveUpload(id);
      else if (act === 'cunsettle') unSettleCharge(id);
      else if (act === 'cdel') {
        if (confirm('删除这条充电曲线记录？')) {
          var ch = byId(state.charges, id);
          if (ch && ch.curve && ch.curve.imageId) Store.deleteCurveImage(ch.curve.imageId);
          state.charges = state.charges.filter(function (x) { return x.id !== id; });
          persist(); renderAll('smooth'); showToast('已删除');
        }
      }
    });

    // 快捷路线管理（编辑 + 新增 + 删除）
    $('#routesEditList').addEventListener('click', function (e) {
      var delBtn = e.target.closest('[data-del-route]');
      if (delBtn) {
        var did = delBtn.getAttribute('data-del-route');
        state.meta.routes = state.meta.routes.filter(function (x) { return x.id !== did; });
        if (state.editRouteId === did) resetRouteForm();
        persist(); renderRoutesEditor(); renderAll('smooth');
        return;
      }
      var edBtn = e.target.closest('[data-edit-route]');
      if (edBtn) {
        var rt = byId(state.meta.routes, edBtn.getAttribute('data-edit-route'));
        if (!rt) return;
        state.editRouteId = rt.id;
        $('#routeFormLabel').textContent = '修改路线名称';
        $('#newRouteLabel').value = rt.label;
        $('#newRouteKm').value = rt.km;
        $('#addRouteBtn').textContent = '保存修改';
        $('#cancelRouteEditBtn').classList.remove('hidden');
        $('#newRouteLabel').focus();
      }
    });
    $('#cancelRouteEditBtn').addEventListener('click', resetRouteForm);
    $('#addRouteBtn').addEventListener('click', function () {
      var lbl = $('#newRouteLabel').value.trim().slice(0, 16);
      var km = parseFloat($('#newRouteKm').value);
      if (!lbl || !isFinite(km) || km <= 0) { showToast('请填写路线名称与有效公里数'); return; }
      km = Math.round(km * 10) / 10;
      if (state.editRouteId) {
        var rt = byId(state.meta.routes, state.editRouteId);
        if (rt) { rt.label = lbl; rt.km = km; }
        resetRouteForm();
        persist(); renderRoutesEditor(); renderAll('smooth');
        showToast('路线已更新');
      } else {
        state.meta.routes.push({ id: Store.newId('rt'), icon: 'pin', label: lbl, km: km, note: '自定义路线' });
        resetRouteForm();
        persist(); renderRoutesEditor(); renderAll('smooth');
        showToast('已添加快捷路线');
      }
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
      persist(); renderAll('smooth'); showToast('车辆参数已保存');
    });

    $$('#themePills .theme-pill').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.meta.theme = btn.getAttribute('data-theme-opt');
        applyTheme(state.meta.theme);
        persist();
      });
    });
    $('#replaySplashBtn').addEventListener('click', function () { splashCtrl.play(true); });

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
      state.meta.activeCharge = null;
      state.meta.activeScenarios = [];
      state.meta.standaloneCurves = [];
      Store.clearAllCurveImages();
      persist(); renderAll('fromZero'); showToast('已清空全部记录');
    });

    $('#toastUndoBtn').addEventListener('click', function () {
      if (state.toastUndoFn) {
        var fn = state.toastUndoFn;
        state.toastUndoFn = null;
        $('#toast').classList.remove('show');
        fn();
      }
    });
  }

  function init() {
    var core = Store.loadCore();
    state.rides = core.rides;
    state.charges = core.charges;
    if (!core.storageOK) $('#warnBanner').style.display = 'block';
    state.meta = Store.loadMeta();

    renderVehicleForm();
    renderAll('fromZero');
    requestAnimationFrame(function () { updateTabbarPill(true); });

    var splashCtrl = window.SplashController();
    bindEvents(splashCtrl);
    window.replaySplash = function () { splashCtrl.play(true); };
    splashCtrl.play(false);
  }

  init();
})();
