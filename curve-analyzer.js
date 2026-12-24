/* ==========================================================================
   curve-analyzer.js — 100% 本地离线充电曲线视觉识别 + 电瓶健康/续航诊断智能体
   包含：
   1. HTML5 Canvas 坐标轴自动定位 & 青绿功率曲线像素级提取
   2. 零依赖本地无衬线数字 OCR（自动识别纵轴功率上限与横轴起止时间 HH:MM:SS）
   3. 梯形数值积分计算充入电量（AC Wh / 净入电池 Wh）
   4. 铅酸/石墨烯三段式（恒流 CC → 恒压 CV → 浮充 Float）& 锂电两段式智能分段与异常检测
   5. 结合历史骑行/充电记录，输出「上轮电耗复盘」「本轮续航预测」「电瓶健康 SOH 评分」
   ========================================================================== */
(function (global) {
  'use strict';

  var TW = 14;
  var TH = 20;
  var DIGIT_TEMPLATES = null;

  /* ---------------- 1. 零依赖本地数字模板构建与匹配 ---------------- */
  function buildTemplates() {
    if (DIGIT_TEMPLATES) return DIGIT_TEMPLATES;
    var chars = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
    var fonts = [
      '400 28px -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif',
      '500 28px "Microsoft YaHei", "Segoe UI", Arial, sans-serif'
    ];
    var out = {};
    var c = document.createElement('canvas');
    c.width = 48;
    c.height = 48;
    var ctx = c.getContext('2d', { willReadFrequently: true });

    chars.forEach(function (ch) {
      out[ch] = [];
      fonts.forEach(function (font) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 48, 48);
        ctx.fillStyle = '#000000';
        ctx.font = font;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ch, 24, 24);
        var img = ctx.getImageData(0, 0, 48, 48).data;
        var minX = 48, maxX = -1, minY = 48, maxY = -1;
        for (var y = 0; y < 48; y++) {
          for (var x = 0; x < 48; x++) {
            var v = 255 - img[(y * 48 + x) * 4];
            if (v > 45) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX >= minX && maxY >= minY) {
          var vec = resampleBox(img, 48, minX, minY, maxX - minX + 1, maxY - minY + 1, true);
          out[ch].push({ vec: vec, ratio: (maxX - minX + 1) / Math.max(1, maxY - minY + 1) });
        }
      });
    });
    DIGIT_TEMPLATES = out;
    return out;
  }

  function resampleBox(rgba, stride, bx, by, bw, bh, isTemplate) {
    var vec = new Float32Array(TW * TH);
    var sum = 0;
    for (var ty = 0; ty < TH; ty++) {
      var sy0 = by + (ty / TH) * bh;
      var sy1 = by + ((ty + 1) / TH) * bh;
      var iy0 = Math.floor(sy0);
      var iy1 = Math.max(iy0, Math.ceil(sy1) - 1);
      for (var tx = 0; tx < TW; tx++) {
        var sx0 = bx + (tx / TW) * bw;
        var sx1 = bx + ((tx + 1) / TW) * bw;
        var ix0 = Math.floor(sx0);
        var ix1 = Math.max(ix0, Math.ceil(sx1) - 1);
        var acc = 0, cnt = 0;
        for (var y = iy0; y <= iy1; y++) {
          for (var x = ix0; x <= ix1; x++) {
            var idx = (y * stride + x) * 4;
            var lum = isTemplate
              ? rgba[idx]
              : (rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114);
            var ink = Math.max(0, (220 - lum) / 220);
            acc += ink;
            cnt++;
          }
        }
        var val = cnt ? (acc / cnt) : 0;
        vec[ty * TW + tx] = val;
        sum += val;
      }
    }
    var mean = sum / vec.length;
    var norm = 0;
    for (var i = 0; i < vec.length; i++) {
      vec[i] -= mean;
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm) || 1;
    for (var j = 0; j < vec.length; j++) vec[j] /= norm;
    return vec;
  }

  function matchDigit(vec, ratio, allowedDigits) {
    var templates = buildTemplates();
    var keys = allowedDigits || ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
    var bestCh = '0';
    var bestScore = -2;
    for (var k = 0; k < keys.length; k++) {
      var ch = keys[k];
      var list = templates[ch] || [];
      for (var t = 0; t < list.length; t++) {
        var tv = list[t].vec;
        var dot = 0;
        for (var i = 0; i < vec.length; i++) dot += vec[i] * tv[i];
        // 宽高比惩罚（区分 1 与 0/8 等）
        var ratioPen = Math.abs(ratio - list[t].ratio) * 0.22;
        var score = dot - ratioPen;
        if (score > bestScore) {
          bestScore = score;
          bestCh = ch;
        }
      }
    }
    return { ch: bestCh, score: bestScore };
  }

  function extractGlyphBoxes(rgba, W, H, rx, ry, rw, rh) {
    rx = Math.max(0, Math.floor(rx));
    ry = Math.max(0, Math.floor(ry));
    rw = Math.min(W - rx, Math.ceil(rw));
    rh = Math.min(H - ry, Math.ceil(rh));
    if (rw <= 2 || rh <= 2) return [];

    // 水平列投影找字符区间
    var colInk = new Uint16Array(rw);
    for (var x = 0; x < rw; x++) {
      var c = 0;
      for (var y = 0; y < rh; y++) {
        var idx = ((ry + y) * W + (rx + x)) * 4;
        var r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
        var lum = r * 0.299 + g * 0.587 + b * 0.114;
        if (lum < 185 && Math.abs(r - g) < 28 && Math.abs(g - b) < 28) c++;
      }
      colInk[x] = c;
    }

    var rawCols = [];
    var inSeg = false, s0 = 0;
    for (var x2 = 0; x2 < rw; x2++) {
      if (colInk[x2] > 0) {
        if (!inSeg) { s0 = x2; inSeg = true; }
      } else if (inSeg) {
        if (x2 - s0 >= 2) rawCols.push([s0, x2 - 1]);
        inSeg = false;
      }
    }
    if (inSeg && rw - s0 >= 2) rawCols.push([s0, rw - 1]);

    // 提取每个字符紧致上下边界，并拆分可能粘连的宽字符
    var boxes = [];
    rawCols.forEach(function (seg) {
      var x0 = seg[0], x1 = seg[1];
      var minY = rh, maxY = -1;
      for (var y = 0; y < rh; y++) {
        for (var x = x0; x <= x1; x++) {
          var idx = ((ry + y) * W + (rx + x)) * 4;
          var lum = rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114;
          if (lum < 185) {
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxY < minY) return;
      var bw = x1 - x0 + 1;
      var bh = maxY - minY + 1;
      if (bh < 6) return;

      // 若宽高比明显超过单字（如两个数字粘连），在中间低谷拆分
      if (bw > bh * 0.96 && bw >= 12) {
        var splitAt = Math.floor((x0 + x1) / 2);
        var minVal = 9999;
        var scanL = Math.floor(x0 + bw * 0.32);
        var scanR = Math.ceil(x0 + bw * 0.68);
        for (var sx = scanL; sx <= scanR; sx++) {
          if (colInk[sx] < minVal) { minVal = colInk[sx]; splitAt = sx; }
        }
        boxes.push({ x: rx + x0, y: ry + minY, w: Math.max(2, splitAt - x0), h: bh });
        boxes.push({ x: rx + splitAt + 1, y: ry + minY, w: Math.max(2, x1 - splitAt), h: bh });
      } else {
        boxes.push({ x: rx + x0, y: ry + minY, w: bw, h: bh });
      }
    });
    return boxes;
  }

  function ocrInteger(rgba, W, H, rx, ry, rw, rh) {
    var boxes = extractGlyphBoxes(rgba, W, H, rx, ry, rw, rh);
    if (!boxes.length || boxes.length > 5) return { value: null, confidence: 0, text: '' };
    // 过滤明显噪点（高度远小于中位高度的）
    var hs = boxes.map(function (b) { return b.h; }).sort(function (a, b) { return a - b; });
    var medH = hs[Math.floor(hs.length / 2)];
    boxes = boxes.filter(function (b) { return b.h >= medH * 0.72; });
    if (!boxes.length) return { value: null, confidence: 0, text: '' };

    var str = '';
    var totalScore = 0;
    boxes.forEach(function (b) {
      var vec = resampleBox(rgba, W, b.x, b.y, b.w, b.h, false);
      var m = matchDigit(vec, b.w / Math.max(1, b.h));
      str += m.ch;
      totalScore += m.score;
    });
    var val = parseInt(str, 10);
    return {
      value: isFinite(val) ? val : null,
      confidence: totalScore / boxes.length,
      text: str
    };
  }

  function ocrTimestamp(rgba, W, H, rx, ry, rw, rh) {
    var boxes = extractGlyphBoxes(rgba, W, H, rx, ry, rw, rh);
    if (boxes.length < 6) return { text: '', confidence: 0 };

    // 区分冒号与数字：按高度过滤，冒号通常宽很窄且中部空心
    var hs = boxes.map(function (b) { return b.h; }).sort(function (a, b) { return a - b; });
    var medH = hs[Math.floor(hs.length * 0.6)];

    // 筛选 6 个数字框（去掉冒号）
    var digitBoxes = [];
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      var ratio = b.w / Math.max(1, b.h);
      var isColon = (b.h < medH * 0.85 && ratio < 0.35) || (ratio < 0.24 && b.w <= 6);
      // 如果正好 8 个框且第 2、5 位置是窄框，直接视为冒号
      if (boxes.length === 8 && (i === 2 || i === 5)) isColon = true;
      if (!isColon && b.h >= medH * 0.75) digitBoxes.push(b);
    }
    if (digitBoxes.length !== 6) return { text: '', confidence: 0 };

    var constraints = [
      ['0', '1', '2'],
      ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
      ['0', '1', '2', '3', '4', '5'],
      ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
      ['0', '1', '2', '3', '4', '5'],
      ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']
    ];
    var digits = [];
    var scoreSum = 0;
    for (var d = 0; d < 6; d++) {
      var db = digitBoxes[d];
      var allowed = constraints[d];
      if (d === 1 && digits[0] === '2') allowed = ['0', '1', '2', '3'];
      var vec = resampleBox(rgba, W, db.x, db.y, db.w, db.h, false);
      var m = matchDigit(vec, db.w / Math.max(1, db.h), allowed);
      digits.push(m.ch);
      scoreSum += m.score;
    }
    var text = digits[0] + digits[1] + ':' + digits[2] + digits[3] + ':' + digits[4] + digits[5];
    return { text: text, confidence: scoreSum / 6 };
  }

  function parseHmsToSec(hms) {
    if (!hms || !/^\d{2}:\d{2}(:\d{2})?$/.test(hms)) return null;
    var p = hms.split(':').map(function (v) { return parseInt(v, 10); });
    if (p[0] > 23 || p[1] > 59 || (p[2] != null && p[2] > 59)) return null;
    return p[0] * 3600 + p[1] * 60 + (p[2] || 0);
  }

  function diffMinutesFromHms(startHms, endHms) {
    var s0 = parseHmsToSec(startHms);
    var s1 = parseHmsToSec(endHms);
    if (s0 == null || s1 == null) return null;
    var diff = s1 - s0;
    if (diff <= 0) diff += 86400; // 跨午夜充电
    return Math.round(diff / 60);
  }

  /* ---------------- 2. Canvas 图像坐标轴与曲线提取 ---------------- */
  function extractFromImage(img) {
    var origW = img.naturalWidth || img.width;
    var origH = img.naturalHeight || img.height;
    // 保持高解析度（<= 1400px 宽）以确保文字与坐标轴锐利
    var scale = origW > 1400 ? (1400 / origW) : 1;
    var W = Math.max(100, Math.round(origW * scale));
    var H = Math.max(100, Math.round(origH * scale));

    var canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    var rgba = ctx.getImageData(0, 0, W, H).data;

    function isAxisGray(r, g, b) {
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      return (mx - mn) <= 14 && r >= 145 && r <= 232;
    }

    // 找 Y 轴（左侧 4%~30% 宽，垂直灰线）
    var xMinScan = Math.floor(W * 0.04);
    var xMaxScan = Math.floor(W * 0.30);
    var yScan0 = Math.floor(H * 0.14);
    var yScan1 = Math.floor(H * 0.88);
    var bestX = Math.floor(W * 0.155), bestXCnt = 0;
    for (var x = xMinScan; x <= xMaxScan; x++) {
      var cnt = 0;
      for (var y = yScan0; y <= yScan1; y++) {
        var idx = (y * W + x) * 4;
        if (isAxisGray(rgba[idx], rgba[idx + 1], rgba[idx + 2])) cnt++;
      }
      if (cnt > bestXCnt) { bestXCnt = cnt; bestX = x; }
    }

    // 找 X 轴（底部 58%~90% 高，水平实灰线）
    var yBotScan0 = Math.floor(H * 0.58);
    var yBotScan1 = Math.floor(H * 0.90);
    var xSpan0 = bestX + 6;
    var xSpan1 = Math.floor(W * 0.95);
    var bestYBot = Math.floor(H * 0.80), bestYBotCnt = 0;
    for (var y2 = yBotScan0; y2 <= yBotScan1; y2++) {
      var cnt2 = 0;
      for (var x2 = xSpan0; x2 <= xSpan1; x2++) {
        var idx2 = (y2 * W + x2) * 4;
        if (isAxisGray(rgba[idx2], rgba[idx2 + 1], rgba[idx2 + 2])) cnt2++;
      }
      if (cnt2 > bestYBotCnt) { bestYBotCnt = cnt2; bestYBot = y2; }
    }

    // 找 X 轴右端点
    var xRight = Math.floor(W * 0.865);
    for (var xr = xSpan1; xr > bestX + 50; xr--) {
      var hit = false;
      for (var dy = -1; dy <= 1; dy++) {
        var yy = Math.max(0, Math.min(H - 1, bestYBot + dy));
        var idxR = (yy * W + xr) * 4;
        if (isAxisGray(rgba[idxR], rgba[idxR + 1], rgba[idxR + 2])) { hit = true; break; }
      }
      if (hit) { xRight = xr; break; }
    }

    // 找顶部虚线网格 yTop（位于 12% 高度到 yBot - 35% 高度之间，第一条强水平灰线）
    var yTop = Math.floor(H * 0.21);
    var gridThresh = Math.max(80, Math.floor((xRight - bestX) * 0.24));
    for (var yt = Math.floor(H * 0.12); yt < bestYBot - Math.floor(H * 0.30); yt++) {
      var cntT = 0;
      for (var xt = bestX + 10; xt < xRight - 8; xt++) {
        var idxT = (yt * W + xt) * 4;
        if (isAxisGray(rgba[idxT], rgba[idxT + 1], rgba[idxT + 2])) cntT++;
      }
      if (cntT >= gridThresh) { yTop = yt; break; }
    }

    var axisDetected = bestXCnt > (bestYBot - yTop) * 0.55 && bestYBotCnt > (xRight - bestX) * 0.65;
    if (!axisDetected) {
      // 容错回退比例
      bestX = Math.floor(W * 0.157);
      xRight = Math.floor(W * 0.865);
      yTop = Math.floor(H * 0.21);
      bestYBot = Math.floor(H * 0.798);
    }

    var plotW = Math.max(20, xRight - bestX);
    var plotH = Math.max(20, bestYBot - yTop);

    // 提取曲线像素（Pass 1: 高精度青绿曲线；若覆蓋不足则 Pass 2: 通用高饱和度多色曲线兜底）
    function scanCurve(mode) {
      var vals = new Float32Array(plotW);
      var has = new Uint8Array(plotW);
      var first = -1, last = -1, hitCols = 0;

      for (var cx = 0; cx < plotW; cx++) {
        var px = bestX + cx;
        var bestBandW = 0, bestBandY = 0;
        var curW = 0, curY = 0;

        for (var py = Math.max(0, yTop - 10); py <= Math.min(H - 1, bestYBot + 5); py++) {
          var idxC = (py * W + px) * 4;
          var r = rgba[idxC], g = rgba[idxC + 1], b = rgba[idxC + 2];
          var isCurve = false, wt = 0;
          if (mode === 'cyan') {
            var chroma = Math.max(g, b) - r;
            isCurve = chroma > 40 && g > 105 && (b > 80 || g > 180) && (r < 195);
            wt = chroma * chroma;
          } else {
            var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            var sat = mx - mn;
            isCurve = sat > 52 && mx > 90;
            wt = sat * sat;
          }
          if (isCurve) {
            curW += wt;
            curY += py * wt;
          } else {
            if (curW > bestBandW) { bestBandW = curW; bestBandY = curY / curW; }
            curW = 0; curY = 0;
          }
        }
        if (curW > bestBandW) { bestBandW = curW; bestBandY = curY / curW; }

        if (bestBandW > 2200) {
          var normP = (bestYBot - bestBandY) / plotH;
          vals[cx] = Math.max(0, Math.min(1.06, normP));
          has[cx] = 1;
          hitCols++;
          if (first === -1) first = cx;
          last = cx;
        }
      }
      return { colVals: vals, colHas: has, firstValid: first, lastValid: last, hitCols: hitCols };
    }

    var scan = scanCurve('cyan');
    if (scan.hitCols < Math.max(18, plotW * 0.14)) {
      var fallbackScan = scanCurve('any');
      if (fallbackScan.hitCols > scan.hitCols) scan = fallbackScan;
    }
    var colVals = scan.colVals, colHas = scan.colHas;
    var firstValid = scan.firstValid, lastValid = scan.lastValid;

    // 有效曲线起止范围
    if (firstValid === -1 || lastValid - firstValid < 10) {
      return {
        ok: false,
        reason: '未在图片中检测到清晰的彩色充电功率曲线，请确认上传的是充电桩功率曲线截图。',
        canvasW: W,
        canvasH: H,
        box: { xLeft: bestX, xRight: xRight, yTop: yTop, yBottom: bestYBot }
      };
    }

    // 插值补全偶发断点（如与文字/网格重叠处）
    var dense = new Float32Array(lastValid - firstValid + 1);
    for (var i = 0; i < dense.length; i++) {
      var k = firstValid + i;
      if (colHas[k]) {
        dense[i] = colVals[k];
      } else {
        var li = i - 1; while (li >= 0 && !colHas[firstValid + li]) li--;
        var ri = i + 1; while (ri < dense.length && !colHas[firstValid + ri]) ri++;
        if (li >= 0 && ri < dense.length) {
          var frac = (i - li) / (ri - li);
          dense[i] = colVals[firstValid + li] * (1 - frac) + colVals[firstValid + ri] * frac;
        } else if (li >= 0) {
          dense[i] = colVals[firstValid + li];
        } else if (ri < dense.length) {
          dense[i] = colVals[firstValid + ri];
        }
      }
    }

    // 轻度 3 点中值滤波去除孤立毛刺（同时完整保留陡降和 0W 切换凹槽）
    var smoothed = new Float32Array(dense.length);
    for (var s = 0; s < dense.length; s++) {
      var a = dense[Math.max(0, s - 1)];
      var b = dense[s];
      var c = dense[Math.min(dense.length - 1, s + 1)];
      smoothed[s] = a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
    }

    // 重采样为 120 个均匀时间点
    var N = 120;
    var samples = [];
    for (var n = 0; n < N; n++) {
      var pos = (n / (N - 1)) * (smoothed.length - 1);
      var i0 = Math.floor(pos);
      var i1 = Math.min(smoothed.length - 1, i0 + 1);
      var f = pos - i0;
      var val = smoothed[i0] * (1 - f) + smoothed[i1] * f;
      samples.push(Math.round(val * 1000) / 1000);
    }

    // ---------------- 自动 OCR 纵轴上限与横轴起止时间 ----------------
    var yTopLabel = ocrInteger(rgba, W, H, bestX - Math.round(W * 0.11), yTop - 26, Math.round(W * 0.105), 52);
    var stepY = plotH / 5;
    var y2Label = ocrInteger(rgba, W, H, bestX - Math.round(W * 0.11), yTop + stepY - 26, Math.round(W * 0.105), 52);

    var detectedMaxW = null;
    if (yTopLabel.value && yTopLabel.value >= 50 && yTopLabel.value <= 2000 && yTopLabel.confidence > 0.42) {
      detectedMaxW = yTopLabel.value;
      // 用第二条刻度（0.8 * maxW）交叉校验
      if (y2Label.value && Math.abs(y2Label.value - detectedMaxW * 0.8) <= 6) {
        // 高度可信！
      } else if (y2Label.value && y2Label.value >= 40 && y2Label.confidence > yTopLabel.confidence + 0.12) {
        detectedMaxW = Math.round(y2Label.value / 0.8);
      }
    } else if (y2Label.value && y2Label.value >= 40 && y2Label.value <= 1600) {
      detectedMaxW = Math.round(y2Label.value / 0.8);
    }

    // 扫描横轴下方时间戳文字簇
    var stripY = bestYBot + 6;
    var stripH = Math.min(H - stripY - 4, Math.max(40, Math.round(H * 0.075)));
    var stripX = Math.max(0, bestX - Math.round(W * 0.08));
    var stripW = Math.min(W - stripX, (xRight - bestX) + Math.round(W * 0.16));

    // 按列投影将横轴分成多个时间标签组
    var xProj = new Uint8Array(stripW);
    for (var xx = 0; xx < stripW; xx++) {
      for (var yy = 0; yy < stripH; yy++) {
        var id3 = ((stripY + yy) * W + (stripX + xx)) * 4;
        var lum3 = rgba[id3] * 0.299 + rgba[id3 + 1] * 0.587 + rgba[id3 + 2] * 0.114;
        if (lum3 < 185) { xProj[xx] = 1; break; }
      }
    }
    var groups = [];
    var gapLim = Math.max(16, Math.round(W * 0.018));
    var inG = false, gs = 0, gap = 0;
    for (var xi = 0; xi < stripW; xi++) {
      if (xProj[xi]) {
        if (!inG) { gs = xi; inG = true; }
        gap = 0;
      } else if (inG) {
        gap++;
        if (gap > gapLim) {
          var ge = xi - gap;
          if (ge - gs > 35) groups.push([stripX + gs - 2, stripX + ge + 2]);
          inG = false;
        }
      }
    }
    if (inG && (stripW - gs > 35)) groups.push([stripX + gs - 2, stripX + stripW - 1]);

    var startTime = '', endTime = '', durationMin = null;
    if (groups.length >= 2) {
      var g0 = groups[0];
      var gLast = groups[groups.length - 1];
      var rStart = ocrTimestamp(rgba, W, H, g0[0], stripY, g0[1] - g0[0] + 1, stripH);
      var rEnd = ocrTimestamp(rgba, W, H, gLast[0], stripY, gLast[1] - gLast[0] + 1, stripH);
      if (rStart.text && rStart.confidence > 0.35) startTime = rStart.text;
      if (rEnd.text && rEnd.confidence > 0.35) endTime = rEnd.text;
      if (startTime && endTime) {
        var dMin = diffMinutesFromHms(startTime, endTime);
        if (dMin && dMin >= 5 && dMin <= 960) durationMin = dMin;
      }
    }

    return {
      ok: true,
      canvasW: W,
      canvasH: H,
      axisDetected: axisDetected,
      box: {
        xLeft: bestX,
        xRight: xRight,
        yTop: yTop,
        yBottom: bestYBot,
        curveX0: bestX + firstValid,
        curveX1: bestX + lastValid
      },
      samples: samples,
      ocr: {
        maxPowerW: detectedMaxW,
        maxPowerConf: yTopLabel.confidence,
        startTime: startTime,
        endTime: endTime,
        durationMin: durationMin
      }
    };
  }

  /* ---------------- 3. 物理积分 + 三段式特征分析 + 智能体诊断 ---------------- */
  function analyzeMetrics(samples, maxPowerW, durationMin, vehicle) {
    var eff = (vehicle && vehicle.chargerEff) ? Number(vehicle.chargerEff) : 0.85;
    var chem = (vehicle && vehicle.chemistry) ? vehicle.chemistry : 'lead_acid';
    var nomWh = ((vehicle && vehicle.voltage) || 48) * ((vehicle && vehicle.capacityAh) || 20);

    var watts = samples.map(function (v) { return Math.max(0, v * maxPowerW); });
    var N = watts.length;
    var dtHours = (durationMin / 60) / Math.max(1, N - 1);

    // 梯形数值积分 AC 充入电量 (Wh)
    var acWh = 0;
    var peakW = 0;
    for (var i = 0; i < N; i++) {
      if (watts[i] > peakW) peakW = watts[i];
      if (i > 0) acWh += 0.5 * (watts[i - 1] + watts[i]) * dtHours;
    }
    var avgW = durationMin > 0 ? (acWh / (durationMin / 60)) : 0;
    var netWh = acWh * eff;

    // 阶段识别（CC 恒流 / CV 恒压降流 / Float 浮充涓流 / 中途断流）
    var ccThresh = peakW * 0.85;
    var floatHigh = Math.min(Math.max(58, peakW * 0.34), 75);
    var floatLow = 10;

    var ccCount = 0, cvCount = 0, floatCount = 0;
    var floatSumW = 0;
    var lastNonZeroIdx = N - 1;
    while (lastNonZeroIdx > 0 && watts[lastNonZeroIdx] < 12) lastNonZeroIdx--;
    // 找最终陡降前的有效工作功率（避开骤降垂直线段本身的中间过渡点）
    var stableEndIdx = lastNonZeroIdx;
    while (stableEndIdx > 4 && (watts[stableEndIdx - 1] - watts[stableEndIdx]) > Math.max(12, peakW * 0.08)) {
      stableEndIdx--;
    }
    var preCutoffW = watts[Math.max(0, stableEndIdx)];
    var endSlope = lastNonZeroIdx >= 3 ? (watts[Math.max(0, lastNonZeroIdx - 4)] - watts[N - 1]) : 0;

    // 找出峰值后首次进入下降段的位置，以及中途是否出现 0W 切换/掉电凹槽
    var peakIdx = 0;
    for (var p = 0; p < N; p++) if (watts[p] >= peakW * 0.96) peakIdx = p;

    var midDipCount = 0;
    var dipBeforeFloat = false;
    var inDip = false;
    for (var j = 4; j < N - 4; j++) {
      if (watts[j] < 12 && watts[j - 2] > 28) {
        if (!inDip) {
          inDip = true;
          midDipCount++;
          // 检查凹槽之后是否进入 15~65W 浮充平台（充电器三段切换特征）
          var afterAvg = 0, afterN = 0;
          for (var a = j + 2; a < Math.min(N - 2, j + 16); a++) { afterAvg += watts[a]; afterN++; }
          afterAvg = afterN ? afterAvg / afterN : 0;
          if (afterAvg >= 15 && afterAvg <= floatHigh) dipBeforeFloat = true;
        }
      } else if (watts[j] > 20) {
        inDip = false;
      }
    }

    for (var k = 0; k < N; k++) {
      var w = watts[k];
      if (w >= ccThresh) {
        ccCount++;
      } else if (w >= floatLow && w <= floatHigh && k > N * 0.35) {
        floatCount++;
        floatSumW += w;
      } else if (w > floatHigh && w < ccThresh) {
        cvCount++;
      }
    }

    var ccMin = Math.round(durationMin * (ccCount / N));
    var cvMin = Math.round(durationMin * (cvCount / N));
    var floatMin = Math.round(durationMin * (floatCount / N));
    var floatAvgW = floatCount > 0 ? (floatSumW / floatCount) : 0;

    // 判断是否真正充满 vs 提前拔枪/定时断电
    var hasFullFloat = floatCount >= Math.max(6, Math.floor(N * 0.07));
    var endedHighPower = preCutoffW > Math.max(75, peakW * 0.45) && !hasFullFloat;
    var lowTaperCount = 0;
    for (var tail = Math.floor(N * 0.70); tail < N; tail++) {
      if (watts[tail] > 12 && watts[tail] < peakW * 0.42) lowTaperCount++;
    }
    var reachedLowTaper = lowTaperCount >= 5;

    var chargeStatus = 'full';       // 'full' | 'nearly_full' | 'partial_cutoff'
    var completeness = 1.0;          // 估算本轮结束时的满电程度 (0.45 ~ 1.0)
    if (chem === 'lithium') {
      if (endedHighPower) {
        chargeStatus = 'partial_cutoff';
        completeness = Math.min(0.88, Math.max(0.45, 0.55 + (cvCount / Math.max(1, N)) * 0.9));
      } else if (reachedLowTaper) {
        chargeStatus = 'full';
        completeness = 1.0;
      } else {
        chargeStatus = 'nearly_full';
        completeness = 0.92;
      }
    } else {
      // 铅酸 / 石墨烯三段式判断
      if (endedHighPower) {
        chargeStatus = 'partial_cutoff';
        // 截断时功率越高，离充满越远
        var dropRatio = 1 - Math.min(1, preCutoffW / Math.max(1, peakW));
        completeness = Math.round(Math.min(0.86, Math.max(0.55, 0.72 + dropRatio * 0.32)) * 100) / 100;
      } else if (hasFullFloat) {
        chargeStatus = 'full';
        completeness = 1.0;
      } else if (reachedLowTaper) {
        chargeStatus = 'nearly_full';
        completeness = 0.94;
      } else {
        chargeStatus = 'partial_cutoff';
        completeness = 0.80;
      }
    }

    var capacityRatio = nomWh > 0 ? (netWh / nomWh) : 0;

    return {
      acWh: Math.round(acWh),
      netWh: Math.round(netWh),
      acKwh: Math.round(acWh) / 1000,
      peakW: Math.round(peakW),
      avgW: Math.round(avgW),
      durationMin: durationMin,
      ccMin: ccMin,
      cvMin: cvMin,
      floatMin: floatMin,
      floatAvgW: Math.round(floatAvgW),
      midDipCount: midDipCount,
      dipBeforeFloat: dipBeforeFloat,
      endedHighPower: endedHighPower,
      preCutoffW: Math.round(preCutoffW),
      chargeStatus: chargeStatus,
      completeness: completeness,
      capacityRatio: Math.round(capacityRatio * 1000) / 1000,
      nomWh: Math.round(nomWh),
      endSlope: Math.round(endSlope)
    };
  }

  /**
   * 综合智能体诊断：结合本次曲线物理指标 + 历史充电/骑行记录 + 车辆参数
   * @param {Object} metrics       analyzeMetrics 的输出
   * @param {Object} context       { prevCycleKm, chargeHistory, vehicle }
   */
  function generateAgentReport(metrics, context) {
    var ctx = context || {};
    var vehicle = ctx.vehicle || { chemistry: 'lead_acid', voltage: 48, capacityAh: 20, ratedRangeKm: 45, chargerEff: 0.85 };
    var prevKm = Number(ctx.prevCycleKm) || 0;
    var chargeDepth = ctx.chargeDepth || 'auto'; // 'empty' | 'half' | 'topup' | 'auto'
    var envTags = Array.isArray(ctx.envTags) ? ctx.envTags : [];
    var history = Array.isArray(ctx.chargeHistory) ? ctx.chargeHistory : [];
    var chemName = vehicle.chemistry === 'lithium' ? '锂电池' : (vehicle.chemistry === 'graphene' ? '石墨烯电池' : '铅酸电池');
    var usableNomWh = metrics.nomWh * (vehicle.chemistry === 'lithium' ? 0.88 : 0.82);

    // 0. 判定本次是否为「浅放补电」（防止半电充一点就拉低满电续航预测！）
    var dodRatio = usableNomWh > 0 ? Math.min(1.0, Math.max(0.12, metrics.netWh / usableNomWh)) : 0.8;
    var isShallowTopup = chargeDepth === 'topup' || chargeDepth === 'half'
      || (chargeDepth === 'auto' && dodRatio < 0.62 && (prevKm <= 0 || prevKm < (vehicle.ratedRangeKm || 45) * 0.62));

    // 1. 计算历史加权满电续航（自动跳过或折算浅放补电，避免半途补电污染均值）
    var fullRefRanges = [];
    history.forEach(function (h) {
      if (!(h.sum > 2)) return;
      var hCurve = h.curve;
      var hDepth = h.depth || 'auto';
      var hDod = (hCurve && hCurve.metrics && usableNomWh > 0)
        ? Math.min(1.0, Math.max(0.18, hCurve.metrics.netWh / usableNomWh))
        : null;
      var hShallow = hDepth === 'topup' || hDepth === 'half' || (hDepth === 'auto' && hDod != null && hDod < 0.62);
      if (hShallow && hDod != null) {
        // 用实际补能比例反推等价满电续航，并限制合理上下界
        var implied = h.sum / Math.max(0.25, hDod);
        if (implied >= 12 && implied <= 150) fullRefRanges.push({ val: implied, weightMul: 0.55 });
      } else if (!hShallow) {
        var comp = (hCurve && hCurve.metrics && hCurve.metrics.completeness) ? hCurve.metrics.completeness : 1.0;
        fullRefRanges.push({ val: h.sum / Math.max(0.55, comp), weightMul: 1.0 });
      }
    });

    var weightedRange = null;
    if (fullRefRanges.length) {
      var wSum = 0, vSum = 0;
      fullRefRanges.forEach(function (item, idx) {
        var w = Math.pow(1.25, idx) * item.weightMul;
        wSum += w;
        vSum += item.val * w;
      });
      weightedRange = vSum / wSum;
    }

    // 2. 本次对应上一轮实际能耗分析
    var whPerKm = null;
    var kmPerKwh = null;
    var impliedFullFromWh = null;
    if (prevKm >= 1 && metrics.acWh >= 30) {
      whPerKm = Math.round((metrics.acWh / prevKm) * 10) / 10;
      kmPerKwh = Math.round((prevKm / (metrics.acWh / 1000)) * 10) / 10;
      // 用可用电量 ÷ 净电耗反推满电续航（即使只骑了 11km 补了 44% 电，也能科学推算满电续航！）
      var netWhPerKm = metrics.netWh / prevKm;
      if (netWhPerKm >= 6 && netWhPerKm <= 70) {
        impliedFullFromWh = Math.min(140, Math.max(12, usableNomWh / netWhPerKm));
      }
    }

    // 历史平均能耗
    var histWhPerKm = [];
    history.forEach(function (h) {
      if (h.sum >= 2 && h.curve && h.curve.metrics && h.curve.metrics.acWh >= 40) {
        histWhPerKm.push(h.curve.metrics.acWh / h.sum);
      }
    });
    var avgHistWhPerKm = histWhPerKm.length
      ? histWhPerKm.reduce(function (a, b) { return a + b; }, 0) / histWhPerKm.length
      : null;

    // 3. 推测刚充满的这一轮预计续航（结合历史满电均值、能耗反推与标称续航，不被浅放误导）
    var rated = vehicle.ratedRangeKm || 45;
    var baseFullRange = weightedRange != null ? weightedRange : rated;
    if (impliedFullFromWh != null) {
      // 有历史满电记录时 65/35 融合；没有历史满电记录时与标称续航 55/45 融合防止单次极端值漂移
      baseFullRange = weightedRange != null
        ? (weightedRange * 0.65 + impliedFullFromWh * 0.35)
        : (rated * 0.45 + impliedFullFromWh * 0.55);
    }

    var predictedRange = baseFullRange * metrics.completeness;
    predictedRange = Math.round(Math.max(8, predictedRange) * 10) / 10;
    var margin = Math.max(2.5, Math.round(predictedRange * 0.1 * 10) / 10);
    var rangeLow = Math.max(5, Math.round((predictedRange - margin) * 10) / 10);
    var rangeHigh = Math.round((predictedRange + margin) * 10) / 10;

    // 4. 电瓶健康度四维打分（0~100）
    var curveScore = 92;
    if (metrics.chargeStatus === 'partial_cutoff') curveScore = 76;
    else if (metrics.chargeStatus === 'full') curveScore = 95;
    if (metrics.midDipCount >= 2 && !metrics.dipBeforeFloat) curveScore -= 12;

    var floatScore = 90;
    if (vehicle.chemistry !== 'lithium') {
      if (metrics.floatMin >= 10) {
        if (metrics.floatAvgW <= 44) floatScore = 96;
        else if (metrics.floatAvgW <= 54) floatScore = 84;
        else if (metrics.floatAvgW <= 68) floatScore = 68;
        else floatScore = 52;
      } else if (metrics.chargeStatus === 'partial_cutoff') {
        floatScore = 82;
      }
    }

    var capScore = 88;
    if (metrics.chargeStatus === 'full') {
      if (metrics.capacityRatio >= 0.55 && metrics.capacityRatio <= 1.05) capScore = 94;
      else if (metrics.capacityRatio > 1.05) capScore = 78;
      else if (metrics.capacityRatio < 0.35) capScore = 86; // 浅放勤充很护电池
    }

    var trendScore = 90;
    var trendDeltaPct = null;
    if (fullRefRanges.length >= 4) {
      var earlyAvg = (fullRefRanges[0].val + fullRefRanges[1].val) / 2;
      var recentAvg = (fullRefRanges[fullRefRanges.length - 1].val + fullRefRanges[fullRefRanges.length - 2].val) / 2;
      trendDeltaPct = Math.round(((recentAvg - earlyAvg) / Math.max(1, earlyAvg)) * 100);
      if (trendDeltaPct >= -5) trendScore = 95;
      else if (trendDeltaPct >= -12) trendScore = 84;
      else if (trendDeltaPct >= -22) trendScore = 70;
      else trendScore = 56;
    }

    var healthScore = Math.round(curveScore * 0.25 + floatScore * 0.30 + capScore * 0.20 + trendScore * 0.25);
    var healthGrade = healthScore >= 88 ? '优秀' : healthScore >= 76 ? '良好' : healthScore >= 64 ? '注意养护' : '建议检修';

    // 5. 生成清晰、有温度的智能体结构化洞察
    var statusTag, headline;
    if (metrics.chargeStatus === 'full') {
      statusTag = isShallowTopup ? '浅放充满' : '完整充满';
      headline = '本次完成标准' + (vehicle.chemistry === 'lithium' ? '两段式' : '三段式') + (isShallowTopup ? '浅放满充' : '满充')
        + '，净补能约 ' + metrics.netWh + ' Wh（占可用容量 ~' + Math.round(dodRatio * 100) + '%），预计本轮满电可骑 ' + predictedRange + ' km。';
    } else if (metrics.chargeStatus === 'nearly_full') {
      statusTag = '接近充满';
      headline = '本次已进入降流尾段（约 ' + Math.round(metrics.completeness * 100) + '% 电量），预计本轮可骑 ' + predictedRange + ' km。';
    } else {
      statusTag = '未充满 / 提前断电';
      headline = '曲线在约 ' + metrics.preCutoffW + ' W 时骤降截止（未完成恒压/浮充），估算充至约 ' + Math.round(metrics.completeness * 100) + '%，预计本轮可骑 ' + predictedRange + ' km。';
    }

    var findings = [];
    var stageDesc = '总耗时 ' + formatDur(metrics.durationMin) + '，峰值功率 ' + metrics.peakW + ' W，电表侧消耗 ' + metrics.acKwh.toFixed(2) + ' 度电（' + metrics.acWh + ' Wh）。';
    if (metrics.ccMin > 0 || metrics.cvMin > 0 || metrics.floatMin > 0) {
      stageDesc += ' 其中恒流约 ' + formatDur(metrics.ccMin) + '、恒压降流约 ' + formatDur(metrics.cvMin) + (metrics.floatMin > 0 ? '、浮充涓流约 ' + formatDur(metrics.floatMin) + '（均功 ' + metrics.floatAvgW + ' W）。' : '。');
    }
    findings.push({ title: '充电曲线拆解', text: stageDesc, tone: 'info' });

    if (metrics.chargeStatus === 'partial_cutoff') {
      findings.push({
        title: '检测到提前截止',
        text: '断电前功率仍高达 ' + metrics.preCutoffW + ' W，属于提前拔枪、充电桩定时/余额截止或保护断电，并非电池容量衰减。若想测准满电续航，建议等待自然转绿灯。',
        tone: 'warn'
      });
    } else if (metrics.dipBeforeFloat) {
      findings.push({
        title: '三段切换正常',
        text: '恒压末段出现短暂归零凹槽并随即切入约 ' + metrics.floatAvgW + ' W 稳态涓流，这是智能充电器继电器转绿灯浮充的典型特征，说明充电器与电池配合正常。',
        tone: 'good'
      });
    }

    if (isShallowTopup) {
      findings.push({
        title: '已自动识别为浅放补电',
        text: '本次仅补充了约 ' + Math.round(dodRatio * 100) + '% 的可用电量，系统已自动按能耗比例折算满电续航，不会拉低你的真实满电均值。浅放勤充非常有利于延长' + chemName + '寿命！',
        tone: 'good'
      });
    }

    if (envTags.length) {
      var hasCold = envTags.indexOf('冬季低温') !== -1;
      var envNote = '本次标注场景：' + envTags.join('、') + '。';
      if (hasCold) envNote += ' 低温下铅酸/石墨烯活性下降约 15%~25%，续航缩短属于正常物理现象，气温回升后会自然恢复。';
      else envNote += ' 载人/雨天/顶风会阶段性抬高每公里电耗，记录标签有助于区分外因与电瓶衰减。';
      findings.push({ title: '环境因素修正', text: envNote, tone: 'info' });
    }

    var battText = '当前配置为 ' + vehicle.voltage + 'V ' + vehicle.capacityAh + 'Ah ' + chemName + '（标称 ' + metrics.nomWh + ' Wh），本次估算净补能占标称容量约 ' + Math.round(metrics.capacityRatio * 100) + '%。';
    if (vehicle.chemistry !== 'lithium' && metrics.floatMin >= 10) {
      if (metrics.floatAvgW <= 45) {
        battText += ' 浮充阶段稳态功率仅 ' + metrics.floatAvgW + ' W，落入健康区间（≤45W），极板硫化与失水风险低。';
      } else {
        battText += ' 浮充阶段功率偏高（约 ' + metrics.floatAvgW + ' W），建议避免长时间通宵过充，并留意充电器发烫或电瓶鼓包迹象。';
      }
    }
    if (trendDeltaPct != null) {
      battText += trendDeltaPct >= -5
        ? (' 结合历史折算满电记录，近期续航保持稳定（变化 ' + (trendDeltaPct >= 0 ? '+' : '') + trendDeltaPct + '%）。')
        : (' 对比早期记录，近期折算满电续航下降约 ' + Math.abs(trendDeltaPct) + '%，如非冬季低温影响，需持续观察衰减。');
    }
    findings.push({ title: '电瓶健康分析', text: battText, tone: healthScore >= 82 ? 'good' : 'warn' });

    if (whPerKm != null) {
      var effText = '上轮骑行 ' + prevKm + ' km，折合每公里耗电约 ' + whPerKm + ' Wh/km（每度电可跑 ' + kmPerKwh + ' km）'
        + (impliedFullFromWh ? ('，按此电耗折算满电理论续航约 ' + Math.round(impliedFullFromWh) + ' km。') : '。');
      if (avgHistWhPerKm) {
        var diffPct = Math.round(((whPerKm - avgHistWhPerKm) / avgHistWhPerKm) * 100);
        effText += Math.abs(diffPct) <= 6
          ? ' 与你历史平均电耗基本持平。'
          : (diffPct > 0 ? (' 比历史均值偏高 ' + diffPct + '%。') : (' 比历史均值省电 ' + Math.abs(diffPct) + '%，骑行习惯很赞！'));
      }
      findings.push({ title: '上轮能耗复盘', text: effText, tone: 'info' });
    }

    var tip = metrics.chargeStatus === 'partial_cutoff'
      ? '本轮属于非满充状态，建议余量降到 20% 前及时补电，铅酸/石墨烯电池忌深度亏电。'
      : (metrics.floatMin > 90
          ? '本次浮充持续超过 1.5 小时，以后充满转绿灯后再浮充 30~60 分钟拔枪最护电池。'
          : '充电曲线非常健康！保持浅放勤充、胎压充足，能让电瓶寿命明显延长。');

    return {
      statusTag: statusTag,
      isShallowTopup: isShallowTopup,
      dodPct: Math.round(dodRatio * 100),
      headline: headline,
      predictedRangeKm: predictedRange,
      rangeLowKm: rangeLow,
      rangeHighKm: rangeHigh,
      whPerKm: whPerKm,
      kmPerKwh: kmPerKwh,
      healthScore: healthScore,
      healthGrade: healthGrade,
      breakdown: {
        curve: curveScore,
        floatHealth: floatScore,
        capacity: capScore,
        trend: trendScore
      },
      findings: findings,
      tip: tip
    };
  }

  function formatDur(min) {
    min = Math.max(0, Math.round(min || 0));
    var h = Math.floor(min / 60);
    var m = min % 60;
    if (h > 0 && m > 0) return h + ' 小时 ' + m + ' 分';
    if (h > 0) return h + ' 小时';
    return m + ' 分钟';
  }

  /* ---------------- 4. 在预览 Canvas 上绘制识别叠加校验图 ---------------- */
  function renderVerificationOverlay(canvas, img, extracted, maxPowerW) {
    var W = extracted.canvasW;
    var H = extracted.canvasH;
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, W, H);

    var b = extracted.box;
    // 绘制识别到的坐标系外框
    ctx.save();
    ctx.strokeStyle = 'rgba(14, 165, 233, 0.72)';
    ctx.lineWidth = Math.max(2, W * 0.0022);
    ctx.setLineDash([8, 6]);
    ctx.strokeRect(b.xLeft, b.yTop, b.xRight - b.xLeft, b.yBottom - b.yTop);
    ctx.setLineDash([]);

    // 填充积分面积高亮
    var samples = extracted.samples;
    var x0 = b.curveX0;
    var x1 = b.curveX1;
    var plotH = b.yBottom - b.yTop;
    ctx.beginPath();
    ctx.moveTo(x0, b.yBottom);
    for (var i = 0; i < samples.length; i++) {
      var x = x0 + (i / (samples.length - 1)) * (x1 - x0);
      var y = b.yBottom - samples[i] * plotH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(x1, b.yBottom);
    ctx.closePath();
    var grad = ctx.createLinearGradient(0, b.yTop, 0, b.yBottom);
    grad.addColorStop(0, 'rgba(16, 185, 129, 0.34)');
    grad.addColorStop(1, 'rgba(14, 165, 233, 0.06)');
    ctx.fillStyle = grad;
    ctx.fill();

    // 描出识别提取到的曲线路径
    ctx.beginPath();
    for (var j = 0; j < samples.length; j++) {
      var px = x0 + (j / (samples.length - 1)) * (x1 - x0);
      var py = b.yBottom - samples[j] * plotH;
      if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = Math.max(3, W * 0.003);
    ctx.lineJoin = 'round';
    ctx.stroke();

    // 标注功率上限标签
    ctx.fillStyle = 'rgba(239, 68, 68, 0.92)';
    ctx.font = 'bold ' + Math.round(Math.max(16, W * 0.02)) + 'px -apple-system, sans-serif';
    ctx.fillText('已识别曲线 · 上限 ' + (maxPowerW || '?') + 'W', b.xLeft + 10, Math.max(24, b.yTop - 10));
    ctx.restore();
  }

  global.CurveAnalyzer = {
    extractFromImage: extractFromImage,
    analyzeMetrics: analyzeMetrics,
    generateAgentReport: generateAgentReport,
    renderVerificationOverlay: renderVerificationOverlay,
    diffMinutesFromHms: diffMinutesFromHms,
    formatDur: formatDur
  };
})(window);
