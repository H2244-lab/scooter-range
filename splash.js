/* ==========================================================================
   splash.js — 真实物理感「玻璃球入水激起水花」Canvas 60fps 开屏动画
   特性：
   - 重力加速下落的晶透玻璃球（包裹 App 图标，带曲面折射高光与菲涅耳边缘光）
   - 触水瞬间触发真实水冠（Crown Splash）+ 28 颗抛物线水珠飞溅 + 细微水雾
   - 多层阻尼毛细水波纹（椭圆透视水面波峰高光 + 折射波谷）
   - 玻璃球入水微沉与浮力阻尼回弹（Damped Harmonic Oscillation）
   - 轻点任意处即时跳过；支持系统减弱动态效果；支持在设置里随时重播
   ========================================================================== */
(function (global) {
  'use strict';

  function createSplash() {
    var root = document.getElementById('splashOverlay');
    if (!root) return { play: function () {} };

    var canvas = document.getElementById('splashCanvas');
    var copyEl = document.getElementById('splashCopy');
    var skipBtn = document.getElementById('splashSkip');
    var ctx = canvas ? canvas.getContext('2d') : null;

    var iconImg = new Image();
    iconImg.src = './icons/icon-192.png';

    var rafId = 0;
    var running = false;

    function isDark() {
      var th = document.documentElement.getAttribute('data-theme');
      if (th === 'dark') return true;
      if (th === 'light') return false;
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }

    function finish() {
      if (!running) return;
      running = false;
      cancelAnimationFrame(rafId);
      root.classList.add('is-leaving');
      setTimeout(function () {
        root.classList.add('is-hidden');
        root.classList.remove('is-leaving');
      }, 420);
    }

    if (root) {
      root.addEventListener('click', function () {
        if (running) finish();
      });
    }
    if (skipBtn) {
      skipBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        finish();
      });
    }

    function play(force) {
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if ((reduce && !force) || !ctx) {
        root.classList.add('is-hidden');
        return;
      }

      cancelAnimationFrame(rafId);
      running = true;
      root.classList.remove('is-hidden', 'is-leaving');
      if (copyEl) {
        copyEl.classList.remove('is-visible');
      }

      var dark = isDark();
      var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      var W = window.innerWidth;
      var H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + 'px';
      canvas.style.height = H + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      var cx = W * 0.5;
      var waterY = H * 0.56;
      var orbR = Math.max(40, Math.min(54, Math.min(W, H) * 0.115));

      // 物理时间轴（秒）
      var IMPACT_T = 0.37;
      var TOTAL_T = 1.92;
      var startY = -orbR * 1.45;
      var dropDist = (waterY - orbR * 0.12) - startY;

      // 生成水花粒子与水冠液柱（确定性 + 自然随机混合，画面次次真实饱满）
      var droplets = [];
      var count = 30;
      for (var i = 0; i < count; i++) {
        var frac = (i + 0.5) / count;
        var spreadAngle = -Math.PI * (0.14 + frac * 0.72) + (Math.random() - 0.5) * 0.14;
        var tier = i % 3;
        var speed = tier === 0
          ? (290 + Math.random() * 145)
          : tier === 1
            ? (195 + Math.random() * 105)
            : (125 + Math.random() * 80);
        droplets.push({
          x0: cx + Math.cos(spreadAngle) * orbR * (0.35 + Math.random() * 0.52),
          y0: waterY - Math.random() * 6,
          vx: Math.cos(spreadAngle) * speed * (0.78 + Math.random() * 0.35),
          vy: Math.sin(spreadAngle) * speed * (0.95 + Math.random() * 0.32),
          r: tier === 0 ? (2.2 + Math.random() * 2.8) : tier === 1 ? (3.2 + Math.random() * 3.8) : (1.5 + Math.random() * 2.1),
          delay: Math.random() * 0.045,
          alpha: 0.75 + Math.random() * 0.25,
          gravity: 860 + Math.random() * 180
        });
      }

      // 水冠尖峰
      var crownTips = [];
      var crownN = 11;
      for (var k = 0; k < crownN; k++) {
        var u = (k / (crownN - 1)) * 2 - 1; // -1..1
        crownTips.push({
          u: u,
          heightMul: 0.65 + (1 - Math.abs(u) * 0.42) * (0.4 + Math.random() * 0.35),
          lean: u * (0.55 + Math.random() * 0.25)
        });
      }

      // 水波纹定义
      var ripples = [
        { delay: 0.00, speed: 270, maxR: Math.max(W, H) * 0.58, width: 3.4, amp: 0.92 },
        { delay: 0.09, speed: 225, maxR: Math.max(W, H) * 0.50, width: 2.5, amp: 0.78 },
        { delay: 0.20, speed: 185, maxR: Math.max(W, H) * 0.42, width: 2.0, amp: 0.62 },
        { delay: 0.34, speed: 150, maxR: Math.max(W, H) * 0.35, width: 1.6, amp: 0.48 },
        { delay: 0.52, speed: 120, maxR: Math.max(W, H) * 0.28, width: 1.2, amp: 0.34 }
      ];

      // 气泡（球体入水后在下方逸出的小水泡）
      var bubbles = [];
      for (var b = 0; b < 9; b++) {
        bubbles.push({
          x: cx + (Math.random() - 0.5) * orbR * 1.35,
          y0: waterY + orbR * (0.25 + Math.random() * 0.75),
          vy: -(38 + Math.random() * 48),
          r: 1.8 + Math.random() * 3.4,
          wobble: Math.random() * Math.PI * 2,
          delay: 0.06 + Math.random() * 0.22
        });
      }

      var t0 = performance.now();
      var copyShown = false;

      function drawBackground(t) {
        var g = ctx.createLinearGradient(0, 0, 0, H);
        if (dark) {
          g.addColorStop(0, '#071524');
          g.addColorStop(0.54, '#0b2238');
          g.addColorStop(0.56, '#0d2b45');
          g.addColorStop(1, '#061321');
        } else {
          g.addColorStop(0, '#f4fbff');
          g.addColorStop(0.53, '#dff4ff');
          g.addColorStop(0.56, '#cceeff');
          g.addColorStop(1, '#eaf8ff');
        }
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);

        // 水面环境光晕
        var glow = ctx.createRadialGradient(cx, waterY, 10, cx, waterY, Math.max(W, H) * 0.55);
        if (dark) {
          glow.addColorStop(0, 'rgba(56, 189, 248, 0.24)');
          glow.addColorStop(0.45, 'rgba(14, 165, 233, 0.09)');
          glow.addColorStop(1, 'rgba(14, 165, 233, 0)');
        } else {
          glow.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
          glow.addColorStop(0.45, 'rgba(56, 189, 248, 0.16)');
          glow.addColorStop(1, 'rgba(56, 189, 248, 0)');
        }
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, W, H);

        // 柔和水平液面线
        var horizon = ctx.createLinearGradient(0, waterY - 2, 0, waterY + 42);
        if (dark) {
          horizon.addColorStop(0, 'rgba(125, 211, 252, 0.18)');
          horizon.addColorStop(0.25, 'rgba(14, 165, 233, 0.08)');
          horizon.addColorStop(1, 'rgba(14, 165, 233, 0)');
        } else {
          horizon.addColorStop(0, 'rgba(255, 255, 255, 0.85)');
          horizon.addColorStop(0.22, 'rgba(14, 165, 233, 0.14)');
          horizon.addColorStop(1, 'rgba(14, 165, 233, 0)');
        }
        ctx.fillStyle = horizon;
        ctx.fillRect(0, waterY - 1, W, 44);

        // 下落阶段水面投影与聚光焦散
        if (t < IMPACT_T) {
          var p = t / IMPACT_T;
          var shR = orbR * (0.28 + 0.72 * p * p);
          var shA = 0.04 + 0.18 * p * p;
          ctx.save();
          ctx.beginPath();
          ctx.ellipse(cx, waterY + 3, shR, shR * 0.24, 0, 0, Math.PI * 2);
          ctx.fillStyle = dark ? ('rgba(2, 8, 20, ' + (shA * 1.6) + ')') : ('rgba(7, 95, 140, ' + shA + ')');
          ctx.fill();
          ctx.restore();
        }
      }

      function drawRipples(dt) {
        if (dt <= 0) return;
        for (var i = 0; i < ripples.length; i++) {
          var rp = ripples[i];
          var rt = dt - rp.delay;
          if (rt <= 0) continue;
          // 非线性扩散（先快后慢，符合真实水面波速衰减）
          var r = rp.speed * Math.pow(rt, 0.76);
          var life = Math.max(0, 1 - r / rp.maxR);
          if (life <= 0.01) continue;
          var ry = r * 0.255; // 3D 透视水面椭圆比例
          var alpha = life * life * rp.amp;

          // 外侧阴影波谷（增加水波立体感）
          ctx.save();
          ctx.beginPath();
          ctx.ellipse(cx, waterY + 2, r + 2.5, ry + 1.2, 0, 0, Math.PI * 2);
          ctx.strokeStyle = dark
            ? ('rgba(2, 18, 36, ' + (alpha * 0.55) + ')')
            : ('rgba(12, 124, 174, ' + (alpha * 0.28) + ')');
          ctx.lineWidth = rp.width * (0.7 + 0.5 * life);
          ctx.stroke();

          // 明亮折射波峰（高光）
          ctx.beginPath();
          ctx.ellipse(cx, waterY, r, ry, 0, 0, Math.PI * 2);
          var rg = ctx.createLinearGradient(cx - r, waterY, cx + r, waterY);
          if (dark) {
            rg.addColorStop(0, 'rgba(56, 189, 248, ' + (alpha * 0.42) + ')');
            rg.addColorStop(0.35, 'rgba(224, 247, 255, ' + (alpha * 0.92) + ')');
            rg.addColorStop(0.5, 'rgba(125, 211, 252, ' + (alpha * 0.65) + ')');
            rg.addColorStop(0.8, 'rgba(255, 255, 255, ' + (alpha * 0.85) + ')');
            rg.addColorStop(1, 'rgba(56, 189, 248, ' + (alpha * 0.35) + ')');
          } else {
            rg.addColorStop(0, 'rgba(14, 165, 233, ' + (alpha * 0.35) + ')');
            rg.addColorStop(0.3, 'rgba(255, 255, 255, ' + (alpha * 0.98) + ')');
            rg.addColorStop(0.55, 'rgba(56, 189, 248, ' + (alpha * 0.52) + ')');
            rg.addColorStop(0.82, 'rgba(255, 255, 255, ' + (alpha * 0.92) + ')');
            rg.addColorStop(1, 'rgba(14, 165, 233, ' + (alpha * 0.28) + ')');
          }
          ctx.strokeStyle = rg;
          ctx.lineWidth = rp.width * (0.65 + 0.6 * life);
          ctx.stroke();
          ctx.restore();
        }
      }

      function drawCrown(dt) {
        if (dt <= 0 || dt > 0.42) return;
        var p = dt / 0.42;
        var rise = Math.sin(Math.min(1, p * 1.65) * Math.PI * 0.5) * Math.pow(1 - p, 0.85);
        var baseHalf = orbR * (0.72 + p * 0.95);
        var maxH = orbR * 1.18 * rise;
        if (maxH < 2) return;

        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx - baseHalf, waterY + 2);
        for (var i = 0; i < crownTips.length; i++) {
          var tip = crownTips[i];
          var tx = cx + tip.u * baseHalf * (1 + p * 0.28) + tip.lean * 12 * p;
          var ty = waterY - maxH * tip.heightMul;
          if (i === 0) {
            ctx.quadraticCurveTo(cx - baseHalf * 0.95, waterY - maxH * 0.35, tx, ty);
          } else {
            var prev = crownTips[i - 1];
            var px = cx + prev.u * baseHalf * (1 + p * 0.28) + prev.lean * 12 * p;
            var midX = (px + tx) * 0.5;
            var dipY = waterY - maxH * 0.42;
            ctx.quadraticCurveTo(midX, dipY, tx, ty);
          }
        }
        ctx.quadraticCurveTo(cx + baseHalf * 0.95, waterY - maxH * 0.35, cx + baseHalf, waterY + 2);
        ctx.closePath();

        var cg = ctx.createLinearGradient(cx, waterY - maxH, cx, waterY + 4);
        if (dark) {
          cg.addColorStop(0, 'rgba(224, 247, 255, ' + (0.72 * (1 - p)) + ')');
          cg.addColorStop(0.55, 'rgba(56, 189, 248, ' + (0.38 * (1 - p)) + ')');
          cg.addColorStop(1, 'rgba(14, 165, 233, 0.05)');
        } else {
          cg.addColorStop(0, 'rgba(255, 255, 255, ' + (0.94 * (1 - p)) + ')');
          cg.addColorStop(0.55, 'rgba(125, 211, 252, ' + (0.48 * (1 - p)) + ')');
          cg.addColorStop(1, 'rgba(14, 165, 233, 0.08)');
        }
        ctx.fillStyle = cg;
        ctx.fill();

        ctx.strokeStyle = 'rgba(255, 255, 255, ' + (0.85 * (1 - p)) + ')';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.restore();
      }

      function drawDroplets(dt) {
        if (dt <= 0) return;
        for (var i = 0; i < droplets.length; i++) {
          var d = droplets[i];
          var lt = dt - d.delay;
          if (lt <= 0) continue;
          var x = d.x0 + d.vx * lt * (1 - 0.14 * lt);
          var y = d.y0 + d.vy * lt + 0.5 * d.gravity * lt * lt;
          if (y > waterY + 12) continue;

          var vx = d.vx * (1 - 0.25 * lt);
          var vy = d.vy + d.gravity * lt;
          var speed = Math.hypot(vx, vy);
          var angle = Math.atan2(vy, vx);
          var stretch = Math.min(2.15, 1 + speed / 420);
          var fade = Math.max(0, 1 - lt / 0.92);
          var r = d.r * (0.75 + 0.25 * fade);

          ctx.save();
          ctx.translate(x, y);
          ctx.rotate(angle);
          ctx.scale(stretch, 1 / Math.sqrt(stretch));

          var dg = ctx.createRadialGradient(-r * 0.3, -r * 0.3, r * 0.1, 0, 0, r);
          if (dark) {
            dg.addColorStop(0, 'rgba(255, 255, 255, ' + (0.95 * d.alpha * fade) + ')');
            dg.addColorStop(0.55, 'rgba(125, 211, 252, ' + (0.62 * d.alpha * fade) + ')');
            dg.addColorStop(1, 'rgba(14, 165, 233, ' + (0.18 * d.alpha * fade) + ')');
          } else {
            dg.addColorStop(0, 'rgba(255, 255, 255, ' + (0.98 * d.alpha * fade) + ')');
            dg.addColorStop(0.55, 'rgba(147, 224, 255, ' + (0.75 * d.alpha * fade) + ')');
            dg.addColorStop(1, 'rgba(14, 165, 233, ' + (0.32 * d.alpha * fade) + ')');
          }
          ctx.beginPath();
          ctx.arc(0, 0, r, 0, Math.PI * 2);
          ctx.fillStyle = dg;
          ctx.fill();

          // 锐利玻璃水滴高光点
          ctx.beginPath();
          ctx.arc(-r * 0.28, -r * 0.28, r * 0.32, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255, 255, 255, ' + (0.95 * fade) + ')';
          ctx.fill();
          ctx.restore();
        }
      }

      function drawBubbles(dt) {
        if (dt <= 0.06) return;
        for (var i = 0; i < bubbles.length; i++) {
          var b = bubbles[i];
          var bt = dt - b.delay;
          if (bt <= 0 || bt > 0.9) continue;
          var y = b.y0 + b.vy * bt;
          if (y < waterY + 2) continue;
          var x = b.x + Math.sin(bt * 9 + b.wobble) * 3.5;
          var alpha = Math.sin((bt / 0.9) * Math.PI) * 0.65;
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, b.r, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(255, 255, 255, ' + alpha + ')';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(x - b.r * 0.3, y - b.r * 0.3, b.r * 0.28, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255, 255, 255, ' + (alpha * 1.2) + ')';
          ctx.fill();
          ctx.restore();
        }
      }

      function drawGlassOrb(x, y, r, scaleX, scaleY, submergedFrac) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(scaleX, scaleY);

        // 外部晶透投影
        ctx.save();
        ctx.shadowColor = dark ? 'rgba(14, 165, 233, 0.45)' : 'rgba(7, 95, 140, 0.28)';
        ctx.shadowBlur = 28;
        ctx.shadowOffsetY = 10;
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fillStyle = dark ? 'rgba(15, 38, 60, 0.85)' : 'rgba(255, 255, 255, 0.9)';
        ctx.fill();
        ctx.restore();

        // 裁剪出球体内部图标（略微放大营造玻璃球凸透镜折射感）
        ctx.save();
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.93, 0, Math.PI * 2);
        ctx.clip();

        if (iconImg.complete && iconImg.naturalWidth > 0) {
          var imgSize = r * 1.94;
          ctx.drawImage(iconImg, -imgSize / 2, -imgSize / 2, imgSize, imgSize);
        } else {
          var fg = ctx.createLinearGradient(-r, -r, r, r);
          fg.addColorStop(0, '#38bdf8');
          fg.addColorStop(1, '#0284c7');
          ctx.fillStyle = fg;
          ctx.fillRect(-r, -r, r * 2, r * 2);
        }

        // 玻璃内部环境折射层（底部焦散亮光）
        var caustic = ctx.createRadialGradient(r * 0.18, r * 0.52, 2, r * 0.1, r * 0.4, r * 0.95);
        caustic.addColorStop(0, 'rgba(186, 240, 255, 0.58)');
        caustic.addColorStop(0.55, 'rgba(56, 189, 248, 0.12)');
        caustic.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = caustic;
        ctx.fillRect(-r, -r, r * 2, r * 2);

        // 玻璃球球面暗角（Fresnel 立体球感）
        var rimShade = ctx.createRadialGradient(-r * 0.22, -r * 0.22, r * 0.45, 0, 0, r);
        rimShade.addColorStop(0, 'rgba(255, 255, 255, 0)');
        rimShade.addColorStop(0.74, 'rgba(7, 89, 133, 0.08)');
        rimShade.addColorStop(1, 'rgba(4, 52, 82, 0.34)');
        ctx.fillStyle = rimShade;
        ctx.fillRect(-r, -r, r * 2, r * 2);

        // 入水时的水下清透青蓝折射罩层
        if (submergedFrac > 0.01) {
          ctx.fillStyle = 'rgba(56, 189, 248, ' + (submergedFrac * 0.24) + ')';
          ctx.fillRect(-r, -r, r * 2, r * 2);
        }
        ctx.restore();

        // 玻璃外圈高亮边缘（Fresnel Specular Rim）
        var ringGrad = ctx.createLinearGradient(-r, -r, r, r);
        ringGrad.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
        ringGrad.addColorStop(0.35, 'rgba(224, 247, 255, 0.65)');
        ringGrad.addColorStop(0.7, 'rgba(56, 189, 248, 0.45)');
        ringGrad.addColorStop(1, 'rgba(255, 255, 255, 0.85)');
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.strokeStyle = ringGrad;
        ctx.lineWidth = 2.6;
        ctx.stroke();

        // 主曲面镜面高光（左上方新月玻璃反光）
        ctx.save();
        ctx.rotate(-0.56);
        var spec = ctx.createLinearGradient(0, -r * 0.88, 0, -r * 0.25);
        spec.addColorStop(0, 'rgba(255, 255, 255, 0.94)');
        spec.addColorStop(0.65, 'rgba(255, 255, 255, 0.36)');
        spec.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.beginPath();
        ctx.ellipse(0, -r * 0.56, r * 0.46, r * 0.22, 0, 0, Math.PI * 2);
        ctx.fillStyle = spec;
        ctx.fill();
        ctx.restore();

        // 次级小反光点
        ctx.beginPath();
        ctx.arc(r * 0.42, r * 0.46, r * 0.09, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
        ctx.fill();

        ctx.restore();
      }

      function frame(now) {
        if (!running) return;
        var t = (now - t0) / 1000;
        var dt = t - IMPACT_T;

        ctx.clearRect(0, 0, W, H);
        drawBackground(t);

        // 先画水面后半波纹与水下气泡
        drawRipples(dt);
        drawBubbles(dt);

        // 计算玻璃球实时位置与形变
        var orbY, scaleX = 1, scaleY = 1, submerged = 0;
        if (t < IMPACT_T) {
          // 真实自由落体加速度 y = y0 + 0.5*g*t^2
          var u = t / IMPACT_T;
          orbY = startY + dropDist * u * u;
          // 轻微高速运动拉伸（极克制，保留坚硬玻璃球质感）
          scaleY = 1 + 0.04 * u * u;
          scaleX = 1 / Math.sqrt(scaleY);
        } else {
          // 入水阻尼浮力回弹：先沉入水下约 0.58*orbR，再优雅浮起并定格于水面上方微浮处
          var settleY = waterY - orbR * 0.52;
          var plunge = orbR * 1.05 * Math.exp(-5.4 * dt) * Math.sin(dt * 8.2 + 0.25);
          // 从入水点平滑过渡到悬浮点
          var easeSettle = 1 - Math.exp(-4.2 * dt);
          var impactY = waterY - orbR * 0.12;
          orbY = impactY + (settleY - impactY) * easeSettle + plunge;
          submerged = Math.max(0, Math.min(1, (orbY + orbR * 0.4 - waterY) / (orbR * 1.1)));
          // 触水瞬间微小微震
          var impactRing = Math.exp(-14 * dt) * Math.sin(dt * 32) * 0.03;
          scaleX = 1 + impactRing;
          scaleY = 1 - impactRing;
        }

        // 绘制水冠后半与玻璃球（若球部分沉入水下，叠加水面折射遮罩）
        drawGlassOrb(cx, orbY, orbR, scaleX, scaleY, submerged);

        // 若球体有部分浸入水线以下，叠加水线前景折射光带
        if (dt >= 0 && orbY + orbR > waterY) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, waterY, W, H - waterY);
          ctx.clip();
          var waterVeil = ctx.createLinearGradient(0, waterY, 0, waterY + orbR * 1.6);
          if (dark) {
            waterVeil.addColorStop(0, 'rgba(56, 189, 248, 0.28)');
            waterVeil.addColorStop(0.5, 'rgba(11, 34, 56, 0.35)');
            waterVeil.addColorStop(1, 'rgba(6, 19, 33, 0.52)');
          } else {
            waterVeil.addColorStop(0, 'rgba(255, 255, 255, 0.42)');
            waterVeil.addColorStop(0.35, 'rgba(186, 235, 255, 0.36)');
            waterVeil.addColorStop(1, 'rgba(204, 238, 255, 0.18)');
          }
          ctx.fillStyle = waterVeil;
          ctx.fillRect(cx - orbR * 1.4, waterY, orbR * 2.8, orbR * 1.8);

          // 球体入水处的明亮水弯月面（Meniscus Highlight）
          var mAlpha = Math.max(0, 1 - dt * 1.5);
          if (mAlpha > 0.02) {
            ctx.beginPath();
            ctx.ellipse(cx, waterY + 1, orbR * (0.95 + dt * 0.4), orbR * 0.18, 0, 0, Math.PI);
            ctx.strokeStyle = 'rgba(255, 255, 255, ' + (0.9 * mAlpha) + ')';
            ctx.lineWidth = 2.4;
            ctx.stroke();
          }
          ctx.restore();
        }

        // 前景水冠 + 飞溅水珠
        drawCrown(dt);
        drawDroplets(dt);

        if (dt > 0.22 && !copyShown && copyEl) {
          copyShown = true;
          copyEl.classList.add('is-visible');
        }

        if (t >= TOTAL_T) {
          finish();
          return;
        }
        rafId = requestAnimationFrame(frame);
      }

      rafId = requestAnimationFrame(frame);
    }

    return { play: play, finish: finish };
  }

  global.SplashController = createSplash;
})(window);
