"use client";

import { useCallback, useEffect, useMemo, type RefObject } from "react";
import { useAppearance } from "@/components/settings/appearance";
import { resolveVisualThemePalette, type RenderedMode, type VisualThemePalette } from "@/src/core";

export function useDemoThemeSync(
	iframeRef: RefObject<HTMLIFrameElement | null>,
	resetKey?: number,
	ready = true,
): {
	resolvedMode: RenderedMode;
	palette: VisualThemePalette;
	syncThemeToIframe: () => void;
} {
	const { resolvedMode, colors } = useAppearance();
	const palette = useMemo(() => resolveVisualThemePalette(resolvedMode, colors), [resolvedMode, colors]);

	const syncThemeToIframe = useCallback(() => {
		try {
			iframeRef.current?.contentWindow?.postMessage(
				{ type: "demo-theme", mode: resolvedMode, palette },
				"*",
			);
		} catch {
			/* ignore */
		}
	}, [iframeRef, resolvedMode, palette]);

	useEffect(() => {
		if (ready) syncThemeToIframe();
	}, [syncThemeToIframe, resetKey, ready]);

	return { resolvedMode, palette, syncThemeToIframe };
}
