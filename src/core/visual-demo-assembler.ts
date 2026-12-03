import { DEMO_KIT_IDS, type DemoKitId } from "./contracts/jobs.ts";
import { LH_VISUAL_KIT_CSS, LH_VISUAL_KIT_JS } from "./lh-visual-kit.ts";
import type { RenderedMode } from "./themes.ts";
import { resolveVisualThemePalette, type VisualThemePalette } from "./visual-theme.ts";

export const OFFLINE_SANDBOX_CSP =
	"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; connect-src 'none';";

export interface DemoKitPayload {
	js?: string;
	css?: string;
}

export interface AssembleDemoOptions {
	html: string;
	kits?: readonly DemoKitId[];
	kitBundles?: Partial<Record<DemoKitId, DemoKitPayload>>;
	initialTheme?: { mode: RenderedMode; palette: VisualThemePalette };
	includeCsp?: boolean;
}

/**
 * Bridge script auto-injected into every demo before </body>:
 * - ResizeObserver (measuring document.body + margins) -> postMessage {type:"demo-resize",height}
 * - window.onerror + unhandledrejection -> postMessage {type:"demo-error",message}
 * - host -> sandbox theme sync listener ({type:"demo-theme",mode,palette}) updating --lh-* vars
 */
export const DEMO_BRIDGE_SCRIPT = `<script>(function(){
var send=function(m){try{parent.postMessage(m,"*")}catch(e){}};
var post=function(){
var b=document.body;
if(!b){send({type:"demo-resize",height:document.documentElement.scrollHeight});return}
var h=Math.max(b.scrollHeight,b.getBoundingClientRect().height);
var cs=getComputedStyle(b);
h+=(parseFloat(cs.marginTop)||0)+(parseFloat(cs.marginBottom)||0);
send({type:"demo-resize",height:Math.ceil(h)})
};
if(typeof ResizeObserver!=="undefined"){new ResizeObserver(post).observe(document.documentElement)}
window.addEventListener("resize",post);
window.addEventListener("load",post);
window.addEventListener("error",function(e){send({type:"demo-error",message:e.message||String(e)})});
window.addEventListener("unhandledrejection",function(e){
var r=e&&e.reason;
send({type:"demo-error",message:r&&r.message?r.message:String(r||"Unhandled promise rejection")});
});
window.addEventListener("message",function(e){
var d=e&&e.data;
if(!d||typeof d!=="object"||d.type!=="demo-theme")return;
var mode=d.mode==="dark"?"dark":"light";
document.documentElement.dataset.lhTheme=mode;
var p=d.palette;
if(p&&typeof p==="object"){
var s=document.documentElement.style;
if(p.bg)s.setProperty("--lh-bg",p.bg);
if(p.surface)s.setProperty("--lh-surface",p.surface);
if(p.border)s.setProperty("--lh-border",p.border);
if(p.fg)s.setProperty("--lh-fg",p.fg);
if(p.muted)s.setProperty("--lh-muted",p.muted);
if(p.edge)s.setProperty("--lh-edge",p.edge);
if(p.accent)s.setProperty("--lh-accent",p.accent);
if(p.accentSoft)s.setProperty("--lh-accent-soft",p.accentSoft);
if(p.mutedSoft)s.setProperty("--lh-muted-soft",p.mutedSoft);
if(p.success)s.setProperty("--lh-success",p.success);
if(p.successSoft)s.setProperty("--lh-success-soft",p.successSoft);
if(p.warn)s.setProperty("--lh-warn",p.warn);
if(p.warnSoft)s.setProperty("--lh-warn-soft",p.warnSoft);
}
try{window.dispatchEvent(new CustomEvent("lh:themechange",{detail:{mode:mode,palette:p}}))}catch(_e){}
});
setTimeout(post,50);
setTimeout(post,400);
})();</script>`;

function escapeInlineScript(js: string): string {
	return js.replace(/<\/script/gi, "<\\/script");
}

function escapeInlineStyle(css: string): string {
	return css.replace(/<\/style/gi, "<\\/style");
}

const ORDERED_KITS: readonly DemoKitId[] = ["lh-visual-kit", "katex", "elk", "mermaid", "echarts", "math-plot"];

export function normalizeDemoKits(kits?: readonly string[]): DemoKitId[] {
	if (!kits || kits.length === 0) return [];
	const allowed = new Set<string>(DEMO_KIT_IDS);
	const requested = new Set(kits.filter((k): k is DemoKitId => allowed.has(k)));
	return ORDERED_KITS.filter((k) => requested.has(k));
}

function buildThemeStyleBlock(mode: RenderedMode, p: VisualThemePalette): string {
	const css = `:root{--lh-bg:${p.bg};--lh-surface:${p.surface};--lh-border:${p.border};--lh-fg:${p.fg};--lh-muted:${p.muted};--lh-edge:${p.edge};--lh-accent:${p.accent};--lh-accent-soft:${p.accentSoft};--lh-muted-soft:${p.mutedSoft};--lh-success:${p.success};--lh-success-soft:${p.successSoft};--lh-warn:${p.warn};--lh-warn-soft:${p.warnSoft};}`;
	return `<style data-lh-theme="1">${css}</style><script data-lh-theme-init="1">document.documentElement.dataset.lhTheme=${JSON.stringify(mode)};</script>`;
}

function buildKitHeadTags(kits: readonly DemoKitId[], kitBundles?: Partial<Record<DemoKitId, DemoKitPayload>>): string {
	const parts: string[] = [];
	for (const id of kits) {
		const payload =
			id === "lh-visual-kit"
				? {
						css: kitBundles?.["lh-visual-kit"]?.css ?? LH_VISUAL_KIT_CSS,
						js: kitBundles?.["lh-visual-kit"]?.js ?? LH_VISUAL_KIT_JS,
					}
				: kitBundles?.[id];
		if (!payload) continue;
		if (payload.css) {
			parts.push(`<style data-lh-kit="${id}">${escapeInlineStyle(payload.css)}</style>`);
		}
		if (payload.js) {
			parts.push(`<script data-lh-kit="${id}">${escapeInlineScript(payload.js)}</script>`);
		}
	}
	return parts.join("");
}

function injectIntoHead(html: string, headInjection: string): string {
	if (!headInjection) return html;
	if (/<head\b[^>]*>/i.test(html)) {
		return html.replace(/<head\b([^>]*)>/i, `<head$1>${headInjection}`);
	}
	if (/<html\b[^>]*>/i.test(html)) {
		return html.replace(/<html\b([^>]*)>/i, `<html$1><head>${headInjection}</head>`);
	}
	return `${headInjection}${html}`;
}

/**
 * Assemble a self-contained offline HTML document on demand for both iframe
 * `srcDoc` and standalone `.html` download, injecting only declared kits,
 * strict offline CSP, theme sync tokens, and the resize/error bridge.
 */
export function assembleDemoDocument(options: AssembleDemoOptions): string {
	const { html, kits, kitBundles, initialTheme, includeCsp = true } = options;
	const declaredKits = normalizeDemoKits(kits);
	const mode: RenderedMode = initialTheme?.mode ?? "light";
	const palette = initialTheme?.palette ?? resolveVisualThemePalette(mode);

	const cspTag = includeCsp
		? `<meta http-equiv="Content-Security-Policy" content="${OFFLINE_SANDBOX_CSP}">`
		: "";
	const themeBlock = buildThemeStyleBlock(mode, palette);
	const kitTags = buildKitHeadTags(declaredKits, kitBundles);
	const withHead = injectIntoHead(html, `${cspTag}${kitTags}${themeBlock}`);

	if (/<\/body>/i.test(withHead)) {
		return withHead.replace(/<\/body>/i, `${DEMO_BRIDGE_SCRIPT}</body>`);
	}
	return `${withHead}${DEMO_BRIDGE_SCRIPT}`;
}
