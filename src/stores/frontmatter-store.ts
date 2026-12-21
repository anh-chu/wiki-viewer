"use client";
import { create } from "zustand";

const STORAGE_KEY = "wiki-frontmatter-collapsed";

function loadInitial(): boolean {
	if (typeof window === "undefined") return false;
	return localStorage.getItem(STORAGE_KEY) === "1";
}

interface FrontmatterState {
	/** When true, a page opens with the frontmatter panel collapsed. Default: open. */
	collapsed: boolean;
	toggle: () => void;
}

export const useFrontmatterStore = create<FrontmatterState>((set, get) => ({
	collapsed: loadInitial(),
	toggle: () => {
		const next = !get().collapsed;
		if (typeof window !== "undefined") {
			if (next) localStorage.setItem(STORAGE_KEY, "1");
			else localStorage.removeItem(STORAGE_KEY);
		}
		set({ collapsed: next });
	},
}));
