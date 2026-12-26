/* ==========================================================================
   storage.js — 数据持久化层（兼容旧版 localStorage + IndexedDB 曲线截图存储）
   ========================================================================== */
(function (global) {
  'use strict';

  var DATA_KEY = 'ev-charge-tracker-v2';      // 严格沿用旧版键名，老数据零丢失
  var META_KEY = 'ev-charge-meta-v3';         // 车辆配置、常用路线、主题偏好
  var IDB_NAME = 'scooter-range-media-v1';
  var IDB_STORE = 'curveImages';

  var DEFAULT_VEHICLE = {
    name: '我的小电瓶车',
    chemistry: 'lead_acid', // 'lead_acid' | 'graphene' | 'lithium'
    voltage: 48,            // V
    capacityAh: 20,         // Ah
    chargerEff: 0.85,       // 充电器转换效率
    ratedRangeKm: 45,       // 初始标称/参考满电续航
    purchaseDate: ''        // YYYY-MM
  };

  var DEFAULT_ROUTES = [
    { id: 'rt-1', icon: 'bag', label: '附近买菜/拿快递', km: 1.5, note: '短途出行' },
    { id: 'rt-2', icon: 'work', label: '校园/上班单程', km: 3.5, note: '日常通勤' },
    { id: 'rt-3', icon: 'city', label: '市区往返', km: 8.0, note: '中程往返' },
    { id: 'rt-4', icon: 'wind', label: '长途兜风', km: 12.0, note: '较长距离' }
  ];

  function newId(prefix) {
    return (prefix ? prefix + '-' : '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function normRide(r) {
    var ok = r && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r.time) &&
      typeof r.km === 'number' && isFinite(r.km) && r.km > 0;
    if (!ok) return null;
    return {
      id: typeof r.id === 'string' && r.id ? r.id : newId('r'),
      time: r.time,
      km: Math.round(r.km * 10) / 10,
      note: typeof r.note === 'string' ? r.note.slice(0, 30) : '',
      chargeId: typeof r.chargeId === 'string' ? r.chargeId : null
    };
  }

  function normCurve(cv) {
    if (!cv || typeof cv !== 'object') return null;
    var samples = Array.isArray(cv.samples)
      ? cv.samples.map(function (v) { return Math.max(0, Math.min(1.2, Math.round((Number(v) || 0) * 1000) / 1000)); }).slice(0, 140)
      : [];
    if (!samples.length) return null;
    return {
      imageId: typeof cv.imageId === 'string' ? cv.imageId : null,
      uploadedAt: typeof cv.uploadedAt === 'string' ? cv.uploadedAt : new Date().toISOString(),
      maxPowerW: Math.max(20, Math.min(2000, Number(cv.maxPowerW) || 200)),
      startTime: typeof cv.startTime === 'string' ? cv.startTime : '',
      endTime: typeof cv.endTime === 'string' ? cv.endTime : '',
      durationMin: Math.max(1, Math.min(1440, Math.round(Number(cv.durationMin) || 180))),
      samples: samples,
      metrics: cv.metrics && typeof cv.metrics === 'object' ? cv.metrics : null,
      report: cv.report && typeof cv.report === 'object' ? cv.report : null
    };
  }

  function normCharge(c) {
    if (!c || typeof c.id !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(c.time)) return null;
    var depth = (c.depth === 'empty' || c.depth === 'half' || c.depth === 'topup') ? c.depth : 'auto';
    var tags = Array.isArray(c.tags)
      ? c.tags.filter(function (t) { return typeof t === 'string' && t; }).slice(0, 6)
      : [];
    return {
      id: c.id,
      time: c.time,
      note: typeof c.note === 'string' ? c.note.slice(0, 40) : '',
      depth: depth,
      tags: tags,
      curve: normCurve(c.curve)
    };
  }

  function loadCore() {
    var result = { rides: [], charges: [], storageOK: true };
    try {
      var raw = localStorage.getItem(DATA_KEY);
      if (!raw) return result;
      var data = JSON.parse(raw);
      if (!data) return result;
      var rides = Array.isArray(data.rides) ? data.rides.map(normRide).filter(Boolean) : [];
      var charges = Array.isArray(data.charges) ? data.charges.map(normCharge).filter(Boolean) : [];
      var chargeMap = {};
      charges.forEach(function (c) { chargeMap[c.id] = c; });
      var hasMember = {};
      rides.forEach(function (r) {
        if (r.chargeId && !chargeMap[r.chargeId]) r.chargeId = null;
        if (r.chargeId) hasMember[r.chargeId] = true;
      });
      // 保留有骑行记录的充电，或单独上传了充电曲线的记录
      charges = charges.filter(function (c) { return hasMember[c.id] || !!c.curve; });
      result.rides = rides;
      result.charges = charges;
    } catch (e) {
      result.storageOK = false;
    }
    return result;
  }

  function saveCore(rides, charges) {
    try {
      localStorage.setItem(DATA_KEY, JSON.stringify({
        rides: rides,
        charges: charges
      }));
      return true;
    } catch (e) {
      return false;
    }
  }

  function normActiveCharge(ac) {
    if (!ac || typeof ac !== 'object') return null;
    var startedAt = Number(ac.startedAt);
    var estDurationMin = Math.max(15, Math.min(720, Math.round(Number(ac.estDurationMin) || 180)));
    if (!isFinite(startedAt) || startedAt <= 0) return null;
    var estEndAt = Number(ac.estEndAt);
    if (!isFinite(estEndAt) || estEndAt <= startedAt) estEndAt = startedAt + estDurationMin * 60000;
    return {
      startedAt: startedAt,
      estDurationMin: estDurationMin,
      estEndAt: estEndAt,
      startOpenKm: Math.max(0, Number(ac.startOpenKm) || 0),
      startRemainPct: Math.max(0, Math.min(99, Math.round(Number(ac.startRemainPct) || 20))),
      note: typeof ac.note === 'string' ? ac.note.slice(0, 40) : ''
    };
  }

  function loadMeta() {
    var fallback = {
      vehicle: Object.assign({}, DEFAULT_VEHICLE),
      routes: DEFAULT_ROUTES.slice(),
      theme: 'auto', // 'auto' | 'light' | 'dark'
      activeScenarios: [], // ['cold', 'passenger', 'rain']
      activeCharge: null,
      standaloneCurves: [] // 未绑定到特定结算的独立分析记录
    };
    try {
      var raw = localStorage.getItem(META_KEY);
      if (!raw) return fallback;
      var m = JSON.parse(raw);
      if (!m || typeof m !== 'object') return fallback;
      var vehicle = Object.assign({}, DEFAULT_VEHICLE, m.vehicle || {});
      var routes = Array.isArray(m.routes) && m.routes.length
        ? m.routes.filter(function (rt) { return rt && rt.label && Number(rt.km) > 0; }).map(function (rt) {
            return {
              id: rt.id || newId('rt'),
              icon: typeof rt.icon === 'string' ? rt.icon : 'pin',
              label: String(rt.label).slice(0, 18),
              km: Math.round(Number(rt.km) * 10) / 10,
              note: typeof rt.note === 'string' ? rt.note.slice(0, 24) : ''
            };
          })
        : DEFAULT_ROUTES.slice();
      var theme = (m.theme === 'light' || m.theme === 'dark' || m.theme === 'auto') ? m.theme : 'auto';
      var validSc = { cold: 1, passenger: 1, rain: 1 };
      var activeScenarios = Array.isArray(m.activeScenarios)
        ? m.activeScenarios.filter(function (k) { return !!validSc[k]; })
        : [];
      var activeCharge = normActiveCharge(m.activeCharge);
      var standaloneCurves = Array.isArray(m.standaloneCurves)
        ? m.standaloneCurves.map(normCurve).filter(Boolean).slice(-20)
        : [];
      return {
        vehicle: vehicle,
        routes: routes,
        theme: theme,
        activeScenarios: activeScenarios,
        activeCharge: activeCharge,
        standaloneCurves: standaloneCurves
      };
    } catch (e) {
      return fallback;
    }
  }

  function saveMeta(meta) {
    try {
      localStorage.setItem(META_KEY, JSON.stringify(meta));
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ---------------- IndexedDB 曲线截图存储 ---------------- */
  function openDB() {
    return new Promise(function (resolve, reject) {
      if (!global.indexedDB) { reject(new Error('no indexedDB')); return; }
      var req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = function (ev) {
        var db = ev.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function compressImageToDataUrl(img, maxW, quality) {
    maxW = maxW || 780;
    quality = quality || 0.78;
    var w = img.naturalWidth || img.width;
    var h = img.naturalHeight || img.height;
    var scale = w > maxW ? (maxW / w) : 1;
    var cw = Math.max(1, Math.round(w * scale));
    var ch = Math.max(1, Math.round(h * scale));
    var c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    var ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, 0, 0, cw, ch);
    return c.toDataURL('image/jpeg', quality);
  }

  function saveCurveImage(id, dataUrl) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ id: id, dataUrl: dataUrl, savedAt: Date.now() });
        tx.oncomplete = function () { resolve(id); };
        tx.onerror = function () { reject(tx.error); };
      });
    }).catch(function () { return null; });
  }

  function getCurveImage(id) {
    if (!id) return Promise.resolve(null);
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(IDB_STORE, 'readonly');
        var req = tx.objectStore(IDB_STORE).get(id);
        req.onsuccess = function () { resolve(req.result ? req.result.dataUrl : null); };
        req.onerror = function () { resolve(null); };
      });
    }).catch(function () { return null; });
  }

  function deleteCurveImage(id) {
    if (!id) return Promise.resolve();
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(id);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      });
    }).catch(function () {});
  }

  function clearAllCurveImages() {
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      });
    }).catch(function () {});
  }

  global.ScooterStorage = {
    DATA_KEY: DATA_KEY,
    META_KEY: META_KEY,
    DEFAULT_VEHICLE: DEFAULT_VEHICLE,
    DEFAULT_ROUTES: DEFAULT_ROUTES,
    newId: newId,
    normRide: normRide,
    normCharge: normCharge,
    normCurve: normCurve,
    loadCore: loadCore,
    saveCore: saveCore,
    loadMeta: loadMeta,
    saveMeta: saveMeta,
    compressImageToDataUrl: compressImageToDataUrl,
    saveCurveImage: saveCurveImage,
    getCurveImage: getCurveImage,
    deleteCurveImage: deleteCurveImage,
    clearAllCurveImages: clearAllCurveImages
  };
})(window);
