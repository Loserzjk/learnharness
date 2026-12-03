"use client";

import { useSyncExternalStore } from "react";

export type FloatingOverlayId = "figure-stage" | "side-thread";

const BASE_Z = 60;
const FRONT_Z = 61;

let activeOverlay: FloatingOverlayId | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function bringFloatingOverlayToFront(id: FloatingOverlayId): void {
	if (activeOverlay === id) return;
	activeOverlay = id;
	for (const listener of listeners) listener();
}

export function useFloatingOverlayZIndex(id: FloatingOverlayId): number {
	const current = useSyncExternalStore(
		subscribe,
		() => activeOverlay,
		() => activeOverlay,
	);
	return current === id ? FRONT_Z : BASE_Z;
}
