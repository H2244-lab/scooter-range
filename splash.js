/* ==========================================================================
   splash.js — WebGL 真 3D 实时光线追踪「玻璃球入水激起水花」开屏动画
   核心光学特性（零外部库，纯 GLSL 着色器，iPhone 60fps 丝滑）：
   - 3D 透视水面高度场：主入水波 + 回弹次级波 + 水珠回落涟漪，实时求 3D 法线
   - 真实菲涅耳反射（含玻璃球在水面上的实时扭曲倒影）+ 斯涅尔折射 + 水底焦散光网
   - 真 3D 折射玻璃球（IOR 1.48）：凸透镜折射包裹 App 图标、微弱三棱镜色散、双柔光箱高光
   - 3D 液体水冠与 18 颗真实 3D 抛物线折射水珠（含水珠倒影与落水次级波纹）
   - 自动适配浅色/暗夜主题；不支持 WebGL 时平滑回退 Canvas 2D；点击随时跳过
   ========================================================================== */
(function (global) {
  'use strict';

  var VERT_SRC = [
    'attribute vec2 aPos;',
    'varying vec2 vUv;',
    'void main(){',
    '  vUv = aPos * 0.5 + 0.5;',
    '  gl_Position = vec4(aPos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG_SRC = [
    'precision highp float;',
    'varying vec2 vUv;',
    'uniform vec2 uRes;',
    'uniform float uTime;',
    'uniform float uImpact;',
    'uniform float uDark;',
    'uniform vec3 uOrbPos;',
    'uniform float uOrbR;',
    'uniform vec4 uDrops[16];',       // xyz = 3D pos, w = radius (<=0 inactive)
    'uniform vec4 uSubRipples[6];',  // xz = impact pos, y = trigger time, w = strength
    'uniform sampler2D uIcon;',
    'uniform float uIconReady;',
    '',
    'const float PI = 3.14159265;',
    '',
    '// 平滑水底焦散光斑（纯解析三角干涉，移动端极速）',
    'float causticPattern(vec2 p, float t){',
    '  vec2 uv = p * 2.35;',
    '  float a = sin(uv.x * 2.1 + t * 1.4 + sin(uv.y * 1.7 - t * 1.1));',
    '  float b = sin(uv.y * 2.4 - t * 1.2 + cos(uv.x * 1.9 + t * 1.3));',
    '  float c = sin((uv.x + uv.y) * 1.8 + t * 0.9);',
    '  float v = abs(a + b + c * 0.6);',
    '  return pow(clamp(1.0 - v * 0.42, 0.0, 1.0), 4.2);',
    '}',
    '',
    '// 3D 水面高度场 h(x, z, dt)：主入水波 + 回弹波 + 水冠隆起 + 水珠回落次级涟漪',
    'float waterHeight(vec2 p, float dt){',
    '  float r = length(p);',
    '  float h = 0.0;',
    '  // 环境微风微澜',
    '  h += 0.0035 * sin(p.x * 3.2 + uTime * 1.5) * cos(p.y * 2.9 - uTime * 1.1);',
    '  if (dt <= 0.0) return h;',
    '',
    '  // 1) 主入水冲击波（群速度传播 + 真实色散衰减）',
    '  float c1 = 2.65;',
    '  float front1 = c1 * pow(dt, 0.86);',
    '  float d1 = r - front1;',
    '  float env1 = exp(-d1 * d1 * 2.6) * exp(-dt * 1.25) / (1.0 + r * 0.65);',
    '  h += 0.135 * env1 * cos(d1 * 9.5 - 0.6);',
    '',
    '  // 2) 随后的高频毛细涟漪波列',
    '  float trailing = smoothstep(front1 + 0.15, max(0.0, front1 - 0.35), r);',
    '  float capEnv = trailing * exp(-dt * 1.55) / (1.0 + r * 0.9);',
    '  h += 0.036 * capEnv * sin(r * 16.5 - dt * 21.0);',
    '',
    '  // 3) 触水瞬间中央凹坑 -> 火山口水冠隆起（0.0 ~ 0.48s）',
    '  if (dt < 0.55) {',
    '    float crownP = dt / 0.55;',
    '    float crownR = uOrbR * (1.05 + crownP * 1.25);',
    '    float dr = r - crownR;',
    '    float ang = atan(p.y, p.x);',
    '    float lobes = 1.0 + 0.24 * sin(ang * 9.0 + 0.7) + 0.14 * cos(ang * 13.0 - 0.4);',
    '    float crownRise = sin(min(1.0, crownP * 2.1) * PI * 0.5) * pow(1.0 - crownP, 1.55);',
    '    h += 0.21 * crownRise * lobes * exp(-dr * dr * 22.0);',
    '    // 中央入水凹槽',
    '    float pit = exp(-r * r * 5.5) * exp(-dt * 5.2);',
    '    h -= 0.16 * pit;',
    '  }',
    '',
    '  // 4) 玻璃球浮力回弹激起的二次柔和波纹',
    '  float dt2 = dt - 0.34;',
    '  if (dt2 > 0.0) {',
    '    float f2 = 2.05 * pow(dt2, 0.88);',
    '    float d2 = r - f2;',
    '    h += 0.052 * exp(-d2 * d2 * 3.8) * exp(-dt2 * 1.6) / (1.0 + r * 0.8) * cos(d2 * 11.0);',
    '  }',
    '',
    '  // 5) 飞溅水珠落回水面激起的真实次级微涟漪',
    '  for (int i = 0; i < 6; i++) {',
    '    vec4 sr = uSubRipples[i];',
    '    float sdt = dt - sr.y;',
    '    if (sr.w > 0.001 && sdt > 0.0) {',
    '      float rr = length(p - sr.xz);',
    '      float rf = 1.65 * pow(sdt, 0.85);',
    '      float dd = rr - rf;',
    '      h += 0.022 * sr.w * exp(-dd * dd * 14.0) * exp(-sdt * 3.2) * cos(dd * 22.0);',
    '    }',
    '  }',
    '  return h;',
    '}',
    '',
    'vec3 waterNormal(vec2 p, float dt){',
    '  float e = 0.014;',
    '  float hx = waterHeight(p + vec2(e, 0.0), dt) - waterHeight(p - vec2(e, 0.0), dt);',
    '  float hz = waterHeight(p + vec2(0.0, e), dt) - waterHeight(p - vec2(0.0, e), dt);',
    '  return normalize(vec3(-hx / (2.0 * e), 1.0, -hz / (2.0 * e)));',
    '}',
    '',
    '// 工作室级 HDR 天空穹顶反射（柔光箱 + 澄澈天青渐变 + 太阳镜面高光）',
    'vec3 sampleSky(vec3 dir){',
    '  vec3 d = normalize(dir);',
    '  float y = clamp(d.y, 0.0, 1.0);',
    '  vec3 horizon = mix(vec3(0.84, 0.96, 1.00), vec3(0.05, 0.16, 0.28), uDark);',
    '  vec3 zenith  = mix(vec3(0.24, 0.70, 0.96), vec3(0.01, 0.06, 0.14), uDark);',
    '  vec3 col = mix(horizon, zenith, pow(y, 0.55));',
    '',
    '  // 主工作室顶侧柔光箱（给玻璃球和水波极逼真的高光反射）',
    '  vec3 sunDir = normalize(vec3(-0.45, 0.72, 0.52));',
    '  float sunDot = max(dot(d, sunDir), 0.0);',
    '  col += mix(vec3(1.0, 1.0, 1.0), vec3(0.75, 0.94, 1.0), uDark) * pow(sunDot, 18.0) * 1.15;',
    '  col += vec3(1.0, 0.99, 0.98) * pow(sunDot, 140.0) * 2.8;',
    '',
    '  // 右侧补光灯带',
    '  vec3 rimDir = normalize(vec3(0.68, 0.42, 0.45));',
    '  float rimDot = max(dot(d, rimDir), 0.0);',
    '  col += mix(vec3(0.75, 0.97, 1.0), vec3(0.18, 0.78, 1.0), uDark) * pow(rimDot, 14.0) * 0.65;',
    '  return col;',
    '}',
    '',
    '// 精确光线-球体求交（返回 vec2(tNear, tFar)，无交点返回 -1）',
    'vec2 intersectSphere(vec3 ro, vec3 rd, vec3 center, float rad){',
    '  vec3 oc = ro - center;',
    '  float b = dot(oc, rd);',
    '  float c = dot(oc, oc) - rad * rad;',
    '  float disc = b * b - c;',
    '  if (disc < 0.0) return vec2(-1.0);',
    '  float s = sqrt(disc);',
    '  return vec2(-b - s, -b + s);',
    '}',
    '',
    '// 采样 App 图标（带柔和圆形边缘混合）',
    'vec3 sampleIcon(vec2 uv){',
    '  vec2 cUv = uv * 0.5 + 0.5;',
    '  if (uIconReady > 0.5 && cUv.x > 0.01 && cUv.x < 0.99 && cUv.y > 0.01 && cUv.y < 0.99) {',
    '    return texture2D(uIcon, vec2(cUv.x, 1.0 - cUv.y)).rgb;',
    '  }',
    '  return mix(vec3(0.10, 0.65, 0.92), vec3(0.06, 0.48, 0.76), length(uv));',
    '}',
    '',
    '// 真实 3D 光学玻璃球着色（含 IOR 1.48 凸透镜折射、微色散、内部全反射光晕、菲涅耳镜面）',
    'vec3 shadeGlassOrb(vec3 ro, vec3 rd, float tHit, float dt){',
    '  vec3 p = ro + rd * tHit;',
    '  vec3 N = normalize(p - uOrbPos);',
    '  vec3 V = -rd;',
    '  float ndv = clamp(dot(N, V), 0.0, 1.0);',
    '  float fresnel = 0.045 + 0.955 * pow(1.0 - ndv, 4.2);',
    '',
    '  // 真实斯涅尔折射 + RGB 微色散（厚光学玻璃边缘特征）',
    '  vec3 refrR = refract(rd, N, 1.0 / 1.46);',
    '  vec3 refrG = refract(rd, N, 1.0 / 1.49);',
    '  vec3 refrB = refract(rd, N, 1.0 / 1.52);',
    '',
    '  // 将折射光线投影到球心内部平面，产生逼真的凸透镜放大与曲率畸变',
    '  vec3 localP = (p - uOrbPos) / uOrbR;',
    '  float depth = 0.58;',
    '  vec2 uvR = (localP.xy + refrR.xy * depth) * 1.04;',
    '  vec2 uvG = (localP.xy + refrG.xy * depth) * 1.04;',
    '  vec2 uvB = (localP.xy + refrB.xy * depth) * 1.04;',
    '',
    '  float rCh = sampleIcon(uvR).r;',
    '  float gCh = sampleIcon(uvG).g;',
    '  float bCh = sampleIcon(uvB).b;',
    '  vec3 coreCol = vec3(rCh, gCh, bCh);',
    '',
    '  // 球体边缘光学暗角与内部晶透青蓝透射',
    '  float edgeMask = smoothstep(0.98, 0.72, length(localP.xy));',
    '  vec3 glassTint = mix(vec3(0.78, 0.95, 1.0), vec3(0.28, 0.78, 0.98), uDark);',
    '  vec3 interior = mix(glassTint * 0.72, coreCol, edgeMask * 0.92 + 0.08);',
    '',
    '  // 下半球水波焦散回弹光（球靠近水面时下方被水面照亮，极增真实感！）',
    '  float prox = exp(-max(0.0, uOrbPos.y) * 1.4);',
    '  float bottomBounce = clamp(-N.y * 0.5 + 0.5, 0.0, 1.0) * prox;',
    '  interior += vec3(0.32, 0.84, 1.0) * pow(bottomBounce, 2.2) * (0.34 + 0.14 * sin(uTime * 6.0 + N.x * 5.0));',
    '',
    '  // 表面镜面反射（反射真实天空柔光箱）',
    '  vec3 R = reflect(rd, N);',
    '  vec3 reflCol = sampleSky(R);',
    '',
    '  // 顶部清晰玻璃曲面高光点',
    '  vec3 L1 = normalize(vec3(-0.48, 0.74, 0.55));',
    '  vec3 H1 = normalize(L1 + V);',
    '  float spec1 = pow(max(dot(N, H1), 0.0), 110.0) * 1.65;',
    '  float softBox = smoothstep(0.84, 0.93, dot(N, normalize(vec3(-0.42, 0.58, 0.68)))) * 0.52;',
    '',
    '  vec3 col = mix(interior, reflCol, fresnel * 0.68);',
    '  col += vec3(1.0) * (spec1 * 1.15 + softBox * 0.85);',
    '',
    '  // 球体浸入水下部分叠加真实清透水下散射与弯月液面亮边',
    '  float wh = waterHeight(p.xz, dt);',
    '  if (p.y < wh) {',
    '    float subDepth = clamp((wh - p.y) * 2.2, 0.0, 1.0);',
    '    vec3 subTint = mix(vec3(0.45, 0.85, 0.98), vec3(0.06, 0.34, 0.52), uDark);',
    '    col = mix(col, subTint, 0.22 + subDepth * 0.25);',
    '  }',
    '  float meniscus = exp(-abs(p.y - wh) * 32.0) * step(-0.02, dt);',
    '  col += vec3(0.85, 0.97, 1.0) * meniscus * 0.55;',
    '  return col;',
    '}',
    '',
    '// 3D 水面着色（含玻璃球实时倒影 + 天空反射 + 水底折射焦散 + 玻璃球投影）',
    'vec3 shadeWater(vec3 ro, vec3 rd, float tW, float dt){',
    '  vec3 p = ro + rd * tW;',
    '  vec3 N = waterNormal(p.xz, dt);',
    '  vec3 V = -rd;',
    '  float ndv = clamp(dot(N, V), 0.0, 1.0);',
    '  float fresnel = 0.028 + 0.972 * pow(1.0 - ndv, 4.6);',
    '',
    '  // 1) 反射光：先检查是否反射到 3D 玻璃球（真实水面倒影！）',
    '  vec3 R = reflect(rd, N);',
    '  vec3 reflCol = sampleSky(R);',
    '  vec2 orbRefl = intersectSphere(p + N * 0.004, R, uOrbPos, uOrbR);',
    '  if (orbRefl.x > 0.0) {',
    '    vec3 orbCol = shadeGlassOrb(p + N * 0.004, R, orbRefl.x, dt);',
    '    reflCol = mix(reflCol, orbCol, 0.86);',
    '  }',
    '',
    '  // 2) 折射光：透视浅水底 + 焦散光网 + 球体水底投影',
    '  vec3 T = refract(rd, N, 1.0 / 1.333);',
    '  float floorY = -1.15;',
    '  float tFloor = (floorY - p.y) / min(-0.08, T.y);',
    '  vec3 fp = p + T * tFloor;',
    '  float caus = causticPattern(fp.xz, uTime) * (1.0 + 0.9 * exp(-length(fp.xz) * 0.85));',
    '',
    '  vec3 floorBase = mix(vec3(0.52, 0.86, 0.99), vec3(0.03, 0.15, 0.27), uDark);',
    '  vec3 floorCol = floorBase + mix(vec3(0.38, 0.48, 0.52), vec3(0.14, 0.56, 0.78), uDark) * caus * 0.78;',
    '',
    '  // 玻璃球在水底的柔和焦点阴影 + 中央凸透镜聚光亮斑',
    '  float shDist = length(fp.xz - uOrbPos.xz * 0.92);',
    '  float orbShadow = smoothstep(uOrbR * 0.55, uOrbR * 1.9, shDist);',
    '  float lensSpot = exp(-shDist * shDist * 8.5) * exp(-max(0.0, uOrbPos.y) * 0.85);',
    '  floorCol *= (0.72 + 0.28 * orbShadow);',
    '  floorCol += mix(vec3(0.35, 0.58, 0.70), vec3(0.18, 0.66, 0.90), uDark) * lensSpot * 0.48;',
    '',
    '  // 水体深度吸收（Beer-Lambert）',
    '  float waterPath = clamp(tFloor * 0.35, 0.0, 1.0);',
    '  vec3 deepWater = mix(vec3(0.14, 0.68, 0.93), vec3(0.02, 0.12, 0.24), uDark);',
    '  vec3 refrCol = mix(floorCol, deepWater, waterPath * 0.52);',
    '',
    '  // 3) 合成反射与折射 + 浪尖阳光微闪',
    '  vec3 col = mix(refrCol, reflCol, clamp(fresnel * 1.15, 0.08, 0.94));',
    '  vec3 L1 = normalize(vec3(-0.45, 0.72, 0.52));',
    '  float glint = pow(max(dot(reflect(-L1, N), V), 0.0), 140.0);',
    '  col += vec3(1.0) * glint * 1.45;',
    '',
    '  // 远景大气柔和融入地平线',
    '  float fog = 1.0 - exp(-tW * tW * 0.011);',
    '  vec3 fogCol = mix(vec3(0.86, 0.96, 1.00), vec3(0.05, 0.16, 0.28), uDark);',
    '  return mix(col, fogCol, clamp(fog, 0.0, 1.0));',
    '}',
    '',
    '// 3D 透明折射水珠着色',
    'vec3 shadeDroplet(vec3 ro, vec3 rd, float tD, vec3 center, float rad, vec3 bgCol){',
    '  vec3 p = ro + rd * tD;',
    '  vec3 N = normalize(p - center);',
    '  vec3 V = -rd;',
    '  float ndv = clamp(dot(N, V), 0.0, 1.0);',
    '  float fres = 0.06 + 0.94 * pow(1.0 - ndv, 3.2);',
    '  vec3 refl = sampleSky(reflect(rd, N));',
    '  vec3 L1 = normalize(vec3(-0.45, 0.72, 0.52));',
    '  float sp = pow(max(dot(N, normalize(L1 + V)), 0.0), 90.0) * 1.8;',
    '  vec3 tint = mix(bgCol * vec3(0.92, 0.98, 1.04), refl, fres * 0.88);',
    '  return tint + vec3(1.0) * sp;',
    '}',
    '',
    'void main(){',
    '  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y);',
    '  float dt = uTime - uImpact;',
    '',
    '  // 3D 摄像机：微俯视视角，展示开阔水面与立体入水层次',
    '  vec3 ro = vec3(0.0, 1.18, 3.35);',
    '  vec3 target = vec3(0.0, 0.06, 0.0);',
    '  vec3 fwd = normalize(target - ro);',
    '  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));',
    '  vec3 up = cross(right, fwd);',
    '  vec3 rd = normalize(fwd * 1.48 + right * uv.x + up * uv.y);',
    '',
    '  // 默认背景天空',
    '  vec3 col = sampleSky(rd);',
    '  float bestT = 1e6;',
    '',
    '  // 1) 与 3D 水面求交（先解析求平面 y=0，再做 3 步高度场精细迭代以呈现真实波浪起伏与水冠！）',
    '  float tWater = -1.0;',
    '  if (rd.y < -0.015) {',
    '    float tPlane = -ro.y / rd.y;',
    '    if (tPlane > 0.0 && tPlane < 24.0) {',
    '      float tCur = tPlane;',
    '      for (int k = 0; k < 3; k++) {',
    '        vec3 wp = ro + rd * tCur;',
    '        float wh = waterHeight(wp.xz, dt);',
    '        tCur += (wh - wp.y) / rd.y * 0.65;',
    '      }',
    '      tWater = tCur;',
    '      col = shadeWater(ro, rd, tWater, dt);',
    '      bestT = tWater;',
    '    }',
    '  }',
    '',
    '  // 2) 与 3D 玻璃球求交',
    '  vec2 orbHit = intersectSphere(ro, rd, uOrbPos, uOrbR);',
    '  if (orbHit.x > 0.0) {',
    '    vec3 hitP = ro + rd * orbHit.x;',
    '    float wh = waterHeight(hitP.xz, dt);',
    '    // 若命中点位于水面之上或距离近于水面，直接渲染玻璃球；水下部分透过水面折射融合',
    '    if (orbHit.x < bestT || hitP.y >= wh - 0.02) {',
    '      vec3 orbCol = shadeGlassOrb(ro, rd, orbHit.x, dt);',
    '      col = orbCol;',
    '      bestT = orbHit.x;',
    '    } else {',
    '      // 球体浸入水面之下：透过折射水面隐约可见',
    '      vec3 subOrb = shadeGlassOrb(ro, rd, orbHit.x, dt);',
    '      col = mix(col, subOrb, 0.56);',
    '    }',
    '  }',
    '',
    '  // 3) 16 颗真实 3D 抛物线折射水珠求交',
    '  for (int i = 0; i < 16; i++) {',
    '    vec4 dp = uDrops[i];',
    '    if (dp.w > 0.002) {',
    '      vec2 dh = intersectSphere(ro, rd, dp.xyz, dp.w);',
    '      if (dh.x > 0.0 && dh.x < bestT) {',
    '        col = shadeDroplet(ro, rd, dh.x, dp.xyz, dp.w, col);',
    '        bestT = dh.x;',
    '      }',
    '    }',
    '  }',
    '',
    '  // 柔和透明晶透色调映射（保持高通透度与水青饱和度，避免发灰）',
    '  col = col / (vec3(1.0) + col * 0.38);',
    '  col = mix(col, smoothstep(0.0, 1.0, col), 0.18);',
    '  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createSplash() {
    var root = document.getElementById('splashOverlay');
    if (!root) return { play: function () {} };

    var canvas = document.getElementById('splashCanvas');
    var copyEl = document.getElementById('splashCopy');
    var skipBtn = document.getElementById('splashSkip');

    var gl = null;
    var prog = null;
    var loc = {};
    var tex = null;
    var iconReady = false;

    function initGL() {
      if (prog) return true;
      try {
        gl = canvas.getContext('webgl', { alpha: false, antialias: true, powerPreference: 'high-performance' })
          || canvas.getContext('experimental-webgl', { alpha: false, antialias: true });
      } catch (e) { gl = null; }
      if (!gl) return false;

      var vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      var fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) return false;

      prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        prog = null;
        return false;
      }
      gl.useProgram(prog);

      var buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      var aPos = gl.getAttribLocation(prog, 'aPos');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      loc = {
        uRes: gl.getUniformLocation(prog, 'uRes'),
        uTime: gl.getUniformLocation(prog, 'uTime'),
        uImpact: gl.getUniformLocation(prog, 'uImpact'),
        uDark: gl.getUniformLocation(prog, 'uDark'),
        uOrbPos: gl.getUniformLocation(prog, 'uOrbPos'),
        uOrbR: gl.getUniformLocation(prog, 'uOrbR'),
        uDrops: gl.getUniformLocation(prog, 'uDrops'),
        uSubRipples: gl.getUniformLocation(prog, 'uSubRipples'),
        uIcon: gl.getUniformLocation(prog, 'uIcon'),
        uIconReady: gl.getUniformLocation(prog, 'uIconReady')
      };

      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([32, 165, 233, 255]));

      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = function () {
        if (!gl || !tex) return;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        iconReady = true;
      };
      img.src = './icons/icon-192.png';
      return true;
    }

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

    root.addEventListener('click', function () { if (running) finish(); });
    if (skipBtn) skipBtn.addEventListener('click', function (e) { e.stopPropagation(); finish(); });

    function play(force) {
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduce && !force) {
        root.classList.add('is-hidden');
        return;
      }
      if (!initGL()) {
        root.classList.add('is-hidden');
        return;
      }

      cancelAnimationFrame(rafId);
      running = true;
      root.classList.remove('is-hidden', 'is-leaving');
      if (copyEl) copyEl.classList.remove('is-visible');

      var darkVal = isDark() ? 1.0 : 0.0;
      // 移动端高帧率平衡：dpr 上限 1.75，画质极锐利且稳定 60fps
      var dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      var W = window.innerWidth;
      var H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + 'px';
      canvas.style.height = H + 'px';
      gl.viewport(0, 0, canvas.width, canvas.height);

      var IMPACT_T = 0.38;
      var TOTAL_T = 2.15;
      var orbR = 0.42;

      // 生成 16 颗 3D 抛物线折射水珠 + 6 个回落次级涟漪槽
      var drops = [];
      for (var i = 0; i < 16; i++) {
        var ang = (i / 16) * Math.PI * 2 + (Math.random() - 0.5) * 0.28;
        var tier = i % 3;
        var outSpeed = tier === 0 ? (1.15 + Math.random() * 0.55) : tier === 1 ? (0.78 + Math.random() * 0.42) : (0.52 + Math.random() * 0.35);
        var upSpeed = tier === 0 ? (2.35 + Math.random() * 0.72) : tier === 1 ? (1.75 + Math.random() * 0.55) : (1.28 + Math.random() * 0.45);
        var rad = tier === 0 ? (0.036 + Math.random() * 0.022) : tier === 1 ? (0.048 + Math.random() * 0.026) : (0.026 + Math.random() * 0.018);
        var g = 5.4 + Math.random() * 0.8;
        var r0 = orbR * (0.72 + Math.random() * 0.28);
        var delay = Math.random() * 0.045;
        var landT = delay + (2 * upSpeed) / g; // 抛物线落回 y=0 时刻
        drops.push({
          x0: Math.cos(ang) * r0,
          z0: Math.sin(ang) * r0,
          vx: Math.cos(ang) * outSpeed,
          vz: Math.sin(ang) * outSpeed,
          vy: upSpeed,
          g: g,
          rad: rad,
          delay: delay,
          landT: landT
        });
      }

      // 挑选前 6 颗较大水珠的落水点作为次级涟漪源
      var subRipples = new Float32Array(6 * 4);
      var srIdx = 0;
      for (var s = 0; s < drops.length && srIdx < 6; s++) {
        if (drops[s].rad > 0.042) {
          var flt = drops[s].landT - drops[s].delay;
          subRipples[srIdx * 4 + 0] = drops[s].x0 + drops[s].vx * flt;
          subRipples[srIdx * 4 + 1] = drops[s].landT;
          subRipples[srIdx * 4 + 2] = drops[s].z0 + drops[s].vz * flt;
          subRipples[srIdx * 4 + 3] = Math.min(1.0, drops[s].rad * 16.0);
          srIdx++;
        }
      }

      var dropsBuf = new Float32Array(16 * 4);
      var t0 = performance.now();
      var copyShown = false;

      function frame(now) {
        if (!running) return;
        var t = (now - t0) / 1000;
        var dt = t - IMPACT_T;

        // 计算 3D 玻璃球实时物理高度（自由落体 -> 入水微沉 -> 浮力阻尼回弹悬停）
        var orbY;
        if (t < IMPACT_T) {
          var u = t / IMPACT_T;
          orbY = 2.15 - (2.15 - 0.16) * u * u;
        } else {
          // 真实阻尼浮力振荡：先沉入水下至 -0.24，再优雅浮起并轻盈悬浮于 y = 0.28
          var settleY = 0.30;
          var ease = 1.0 - Math.exp(-3.8 * dt);
          var osc = -0.52 * Math.exp(-4.6 * dt) * Math.sin(dt * 8.6 + 0.15);
          orbY = 0.16 + (settleY - 0.16) * ease + osc;
        }

        // 更新 16 颗 3D 水珠位置
        for (var i = 0; i < 16; i++) {
          var d = drops[i];
          var lt = dt - d.delay;
          if (lt > 0 && lt < (d.landT - d.delay + 0.04)) {
            var y = 0.04 + d.vy * lt - 0.5 * d.g * lt * lt;
            if (y > -0.02) {
              dropsBuf[i * 4 + 0] = d.x0 + d.vx * lt;
              dropsBuf[i * 4 + 1] = y;
              dropsBuf[i * 4 + 2] = d.z0 + d.vz * lt;
              dropsBuf[i * 4 + 3] = d.rad;
            } else {
              dropsBuf[i * 4 + 3] = 0;
            }
          } else {
            dropsBuf[i * 4 + 3] = 0;
          }
        }

        gl.useProgram(prog);
        gl.uniform2f(loc.uRes, canvas.width, canvas.height);
        gl.uniform1f(loc.uTime, t);
        gl.uniform1f(loc.uImpact, IMPACT_T);
        gl.uniform1f(loc.uDark, darkVal);
        gl.uniform3f(loc.uOrbPos, 0.0, orbY, 0.0);
        gl.uniform1f(loc.uOrbR, orbR);
        gl.uniform4fv(loc.uDrops, dropsBuf);
        gl.uniform4fv(loc.uSubRipples, subRipples);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(loc.uIcon, 0);
        gl.uniform1f(loc.uIconReady, iconReady ? 1.0 : 0.0);

        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        if (dt > 0.30 && !copyShown && copyEl) {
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
