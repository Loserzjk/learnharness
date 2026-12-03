/**
 * LH Visual Kit — lightweight, zero-dependency, offline-first UI & canvas/SVG
 * runtime injected on demand into interactive demos (`demo` tool).
 *
 * Pure browser-safe string constants so both `src/core` (client `DemoFrame`
 * assembly) and `src/visual-engine` (server-side manifest & headless verify)
 * can share the exact same kit without Node builtins.
 */

export const LH_VISUAL_KIT_CSS = `:root{
  --lh-bg:#ffffff;
  --lh-surface:#f8fafc;
  --lh-border:#cbd5e1;
  --lh-fg:#0f172a;
  --lh-muted:#475569;
  --lh-edge:#64748b;
  --lh-accent:#2563eb;
  --lh-accent-soft:#eff6ff;
  --lh-muted-soft:#f1f5f9;
  --lh-success:#16a34a;
  --lh-success-soft:#ecfdf5;
  --lh-warn:#d97706;
  --lh-warn-soft:#fffbeb;
  --lh-radius:10px;
  --lh-font-sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  --lh-font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
}
*,*::before,*::after{box-sizing:border-box;}
html,body{margin:0;padding:0;background:var(--lh-bg);color:var(--lh-fg);font-family:var(--lh-font-sans);line-height:1.45;}
.lh-shell{display:flex;flex-direction:column;gap:12px;width:100%;max-width:100%;padding:14px;background:var(--lh-bg);color:var(--lh-fg);}
.lh-header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px;}
.lh-title{font-size:15px;font-weight:600;color:var(--lh-fg);margin:0;}
.lh-subtitle{font-size:12px;color:var(--lh-muted);margin:0;}
.lh-stage{position:relative;width:100%;background:var(--lh-surface);border:1px solid var(--lh-border);border-radius:var(--lh-radius);overflow:hidden;}
.lh-stage canvas,.lh-stage svg{display:block;max-width:100%;}
.lh-controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;padding:10px 12px;background:var(--lh-surface);border:1px solid var(--lh-border);border-radius:var(--lh-radius);}
.lh-control{display:flex;flex-direction:column;gap:5px;min-width:0;}
.lh-control-row{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.lh-control-label{font-size:12px;font-weight:500;color:var(--lh-fg);}
.lh-control-value{font-size:12px;font-family:var(--lh-font-mono);color:var(--lh-accent);font-variant-numeric:tabular-nums;}
.lh-slider{width:100%;accent-color:var(--lh-accent);cursor:pointer;margin:0;}
.lh-toggle{display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;font-weight:500;color:var(--lh-fg);user-select:none;}
.lh-toggle input{accent-color:var(--lh-accent);width:15px;height:15px;margin:0;cursor:pointer;}
.lh-stepper{display:inline-flex;align-items:center;gap:6px;}
.lh-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:5px 10px;font-size:12px;font-weight:500;font-family:inherit;color:var(--lh-fg);background:var(--lh-bg);border:1px solid var(--lh-border);border-radius:7px;cursor:pointer;transition:background-color .15s,border-color .15s;}
.lh-btn:hover{background:var(--lh-muted-soft);border-color:var(--lh-edge);}
.lh-btn-primary{background:var(--lh-accent);color:#ffffff;border-color:var(--lh-accent);}
.lh-btn-primary:hover{opacity:.92;background:var(--lh-accent);}
.lh-legend{display:flex;flex-wrap:wrap;gap:6px;align-items:center;}
.lh-legend-item{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;font-size:12px;border-radius:999px;border:1px solid var(--lh-border);background:var(--lh-bg);color:var(--lh-fg);cursor:pointer;user-select:none;transition:opacity .15s,background-color .15s;}
.lh-legend-item[data-active="false"]{opacity:.45;}
.lh-legend-swatch{width:9px;height:9px;border-radius:999px;flex-shrink:0;}
.lh-readout{padding:8px 10px;border-radius:8px;background:var(--lh-accent-soft);color:var(--lh-fg);font-size:12px;font-family:var(--lh-font-mono);font-variant-numeric:tabular-nums;}
.lh-note{font-size:12px;color:var(--lh-muted);}
`;

export const LH_VISUAL_KIT_JS = `(function(global){
  "use strict";
  function el(tag, cls, text){
    var node = document.createElement(tag);
    if(cls) node.className = cls;
    if(text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function resolveParent(target){
    if(typeof target === "string") return document.querySelector(target) || document.body;
    return target || document.body;
  }
  function readCssVar(name, fallback){
    try{
      var v = getComputedStyle(document.documentElement).getPropertyValue(name);
      return v && v.trim() ? v.trim() : fallback;
    }catch(_e){ return fallback; }
  }
  function theme(){
    var mode = document.documentElement.dataset.lhTheme === "dark" ? "dark" : "light";
    return {
      mode: mode,
      palette: {
        bg: readCssVar("--lh-bg", mode === "dark" ? "#14161a" : "#ffffff"),
        surface: readCssVar("--lh-surface", mode === "dark" ? "#1e222a" : "#f8fafc"),
        border: readCssVar("--lh-border", mode === "dark" ? "#3b4252" : "#cbd5e1"),
        fg: readCssVar("--lh-fg", mode === "dark" ? "#e5e9f0" : "#0f172a"),
        muted: readCssVar("--lh-muted", mode === "dark" ? "#9aa5b5" : "#475569"),
        edge: readCssVar("--lh-edge", mode === "dark" ? "#94a3b8" : "#64748b"),
        accent: readCssVar("--lh-accent", mode === "dark" ? "#60a5fa" : "#2563eb"),
        accentSoft: readCssVar("--lh-accent-soft", mode === "dark" ? "#1e3a5f" : "#eff6ff"),
        mutedSoft: readCssVar("--lh-muted-soft", mode === "dark" ? "#262b35" : "#f1f5f9"),
        success: readCssVar("--lh-success", mode === "dark" ? "#4ade80" : "#16a34a"),
        warn: readCssVar("--lh-warn", mode === "dark" ? "#fbbf24" : "#d97706")
      }
    };
  }
  function onTheme(cb){
    if(typeof cb !== "function") return function(){};
    var handler = function(ev){
      var detail = ev && ev.detail ? ev.detail : theme();
      cb(detail);
    };
    window.addEventListener("lh:themechange", handler);
    cb(theme());
    return function(){ window.removeEventListener("lh:themechange", handler); };
  }
  function ready(){
    global.__LH_DEMO_READY__ = true;
    try{ window.dispatchEvent(new CustomEvent("lh:ready")); }catch(_e){}
    try{ if(window.parent && window.parent !== window) window.parent.postMessage({ type: "demo-ready" }, "*"); }catch(_e){}
  }
  function shell(target, opts){
    opts = opts || {};
    var host = resolveParent(target);
    var root = el("div", "lh-shell");
    if(opts.title || opts.subtitle){
      var hdr = el("div", "lh-header");
      if(opts.title) hdr.appendChild(el("h2", "lh-title", opts.title));
      if(opts.subtitle) hdr.appendChild(el("p", "lh-subtitle", opts.subtitle));
      root.appendChild(hdr);
    }
    var stage = el("div", "lh-stage");
    var controls = el("div", "lh-controls");
    var legendBox = el("div", "lh-legend");
    root.appendChild(stage);
    root.appendChild(controls);
    if(opts.withLegend) root.appendChild(legendBox);
    host.appendChild(root);
    return { root: root, stage: stage, controls: controls, legend: legendBox };
  }
  function slider(parent, opts){
    opts = opts || {};
    var box = el("label", "lh-control");
    var row = el("div", "lh-control-row");
    row.appendChild(el("span", "lh-control-label", opts.label || "Value"));
    var valEl = el("span", "lh-control-value");
    row.appendChild(valEl);
    var input = document.createElement("input");
    input.type = "range";
    input.className = "lh-slider";
    if(opts.min !== undefined) input.min = String(opts.min);
    if(opts.max !== undefined) input.max = String(opts.max);
    if(opts.step !== undefined) input.step = String(opts.step);
    var initial = opts.value !== undefined ? opts.value : (opts.min !== undefined ? opts.min : 0);
    input.value = String(initial);
    var format = typeof opts.format === "function"
      ? opts.format
      : function(v){ return opts.unit ? String(v) + " " + opts.unit : String(v); };
    function renderVal(v){ valEl.textContent = format(v); }
    renderVal(Number(input.value));
    input.addEventListener("input", function(){
      var num = Number(input.value);
      renderVal(num);
      if(typeof opts.onChange === "function") opts.onChange(num);
    });
    box.appendChild(row);
    box.appendChild(input);
    resolveParent(parent).appendChild(box);
    return {
      el: box,
      input: input,
      get value(){ return Number(input.value); },
      set value(v){ input.value = String(v); renderVal(Number(v)); }
    };
  }
  function toggle(parent, opts){
    opts = opts || {};
    var box = el("label", "lh-toggle");
    var input = document.createElement("input");
    input.type = "checkbox";
    input.checked = Boolean(opts.checked);
    input.addEventListener("change", function(){
      if(typeof opts.onChange === "function") opts.onChange(input.checked);
    });
    box.appendChild(input);
    box.appendChild(el("span", "", opts.label || "Toggle"));
    resolveParent(parent).appendChild(box);
    return {
      el: box,
      input: input,
      get checked(){ return input.checked; },
      set checked(v){ input.checked = Boolean(v); }
    };
  }
  function stepper(parent, opts){
    opts = opts || {};
    var box = el("div", "lh-control");
    if(opts.label) box.appendChild(el("span", "lh-control-label", opts.label));
    var row = el("div", "lh-stepper");
    var min = opts.min !== undefined ? opts.min : -Infinity;
    var max = opts.max !== undefined ? opts.max : Infinity;
    var step = opts.step !== undefined ? opts.step : 1;
    var val = opts.value !== undefined ? opts.value : 0;
    var dec = el("button", "lh-btn", "-");
    dec.type = "button";
    var inc = el("button", "lh-btn", "+");
    inc.type = "button";
    var read = el("span", "lh-control-value");
    var format = typeof opts.format === "function" ? opts.format : function(v){ return String(v); };
    function update(next){
      val = Math.min(max, Math.max(min, next));
      read.textContent = format(val);
      dec.disabled = val <= min;
      inc.disabled = val >= max;
      if(typeof opts.onChange === "function") opts.onChange(val);
    }
    read.textContent = format(val);
    dec.disabled = val <= min;
    inc.disabled = val >= max;
    dec.addEventListener("click", function(){ update(val - step); });
    inc.addEventListener("click", function(){ update(val + step); });
    row.appendChild(dec);
    row.appendChild(read);
    row.appendChild(inc);
    box.appendChild(row);
    resolveParent(parent).appendChild(box);
    return {
      el: box,
      get value(){ return val; },
      setValue: update
    };
  }
  function playPause(parent, opts){
    opts = opts || {};
    var playing = Boolean(opts.playing);
    var playLabel = opts.playLabel || "Play";
    var pauseLabel = opts.pauseLabel || "Pause";
    var btn = el("button", "lh-btn lh-btn-primary", playing ? pauseLabel : playLabel);
    btn.type = "button";
    var raf = 0;
    var last = 0;
    function loop(now){
      if(!playing) return;
      var dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      if(typeof opts.onTick === "function") opts.onTick(dt, now);
      raf = requestAnimationFrame(loop);
    }
    function setPlaying(next){
      playing = Boolean(next);
      btn.textContent = playing ? pauseLabel : playLabel;
      if(raf){ cancelAnimationFrame(raf); raf = 0; }
      last = 0;
      if(playing && typeof opts.onTick === "function") raf = requestAnimationFrame(loop);
      if(typeof opts.onToggle === "function") opts.onToggle(playing);
    }
    btn.addEventListener("click", function(){ setPlaying(!playing); });
    if(playing && typeof opts.onTick === "function") raf = requestAnimationFrame(loop);
    resolveParent(parent).appendChild(btn);
    return { el: btn, isPlaying: function(){ return playing; }, setPlaying: setPlaying };
  }
  function legend(parent, items, opts){
    opts = opts || {};
    var box = el("div", "lh-legend");
    var activeMap = {};
    (items || []).forEach(function(item){
      var id = item.id || item.label;
      var active = item.active !== false;
      activeMap[id] = active;
      var chip = el("button", "lh-legend-item");
      chip.type = "button";
      chip.dataset.active = String(active);
      var swatch = el("span", "lh-legend-swatch");
      swatch.style.background = item.color || "var(--lh-accent)";
      chip.appendChild(swatch);
      chip.appendChild(el("span", "", item.label || id));
      chip.addEventListener("click", function(){
        activeMap[id] = !activeMap[id];
        chip.dataset.active = String(activeMap[id]);
        if(typeof opts.onChange === "function") opts.onChange(Object.assign({}, activeMap), id, activeMap[id]);
      });
      box.appendChild(chip);
    });
    resolveParent(parent).appendChild(box);
    return { el: box, active: activeMap };
  }
  function coords(bounds, viewport){
    var xMin = bounds.xMin !== undefined ? bounds.xMin : -5;
    var xMax = bounds.xMax !== undefined ? bounds.xMax : 5;
    var yMin = bounds.yMin !== undefined ? bounds.yMin : -5;
    var yMax = bounds.yMax !== undefined ? bounds.yMax : 5;
    var pad = viewport.pad !== undefined ? viewport.pad : 24;
    var w = viewport.width || 400;
    var h = viewport.height || 300;
    var plotW = Math.max(1, w - pad * 2);
    var plotH = Math.max(1, h - pad * 2);
    var sx = plotW / Math.max(1e-9, xMax - xMin);
    var sy = plotH / Math.max(1e-9, yMax - yMin);
    return {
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
  function canvas(parent, opts){
    opts = opts || {};
    var host = resolveParent(parent);
    var c = document.createElement("canvas");
    var logicalW = opts.width || 600;
    var logicalH = opts.height || 340;
    c.style.width = "100%";
    c.style.height = "auto";
    c.style.aspectRatio = logicalW + " / " + logicalH;
    host.appendChild(c);
    var ctx = c.getContext("2d");
    function resize(){
      var rect = c.getBoundingClientRect();
      var w = rect.width > 0 ? rect.width : logicalW;
      var h = rect.height > 0 ? rect.height : Math.round(w * (logicalH / logicalW));
      var dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      if(ctx && typeof ctx.setTransform === "function") ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if(typeof opts.draw === "function" && ctx) opts.draw(ctx, w, h, dpr);
      return { width: w, height: h, dpr: dpr };
    }
    if(typeof ResizeObserver !== "undefined"){
      new ResizeObserver(resize).observe(c);
    }
    resize();
    return { el: c, ctx: ctx, resize: resize };
  }
  function svg(parent, opts){
    opts = opts || {};
    var w = opts.width || 600;
    var h = opts.height || 340;
    var node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    node.setAttribute("viewBox", opts.viewBox || ("0 0 " + w + " " + h));
    node.setAttribute("width", "100%");
    node.style.display = "block";
    node.style.height = "auto";
    resolveParent(parent).appendChild(node);
    return node;
  }
  var kit = {
    shell: shell,
    container: shell,
    slider: slider,
    toggle: toggle,
    stepper: stepper,
    playPause: playPause,
    legend: legend,
    canvas: canvas,
    svg: svg,
    coords: coords,
    theme: theme,
    onTheme: onTheme,
    ready: ready
  };
  global.LHVisualKit = kit;
  if(!global.LH) global.LH = kit;
})(typeof window !== "undefined" ? window : globalThis);
`;
