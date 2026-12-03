/**
 * LH Math Plot — standalone, zero-dependency, offline-first coordinate &
 * plotting primitives injected on demand when a demo declares `kits: ["math-plot"]`.
 *
 * Pure browser-safe string constant so both `src/core` (client `DemoFrame`
 * assembly) and `src/visual-engine` (kit manifest & headless verify) can share
 * the exact same runtime without Node builtins.
 */

export const LH_MATH_PLOT_JS = `(function(global){
  "use strict";
  function readCssVar(name, fallback){
    try{
      var v = getComputedStyle(document.documentElement).getPropertyValue(name);
      return v && v.trim() ? v.trim() : fallback;
    }catch(_e){ return fallback; }
  }
  function isDark(){
    return typeof document !== "undefined" && document.documentElement && document.documentElement.dataset.lhTheme === "dark";
  }
  function themeColor(varName, lightFallback, darkFallback){
    return readCssVar(varName, isDark() ? darkFallback : lightFallback);
  }
  function coords(bounds, viewport){
    bounds = bounds || {};
    viewport = viewport || {};
    var xMin = bounds.xMin !== undefined ? bounds.xMin : -5;
    var xMax = bounds.xMax !== undefined ? bounds.xMax : 5;
    var yMin = bounds.yMin !== undefined ? bounds.yMin : -5;
    var yMax = bounds.yMax !== undefined ? bounds.yMax : 5;
    var pad = viewport.pad !== undefined ? viewport.pad : 36;
    var w = viewport.width || 600;
    var h = viewport.height || 340;
    var plotW = Math.max(1, w - pad * 2);
    var plotH = Math.max(1, h - pad * 2);
    var sx = plotW / Math.max(1e-9, xMax - xMin);
    var sy = plotH / Math.max(1e-9, yMax - yMin);
    return {
      xMin: xMin,
      xMax: xMax,
      yMin: yMin,
      yMax: yMax,
      pad: pad,
      width: w,
      height: h,
      scaleX: sx,
      scaleY: sy,
      toScreen: function(x, y){
        return { x: pad + (x - xMin) * sx, y: h - pad - (y - yMin) * sy };
      },
      toWorld: function(px, py){
        return { x: xMin + (px - pad) / sx, y: yMin + (h - pad - py) / sy };
      }
    };
  }
  function setupHiDPICanvas(target, opts){
    opts = opts || {};
    var c = typeof target === "string" ? document.querySelector(target) : target;
    if(!c) throw new Error("LHMathPlot.setupHiDPICanvas: canvas element not found");
    var logicalW = opts.width || 600;
    var logicalH = opts.height || 340;
    var rect = typeof c.getBoundingClientRect === "function" ? c.getBoundingClientRect() : { width: 0, height: 0 };
    var w = rect.width > 0 ? rect.width : logicalW;
    var h = rect.height > 0 ? rect.height : Math.round(w * (logicalH / logicalW));
    var dpr = Math.min(3, Math.max(1, (typeof window !== "undefined" && window.devicePixelRatio) || 1));
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    var ctx = c.getContext("2d");
    if(ctx && typeof ctx.setTransform === "function") ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { canvas: c, ctx: ctx, width: w, height: h, dpr: dpr };
  }
  function niceStep(span, targetTicks){
    var raw = Math.abs(span) / Math.max(1, targetTicks || 6);
    if(!isFinite(raw) || raw <= 0) return 1;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var norm = raw / pow;
    var step = norm < 1.5 ? 1 : norm < 3.5 ? 2 : norm < 7.5 ? 5 : 10;
    return step * pow;
  }
  function fmtTick(v){
    if(Math.abs(v) < 1e-10) return "0";
    var rounded = Math.round(v * 1e6) / 1e6;
    return String(rounded);
  }
  function drawGrid(ctx, mapper, opts){
    opts = opts || {};
    var stepX = opts.stepX || niceStep(mapper.xMax - mapper.xMin, opts.ticksX || 8);
    var stepY = opts.stepY || niceStep(mapper.yMax - mapper.yMin, opts.ticksY || 6);
    ctx.save();
    ctx.strokeStyle = opts.color || themeColor("--lh-border", "#e2e8f0", "#2d3340");
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 1;
    var xStart = Math.ceil(mapper.xMin / stepX) * stepX;
    for(var x = xStart; x <= mapper.xMax + 1e-9; x += stepX){
      var p1 = mapper.toScreen(x, mapper.yMin);
      var p2 = mapper.toScreen(x, mapper.yMax);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }
    var yStart = Math.ceil(mapper.yMin / stepY) * stepY;
    for(var y = yStart; y <= mapper.yMax + 1e-9; y += stepY){
      var q1 = mapper.toScreen(mapper.xMin, y);
      var q2 = mapper.toScreen(mapper.xMax, y);
      ctx.beginPath();
      ctx.moveTo(q1.x, q1.y);
      ctx.lineTo(q2.x, q2.y);
      ctx.stroke();
    }
    ctx.restore();
  }
  function drawAxes(ctx, mapper, opts){
    opts = opts || {};
    var axisColor = opts.color || themeColor("--lh-edge", "#475569", "#94a3b8");
    var textColor = opts.textColor || themeColor("--lh-muted", "#475569", "#9aa5b5");
    var stepX = opts.stepX || niceStep(mapper.xMax - mapper.xMin, opts.ticksX || 8);
    var stepY = opts.stepY || niceStep(mapper.yMax - mapper.yMin, opts.ticksY || 6);
    var yAxisX = (mapper.xMin <= 0 && mapper.xMax >= 0) ? 0 : mapper.xMin;
    var xAxisY = (mapper.yMin <= 0 && mapper.yMax >= 0) ? 0 : mapper.yMin;
    ctx.save();
    ctx.strokeStyle = axisColor;
    ctx.fillStyle = textColor;
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 1.5;
    ctx.font = opts.font || "11px ui-monospace, SFMono-Regular, Menlo, monospace";

    var x0 = mapper.toScreen(mapper.xMin, xAxisY);
    var x1 = mapper.toScreen(mapper.xMax, xAxisY);
    ctx.beginPath();
    ctx.moveTo(x0.x, x0.y);
    ctx.lineTo(x1.x, x1.y);
    ctx.stroke();

    var y0 = mapper.toScreen(yAxisX, mapper.yMin);
    var y1 = mapper.toScreen(yAxisX, mapper.yMax);
    ctx.beginPath();
    ctx.moveTo(y0.x, y0.y);
    ctx.lineTo(y1.x, y1.y);
    ctx.stroke();

    if(opts.ticks !== false){
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      var xs = Math.ceil(mapper.xMin / stepX) * stepX;
      for(var x = xs; x <= mapper.xMax + 1e-9; x += stepX){
        if(Math.abs(x - yAxisX) < 1e-9 && mapper.xMin < 0 && mapper.xMax > 0) continue;
        var tx = mapper.toScreen(x, xAxisY);
        ctx.beginPath();
        ctx.moveTo(tx.x, tx.y - 3);
        ctx.lineTo(tx.x, tx.y + 3);
        ctx.stroke();
        ctx.fillText(fmtTick(x), tx.x, tx.y + 5);
      }
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      var ys = Math.ceil(mapper.yMin / stepY) * stepY;
      for(var y = ys; y <= mapper.yMax + 1e-9; y += stepY){
        if(Math.abs(y - xAxisY) < 1e-9 && mapper.yMin < 0 && mapper.yMax > 0) continue;
        var ty = mapper.toScreen(yAxisX, y);
        ctx.beginPath();
        ctx.moveTo(ty.x - 3, ty.y);
        ctx.lineTo(ty.x + 3, ty.y);
        ctx.stroke();
        ctx.fillText(fmtTick(y), ty.x - 6, ty.y);
      }
    }
    if(opts.xLabel){
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(String(opts.xLabel), x1.x, x1.y - 6);
    }
    if(opts.yLabel){
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillText(String(opts.yLabel), y1.x + 6, y1.y);
    }
    ctx.restore();
  }
  function drawCurve(ctx, mapper, fn, opts){
    opts = opts || {};
    var x0 = opts.xRange ? opts.xRange[0] : mapper.xMin;
    var x1 = opts.xRange ? opts.xRange[1] : mapper.xMax;
    var samples = Math.max(24, opts.samples || 240);
    ctx.save();
    ctx.strokeStyle = opts.color || themeColor("--lh-accent", "#2563eb", "#60a5fa");
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 2;
    if(opts.dashed) ctx.setLineDash(Array.isArray(opts.dashed) ? opts.dashed : [6, 4]);
    ctx.beginPath();
    var drawing = false;
    var prevY = null;
    var ySpan = Math.max(1e-6, mapper.yMax - mapper.yMin);
    for(var i = 0; i <= samples; i++){
      var x = x0 + ((x1 - x0) * i) / samples;
      var y = fn(x);
      if(typeof y !== "number" || !isFinite(y)){
        drawing = false;
        prevY = null;
        continue;
      }
      if(prevY !== null && Math.abs(y - prevY) > ySpan * 4){
        drawing = false;
      }
      var pt = mapper.toScreen(x, y);
      if(!drawing){
        ctx.moveTo(pt.x, pt.y);
        drawing = true;
      }else{
        ctx.lineTo(pt.x, pt.y);
      }
      prevY = y;
    }
    ctx.stroke();
    ctx.restore();
  }
  function drawParametric(ctx, mapper, xFn, yFn, tRange, opts){
    opts = opts || {};
    var t0 = tRange ? tRange[0] : 0;
    var t1 = tRange ? tRange[1] : Math.PI * 2;
    var samples = Math.max(24, opts.samples || 240);
    ctx.save();
    ctx.strokeStyle = opts.color || themeColor("--lh-accent", "#2563eb", "#60a5fa");
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 2;
    if(opts.dashed) ctx.setLineDash(Array.isArray(opts.dashed) ? opts.dashed : [6, 4]);
    ctx.beginPath();
    var drawing = false;
    for(var i = 0; i <= samples; i++){
      var t = t0 + ((t1 - t0) * i) / samples;
      var x = xFn(t);
      var y = yFn(t);
      if(typeof x !== "number" || typeof y !== "number" || !isFinite(x) || !isFinite(y)){
        drawing = false;
        continue;
      }
      var pt = mapper.toScreen(x, y);
      if(!drawing){
        ctx.moveTo(pt.x, pt.y);
        drawing = true;
      }else{
        ctx.lineTo(pt.x, pt.y);
      }
    }
    ctx.stroke();
    ctx.restore();
  }
  function shadeArea(ctx, mapper, fn, xRange, opts){
    opts = opts || {};
    var a = xRange ? xRange[0] : mapper.xMin;
    var b = xRange ? xRange[1] : mapper.xMax;
    var samples = Math.max(16, opts.samples || 120);
    var baseFn = typeof opts.baseline === "function" ? opts.baseline : function(){ return typeof opts.baseline === "number" ? opts.baseline : 0; };
    ctx.save();
    ctx.fillStyle = opts.color || themeColor("--lh-accent", "#2563eb", "#60a5fa");
    ctx.globalAlpha = opts.alpha !== undefined ? opts.alpha : 0.18;
    ctx.beginPath();
    for(var i = 0; i <= samples; i++){
      var x = a + ((b - a) * i) / samples;
      var y = fn(x);
      if(!isFinite(y)) y = baseFn(x);
      var pt = mapper.toScreen(x, y);
      if(i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    for(var j = samples; j >= 0; j--){
      var xb = a + ((b - a) * j) / samples;
      var yb = baseFn(xb);
      var pb = mapper.toScreen(xb, yb);
      ctx.lineTo(pb.x, pb.y);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  function drawPoint(ctx, mapper, x, y, opts){
    opts = opts || {};
    if(!isFinite(x) || !isFinite(y)) return;
    var pt = mapper.toScreen(x, y);
    var r = opts.radius !== undefined ? opts.radius : 4.5;
    var color = opts.color || themeColor("--lh-accent", "#2563eb", "#60a5fa");
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
    ctx.fill();
    if(opts.label){
      ctx.fillStyle = opts.textColor || themeColor("--lh-fg", "#0f172a", "#e5e9f0");
      ctx.font = opts.font || "12px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(String(opts.label), pt.x + r + 4, pt.y - 4);
    }
    ctx.restore();
  }
  function drawTangent(ctx, mapper, fn, x0, opts){
    opts = opts || {};
    var y0 = fn(x0);
    if(!isFinite(y0)) return;
    var h = 1e-4;
    var slope = opts.slope !== undefined ? opts.slope : (fn(x0 + h) - fn(x0 - h)) / (2 * h);
    if(!isFinite(slope)) return;
    var span = opts.span !== undefined ? opts.span : (mapper.xMax - mapper.xMin) * 0.25;
    var xa = x0 - span;
    var xb = x0 + span;
    var ya = y0 + slope * (xa - x0);
    var yb = y0 + slope * (xb - x0);
    var pa = mapper.toScreen(xa, ya);
    var pb = mapper.toScreen(xb, yb);
    var color = opts.color || themeColor("--lh-warn", "#d97706", "#fbbf24");
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 1.75;
    if(opts.dashed !== false) ctx.setLineDash(Array.isArray(opts.dashed) ? opts.dashed : [5, 4]);
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.stroke();
    ctx.restore();
    if(opts.point !== false){
      drawPoint(ctx, mapper, x0, y0, { color: color, label: opts.label });
    }
  }
  function drawVector(ctx, mapper, from, to, opts){
    opts = opts || {};
    var p1 = mapper.toScreen(from[0], from[1]);
    var p2 = mapper.toScreen(to[0], to[1]);
    var dx = p2.x - p1.x;
    var dy = p2.y - p1.y;
    var len = Math.hypot(dx, dy);
    if(len < 1e-3) return;
    var angle = Math.atan2(dy, dx);
    var head = opts.headLength !== undefined ? opts.headLength : 9;
    var color = opts.color || themeColor("--lh-success", "#16a34a", "#4ade80");
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = opts.lineWidth !== undefined ? opts.lineWidth : 2;
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(p2.x, p2.y);
    ctx.lineTo(p2.x - head * Math.cos(angle - Math.PI / 7), p2.y - head * Math.sin(angle - Math.PI / 7));
    ctx.lineTo(p2.x - head * Math.cos(angle + Math.PI / 7), p2.y - head * Math.sin(angle + Math.PI / 7));
    ctx.closePath();
    ctx.fill();
    if(opts.label){
      ctx.fillStyle = opts.textColor || themeColor("--lh-fg", "#0f172a", "#e5e9f0");
      ctx.font = opts.font || "12px ui-sans-serif, system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(String(opts.label), (p1.x + p2.x) / 2 + 6, (p1.y + p2.y) / 2 - 4);
    }
    ctx.restore();
  }
  var api = {
    coords: coords,
    setupHiDPICanvas: setupHiDPICanvas,
    niceStep: niceStep,
    drawGrid: drawGrid,
    drawAxes: drawAxes,
    drawCurve: drawCurve,
    drawParametric: drawParametric,
    drawTangent: drawTangent,
    drawVector: drawVector,
    drawPoint: drawPoint,
    shadeArea: shadeArea
  };
  global.LHMathPlot = api;
  if(!global.LH) global.LH = {};
  if(!global.LH.coords) global.LH.coords = coords;
  global.LH.mathPlot = api;
})(typeof window !== "undefined" ? window : globalThis);
`;
