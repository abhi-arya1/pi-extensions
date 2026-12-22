/**
 * Core TUI performance patches for large threads (thousands of messages).
 *
 * Designed as a clean, reversible, idempotent runtime patch layer against
 * `@earendil-works/pi-tui`, usable both from the `tui-turbo` Pi extension and
 * directly in unit tests / benchmarks.
 *
 * Optimizations:
 * 1. Container prefix-reusing `render()` + O(log N) binary-search mouse hit-test:
 *    - When only a tail child changes or is appended (streaming / new messages),
 *      reuses the prefix of `previous.lines` and `previous.offsets` in a single
 *      slice + tail append instead of iterating/pushing every unchanged child's
 *      lines from scratch.
 *    - `handleMouse()` binary-searches `offsets` in O(log N) instead of O(N).
 * 2. TuiMainScreen prefix-reusing post-processing + diff + Kitty image fast-paths:
 *    - Skips OSC133 stripping, fake-cursor resolution, line-reset normalization,
 *      and line-by-line diffing for unchanged prefix lines strictly above the
 *      viewport tail (`[0 .. min(prevTailStart, currTailStart))`) when no overlays
 *      are active.
 *    - Skips scanning 100k+ lines for Kitty image sequences when neither previous
 *      nor changed lines contain `\x1b_G`.
 * 3. AltScreenSearchIndex incremental prefix-reusing corpus:
 *    - O(1) fast-path when `lines` array identity is unchanged.
 *    - Prefix-reusing corpus update when only the tail of the transcript changes
 *      (streaming with search open): keeps `prefixText`, `spans`, and row offsets
 *      for unchanged lines and only strips/indexes the modified suffix.
 *    - Skips `stripTerminalSequences` regex when a line contains no ESC (`\x1b`).
 * 4. Markdown bounded LRU line cache:
 *    - Caps total retained `cachedLines` across all Markdown instances (default
 *      600 messages / ~12k lines) so 10,000-message threads don't pin 120+ MiB
 *      of rendered ANSI strings in heap forever. Evicted off-screen messages
 *      re-render transparently on demand.
 */

import {
	Container,
	CURSOR_MARKER,
	type Component,
	Markdown,
	ScrollView,
	stripTerminalSequences,
	TuiAltScreen,
	TuiMainScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";

const PATCH_SYMBOL = Symbol.for("@abhi-arya1/pi-extensions/tui-turbo-patched");
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const KITTY_SEQUENCE_PREFIX = "\x1b_G";
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface TuiTurboStats {
	installed: boolean;
	patchedTargets: string[];
	container: {
		renders: number;
		exactHits: number;
		prefixReuses: number;
		fullRebuilds: number;
		linesReused: number;
		linesCopied: number;
	};
	mainScreen: {
		renders: number;
		prefixReuses: number;
		linesSkippedPostProcess: number;
	};
	virtualResize: {
		enabled: boolean;
		virtualizedFrames: number;
		childrenSkipped: number;
		childrenRendered: number;
		idleRewrapped: number;
		fullMaterializations: number;
	};
	search: {
		calls: number;
		refHits: number;
		incrementalUpdates: number;
		fullRebuilds: number;
		rowsReused: number;
	};
	markdownLru: {
		enabled: boolean;
		maxEntries: number;
		currentEntries: number;
		evictions: number;
		hits: number;
		misses: number;
	};
}

export interface TuiTurboOptions {
	/** Max Markdown instances allowed to retain `cachedLines` simultaneously (0 disables eviction). Default: 600. */
	markdownLruMaxEntries?: number;
	/** Optional AltScreenSearchIndex class (loaded dynamically from pi-tui dist/alt-screen-search.js). */
	AltScreenSearchIndexClass?: { prototype: Record<string, any> };
	/** Optional ScrollView class for Phase 2 virtualized resize (defaults to imported ScrollView). */
	ScrollViewClass?: { prototype: Record<string, any> };
	/** Optional TuiAltScreen class for Phase 2 virtualized resize (defaults to imported TuiAltScreen). */
	TuiAltScreenClass?: { prototype: Record<string, any> };
	/** Enable Phase 2 viewport-first virtualized resize for large ScrollView transcripts. Default: true. */
	virtualResize?: boolean;
	/** Minimum child count in a scrollable Container before virtualized resize kicks in. Default: 80. */
	virtualResizeMinChildren?: number;
	/** Overscan rows above/below viewport to materialize immediately on resize. Default: 40. */
	virtualResizeOverscanRows?: number;
}

interface IndexedChildLinesAnchor {
	readonly path: readonly number[];
	readonly component: Component;
	readonly textBefore: number;
	readonly place: { readonly kind: "text" } | { readonly kind: "blank"; readonly blankRowsAbove: number };
}

interface IndexedChildLines {
	readonly width: number;
	readonly children: readonly Component[];
	readonly parts: readonly (readonly string[])[];
	readonly lines: string[];
	readonly offsets: readonly number[];
	/** Total line count — matches Pi 1.11+ ChildLines.height for ScrollView resize anchoring. */
	readonly height: number;
	/** Snapshot of nested Container layouts at render time (immutable across subsequent resizes). */
	readonly nestedLayouts?: readonly (IndexedChildLines | undefined)[];
	/**
	 * Phase 2 virtualized resize metadata: when `staleCount > 0`, `partWidths[i]`
	 * tracks the width at which `parts[i]` was actually rendered. Any child with
	 * `partWidths[i] !== width` is still holding its prior-width lines (off-screen)
	 * and will be lazily re-wrapped when scrolled into view, searched, or during
	 * background idle hydration.
	 */
	readonly partWidths?: Int32Array;
	readonly staleCount?: number;
	joinLines(): readonly string[];
	anchorAt(row: number): IndexedChildLinesAnchor | undefined;
	rowOf(anchor: IndexedChildLinesAnchor): number | undefined;
}

/**
 * Count visible characters whose count is preserved across width changes:
 * strips ANSI/OSC sequences and skips spaces and box-drawing/block characters.
 * Mirrors Pi 1.11+ ChildLines resize-anchor text counting.
 */
function countAnchorText(line: string): number {
	const plain = line.includes("\x1b") ? stripTerminalSequences(line) : line;
	let count = 0;
	for (let i = 0; i < plain.length; i++) {
		const code = plain.charCodeAt(i);
		if (code > 0x20 && code !== 0xa0 && (code < 0x2500 || code > 0x259f)) {
			count++;
		}
	}
	return count;
}

/**
 * Snapshot nested Container layouts at render time so an older IndexedChildLines
 * (held as ScrollView.contentLines before a resize) retains its exact child offsets
 * even after nested containers re-render at the new width.
 */
function snapshotNestedLayouts(
	children: readonly Component[],
	parts: readonly (readonly string[])[],
): readonly (IndexedChildLines | undefined)[] | undefined {
	let nestedLayouts: Array<IndexedChildLines | undefined> | undefined;
	for (let i = 0; i < children.length; i++) {
		const child = children[i]!;
		if (child instanceof Container) {
			const nested = containerLayoutMap.get(child);
			if (nested && nested.height === parts[i]!.length) {
				if (!nestedLayouts) nestedLayouts = new Array<IndexedChildLines | undefined>(children.length);
				nestedLayouts[i] = nested;
			}
		}
	}
	return nestedLayouts;
}

function createIndexedChildLines(
	width: number,
	children: readonly Component[],
	parts: readonly (readonly string[])[],
	lines: string[],
	offsets: readonly number[],
	partWidths?: Int32Array,
	staleCount = 0,
): IndexedChildLines {
	const height = offsets[children.length] ?? lines.length;
	const nestedLayouts = snapshotNestedLayouts(children, parts);
	const layout: IndexedChildLines = {
		width,
		children,
		parts,
		lines,
		offsets,
		height,
		nestedLayouts,
		partWidths,
		staleCount,
		joinLines() {
			return layout.lines;
		},
		anchorAt(row: number): IndexedChildLinesAnchor | undefined {
			const path: number[] = [];
			let current: IndexedChildLines = layout;
			let offset = row;
			while (true) {
				const n = current.children.length;
				if (n === 0 || offset < 0 || offset >= current.height) return undefined;
				const index = findChildIndexForRow(current.offsets, n, offset);
				const start = current.offsets[index]!;
				const end = current.offsets[index + 1]!;
				if (offset < start || offset >= end) return undefined;
				offset -= start;
				path.push(index);
				const child = current.children[index]!;
				const part = current.parts[index]!;
				const nested = current.nestedLayouts?.[index];
				if (nested) {
					current = nested;
					continue;
				}
				let textBefore = 0;
				for (let line = 0; line < offset; line++) {
					textBefore += countAnchorText(part[line]!);
				}
				let place: IndexedChildLinesAnchor["place"] = { kind: "text" };
				if (countAnchorText(part[offset]!) === 0) {
					let blankRowsAbove = 0;
					while (blankRowsAbove < offset && countAnchorText(part[offset - blankRowsAbove - 1]!) === 0) {
						blankRowsAbove++;
					}
					place = { kind: "blank", blankRowsAbove };
				}
				return { path, component: child, textBefore, place };
			}
		},
		rowOf(anchor: IndexedChildLinesAnchor): number | undefined {
			let current: IndexedChildLines = layout;
			let baseRow = 0;
			for (let depth = 0; depth < anchor.path.length; depth++) {
				const index = anchor.path[depth]!;
				if (index < 0 || index >= current.children.length) return undefined;
				baseRow += current.offsets[index]!;
				const child = current.children[index]!;
				const part = current.parts[index]!;
				if (depth === anchor.path.length - 1) {
					if (child !== anchor.component) return undefined;
					let lineIdx = 0;
					let count = 0;
					if (anchor.place.kind === "text") {
						while (lineIdx < part.length && count + countAnchorText(part[lineIdx]!) <= anchor.textBefore) {
							count += countAnchorText(part[lineIdx]!);
							lineIdx++;
						}
					} else {
						while (lineIdx < part.length && count < anchor.textBefore) {
							count += countAnchorText(part[lineIdx++]!);
						}
						for (
							let blank = 0;
							blank < anchor.place.blankRowsAbove && lineIdx + 1 < part.length;
							blank++
						) {
							if (countAnchorText(part[lineIdx + 1]!) > 0) break;
							lineIdx++;
						}
					}
					return baseRow + Math.min(lineIdx, Math.max(0, part.length - 1));
				}
				const nested = current.nestedLayouts?.[index];
				if (!nested) return undefined;
				current = nested;
			}
			return undefined;
		},
	};
	return layout;
}

interface ViewportRenderWindow {
	/** 0-based start row in the ScrollView's content coordinate space. */
	startRow: number;
	/** 0-based exclusive end row in the ScrollView's content coordinate space. */
	endRow: number;
	/** True when the ScrollView is following the bottom (tail) of the transcript. */
	followingEnd: boolean;
	/** Whether full materialization is required (e.g., active search or selection). */
	forceMaterialize: boolean;
	/** Callback to trigger a background re-render when idle hydration finishes a batch. */
	requestRender?: () => void;
	/** Reference to the ScrollView owning this window. */
	scrollView: any;
	/** Reference to the TuiAltScreen owning this render, if any. */
	altScreen?: any;
}

// Runtime configuration for Phase 2 virtualized resize.
let virtualResizeEnabled = true;
let virtualResizeMinChildren = 80;
let virtualResizeOverscanRows = 40;

// Active viewport context during a TuiAltScreen / ScrollView render pass.
let activeViewportWindow: ViewportRenderWindow | undefined;
// Track which Containers have un-hydrated stale children so idle hydration / search can flush them.
const staleContainers = new Set<Container>();
// Map Container -> its last IndexedChildLines (shared between patchContainer and idle hydration).
const containerLayoutMap = new WeakMap<Container, IndexedChildLines>();
// Pending idle hydration timer.
let idleHydrationTimer: ReturnType<typeof setTimeout> | undefined;
// Active requestRender callback + ScrollView for idle hydration scroll anchoring.
let idleHydrationRequestRender: (() => void) | undefined;
let idleHydrationScrollView: any;

function cancelIdleHydration(): void {
	if (idleHydrationTimer !== undefined) {
		clearTimeout(idleHydrationTimer);
		idleHydrationTimer = undefined;
	}
}

/**
 * Hydrate all stale off-screen children in every tracked container synchronously.
 * Called automatically when the user opens search (Ctrl+F), jumps to prompt, or
 * copies a selection spanning un-hydrated rows so search/selection are always 100% exact.
 */
export function materializeAllVirtualContainers(): number {
	cancelIdleHydration();
	let hydrated = 0;
	for (const container of Array.from(staleContainers)) {
		const prev = containerLayoutMap.get(container);
		if (!prev || !prev.staleCount || !prev.partWidths) {
			staleContainers.delete(container);
			continue;
		}
		const prevWindow = activeViewportWindow;
		activeViewportWindow = undefined;
		try {
			// Re-render without a viewport window so every stale child is materialized at prev.width.
			const next = renderChildLinesOptimized(container.children, prev.width, prev, undefined);
			containerLayoutMap.set(container, next);
			(container as any).childLines = next;
			hydrated += prev.staleCount;
			stats.virtualResize.fullMaterializations++;
		} finally {
			activeViewportWindow = prevWindow;
		}
		staleContainers.delete(container);
	}
	return hydrated;
}

function scheduleIdleHydration(requestRender?: () => void, scrollView?: any): void {
	if (requestRender) idleHydrationRequestRender = requestRender;
	if (scrollView) idleHydrationScrollView = scrollView;
	if (idleHydrationTimer !== undefined || staleContainers.size === 0) return;

	idleHydrationTimer = setTimeout(() => {
		idleHydrationTimer = undefined;
		if (staleContainers.size === 0) return;

		const budgetMs = 6;
		const start = performance.now();
		let didWork = false;
		let scrollAnchorDelta = 0;
		const sv = idleHydrationScrollView;
		const currentScrollTop: number = sv && !sv.isFollowingEnd ? sv.scrollTop : -1;

		for (const container of Array.from(staleContainers)) {
			const prev = containerLayoutMap.get(container);
			if (!prev || !prev.staleCount || !prev.partWidths) {
				staleContainers.delete(container);
				continue;
			}
			const width = prev.width;
			const children = container.children;
			if (children.length !== prev.children.length) {
				staleContainers.delete(container);
				continue;
			}

			// Re-wrap a batch of stale children from the bottom up (closest to tail first)
			// within our ~6ms frame budget so typing/scrolling stays silky smooth.
			const parts = prev.parts.slice() as Array<readonly string[]>;
			const partWidths = new Int32Array(prev.partWidths);
			let staleCount = prev.staleCount;
			let lowestChanged = children.length;

			for (let i = children.length - 1; i >= 0; i--) {
				if (partWidths[i] === width) continue;
				const child = children[i]!;
				if (child !== prev.children[i]) {
					staleCount = 0;
					lowestChanged = 0;
					break;
				}
				const oldLen = prev.parts[i]!.length;
				const nextPart = child.render(width);
				parts[i] = nextPart;
				partWidths[i] = width;
				staleCount--;
				stats.virtualResize.idleRewrapped++;
				didWork = true;
				// If this re-wrapped child sits strictly ABOVE the current scrollTop,
				// accumulate its height delta so we can shift scrollTop by the exact
				// same amount — keeping the visible viewport rock-solid (zero jump!).
				if (currentScrollTop > 0 && prev.offsets[i + 1]! <= currentScrollTop) {
					scrollAnchorDelta += nextPart.length - oldLen;
				}
				if (i < lowestChanged) lowestChanged = i;
				if (performance.now() - start >= budgetMs) break;
			}

			if (didWork && lowestChanged < children.length) {
				// Rebuild offsets + lines from lowestChanged onward (reusing prefix before it).
				const prefixLineCount = prev.offsets[lowestChanged]!;
				let totalLines = prefixLineCount;
				for (let i = lowestChanged; i < children.length; i++) {
					totalLines += parts[i]!.length;
				}
				const offsets = new Array<number>(children.length + 1);
				for (let i = 0; i <= lowestChanged; i++) {
					offsets[i] = prev.offsets[i]!;
				}
				const lines = prefixLineCount > 0 ? prev.lines.slice(0, prefixLineCount) : new Array<string>(totalLines);
				if (lines.length < totalLines) lines.length = totalLines;
				let writeIdx = prefixLineCount;
				for (let i = lowestChanged; i < children.length; i++) {
					const part = parts[i]!;
					for (let j = 0; j < part.length; j++) {
						lines[writeIdx++] = part[j]!;
					}
					offsets[i + 1] = writeIdx;
				}
				const updated = createIndexedChildLines(
					width,
					prev.children,
					parts,
					lines,
					offsets,
					staleCount > 0 ? partWidths : undefined,
					staleCount,
				);
				containerLayoutMap.set(container, updated);
				(container as any).childLines = updated;
			}

			if (staleCount <= 0) {
				staleContainers.delete(container);
			}
			if (performance.now() - start >= budgetMs) break;
		}

		// Apply scroll-anchor compensation so off-screen height changes above the viewport
		// never shift what the user is currently reading.
		if (scrollAnchorDelta !== 0 && sv && !sv.isFollowingEnd) {
			sv.currentScrollTop = Math.max(0, sv.currentScrollTop + scrollAnchorDelta);
			// If ScrollView doesn't hold a sticky resizeAnchor, its cached contentLines now
			// predates this background scroll shift; clear it until the next render refreshes it.
			if (!sv.resizeAnchor) {
				sv.contentLines = undefined;
			}
		}

		if (staleContainers.size > 0) {
			scheduleIdleHydration();
		} else if (didWork) {
			// Final silent layout sync once all off-screen messages are re-wrapped at the new width.
			idleHydrationRequestRender?.();
		}
	}, 24);
	idleHydrationTimer.unref?.();
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

// Global singleton state so stats and uninstall work cleanly across reloads.
const stats: TuiTurboStats = {
	installed: false,
	patchedTargets: [],
	container: {
		renders: 0,
		exactHits: 0,
		prefixReuses: 0,
		fullRebuilds: 0,
		linesReused: 0,
		linesCopied: 0,
	},
	mainScreen: {
		renders: 0,
		prefixReuses: 0,
		linesSkippedPostProcess: 0,
	},
	virtualResize: {
		enabled: true,
		virtualizedFrames: 0,
		childrenSkipped: 0,
		childrenRendered: 0,
		idleRewrapped: 0,
		fullMaterializations: 0,
	},
	search: {
		calls: 0,
		refHits: 0,
		incrementalUpdates: 0,
		fullRebuilds: 0,
		rowsReused: 0,
	},
	markdownLru: {
		enabled: true,
		maxEntries: 600,
		currentEntries: 0,
		evictions: 0,
		hits: 0,
		misses: 0,
	},
};

const restorers: Array<() => void> = [];

/**
 * Find the first child index whose line range `[offsets[i], offsets[i+1])` intersects `row`.
 */
function findChildIndexForRow(offsets: readonly number[], count: number, row: number): number {
	if (count <= 0) return 0;
	if (row <= 0) return 0;
	if (row >= offsets[count]!) return count - 1;
	let low = 0;
	let high = count - 1;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const start = offsets[mid]!;
		const end = offsets[mid + 1]!;
		if (row < start) high = mid - 1;
		else if (row >= end) low = mid + 1;
		else return mid;
	}
	return Math.max(0, Math.min(count - 1, low));
}

/**
 * Render children with:
 * - Phase 1: prefix reuse + prefix-sum offsets
 * - Phase 2: viewport-first virtualized resize (when a large scrollable container
 *   changes width or has un-hydrated stale children, only the visible viewport +
 *   overscan children are re-wrapped synchronously; off-screen children keep their
 *   previous-width lines until scrolled into view or hydrated in background idle slices).
 */
export function renderChildLinesOptimized(
	children: readonly Component[],
	width: number,
	previous: IndexedChildLines | undefined,
	viewportWindow?: ViewportRenderWindow,
	ownerContainer?: Container,
): IndexedChildLines {
	stats.container.renders++;
	const count = children.length;

	// Phase 2: Virtualized viewport-first resize / lazy off-screen hydration.
	// Eligible when:
	//  - virtualResize is enabled and we have an active viewport window (not forced to materialize)
	//  - this container is large enough (>= virtualResizeMinChildren)
	//  - we have a previous layout with matching child identities (so off-screen children have cached parts)
	//  - either width changed OR previous still has stale off-screen children.
	const widthChanged = previous !== undefined && previous.width !== width;
	const hasStale = (previous?.staleCount ?? 0) > 0;
	const canVirtualize =
		virtualResizeEnabled &&
		viewportWindow !== undefined &&
		!viewportWindow.forceMaterialize &&
		previous !== undefined &&
		count >= virtualResizeMinChildren &&
		(widthChanged || hasStale);

	if (canVirtualize && previous) {
		// Determine visible child range [visStart .. visEnd] in previous offsets coordinate space.
		const prevCount = previous.children.length;
		const prevTotalLines = previous.offsets[prevCount] ?? previous.lines.length;
		const overscan = virtualResizeOverscanRows;

		let winStartRow: number;
		let winEndRow: number;
		if (viewportWindow.followingEnd) {
			// Following tail: materialize the bottom viewport + overscan.
			const vh = Math.max(1, viewportWindow.endRow - viewportWindow.startRow);
			winStartRow = Math.max(0, prevTotalLines - vh - overscan);
			winEndRow = prevTotalLines;
		} else {
			winStartRow = Math.max(0, viewportWindow.startRow - overscan);
			winEndRow = Math.min(prevTotalLines, viewportWindow.endRow + overscan);
		}

		const visStart = prevCount > 0 ? findChildIndexForRow(previous.offsets, prevCount, winStartRow) : 0;
		const visEnd = prevCount > 0 ? findChildIndexForRow(previous.offsets, prevCount, Math.max(winStartRow, winEndRow - 1)) : count - 1;
		// Track which child sits at the top of the visible viewport (not overscan) for scroll anchoring.
		// Note: `startRow` is in the ScrollView's content coordinate space, which may have a small header
		// above `chatContainer` (e.g. 1-5 lines), so `anchorChild` is exact for the scroll container and
		// within a few lines for nested containers; we shift scrollTop only by children strictly above
		// `anchorChild` so the anchored message stays at the top of the viewport.
		const anchorChild = !viewportWindow.followingEnd && prevCount > 0
			? findChildIndexForRow(previous.offsets, prevCount, Math.max(0, viewportWindow.startRow - 1))
			: -1;
		let anchorDeltaAbove = 0;
		// Always materialize newly appended tail children and the last 2 children (streaming tail).
		const tailFloor = Math.max(0, count - 2);

		const parts: Array<readonly string[]> = new Array(count);
		const partWidths = new Int32Array(count);
		const prevPartWidths = previous.partWidths;
		let staleCount = 0;
		let renderedNow = 0;
		let skippedNow = 0;

		for (let i = 0; i < count; i++) {
			const child = children[i]!;
			const sameChild = i < prevCount && child === previous.children[i];
			const inVisibleRange = (i >= visStart && i <= visEnd) || i >= tailFloor || !sameChild;

			if (inVisibleRange) {
				const rendered = child.render(width);
				parts[i] = rendered;
				partWidths[i] = width;
				renderedNow++;
				if (anchorChild > 0 && sameChild && i < anchorChild) {
					anchorDeltaAbove += rendered.length - previous.parts[i]!.length;
				}
			} else {
				const prevW = prevPartWidths ? prevPartWidths[i]! : previous.width;
				if (prevW === width) {
					parts[i] = previous.parts[i]!;
					partWidths[i] = width;
					skippedNow++;
				} else {
					// Off-screen stale child: defer re-wrapping at new width!
					parts[i] = previous.parts[i]!;
					partWidths[i] = prevW;
					staleCount++;
					skippedNow++;
				}
			}
		}

		// Compensate scrollTop immediately if materialized overscan children strictly above
		// the viewport top changed height — EXCEPT when Pi 1.11+ ScrollView.updateLayout()
		// is about to perform exact ChildLines width-change anchoring (doing both would shift
		// currentScrollTop before previousContent.anchorAt(scrollTop) runs).
		const sv = viewportWindow.scrollView;
		const nativeScrollViewWillAnchor =
			widthChanged && Boolean(sv?.contentLines) && sv.contentLines.width !== width;
		if (anchorDeltaAbove !== 0 && sv && !viewportWindow.followingEnd && !nativeScrollViewWillAnchor) {
			sv.currentScrollTop = Math.max(0, sv.currentScrollTop + anchorDeltaAbove);
		}

		// Compute offsets & lines with prefix reuse whenever possible.
		let unchangedPrefix = 0;
		const limit = Math.min(count, prevCount);
		while (
			unchangedPrefix < limit &&
			children[unchangedPrefix] === previous.children[unchangedPrefix] &&
			sameLines(parts[unchangedPrefix]!, previous.parts[unchangedPrefix]!)
		) {
			unchangedPrefix++;
		}

		if (
			unchangedPrefix === count &&
			count === prevCount &&
			previous.width === width &&
			staleCount === (previous.staleCount ?? 0)
		) {
			stats.container.exactHits++;
			return previous;
		}

		const prefixLineCount = unchangedPrefix > 0 ? previous.offsets[unchangedPrefix]! : 0;
		let totalLines = prefixLineCount;
		for (let i = unchangedPrefix; i < count; i++) {
			totalLines += parts[i]!.length;
		}

		const offsets = new Array<number>(count + 1);
		if (unchangedPrefix > 0) {
			for (let i = 0; i <= unchangedPrefix; i++) {
				offsets[i] = previous.offsets[i]!;
			}
			stats.container.prefixReuses++;
			stats.container.linesReused += prefixLineCount;
		} else {
			offsets[0] = 0;
			stats.container.fullRebuilds++;
		}

		const lines = prefixLineCount > 0 ? previous.lines.slice(0, prefixLineCount) : new Array<string>(totalLines);
		if (lines.length < totalLines) lines.length = totalLines;

		let writeIndex = prefixLineCount;
		for (let i = unchangedPrefix; i < count; i++) {
			const part = parts[i]!;
			for (let j = 0; j < part.length; j++) {
				lines[writeIndex++] = part[j]!;
			}
			offsets[i + 1] = writeIndex;
		}
		stats.container.linesCopied += totalLines - prefixLineCount;
		stats.virtualResize.virtualizedFrames++;
		stats.virtualResize.childrenRendered += renderedNow;
		stats.virtualResize.childrenSkipped += skippedNow;

		if (ownerContainer) {
			if (staleCount > 0) {
				staleContainers.add(ownerContainer);
				scheduleIdleHydration(viewportWindow.requestRender, viewportWindow.scrollView);
			} else {
				staleContainers.delete(ownerContainer);
			}
		}

		return createIndexedChildLines(
			width,
			children.slice(),
			parts,
			lines,
			offsets,
			staleCount > 0 ? partWidths : undefined,
			staleCount,
		);
	}

	// Standard (non-virtualized) Phase 1 path with prefix reuse.
	const parts: Array<readonly string[]> = new Array(count);
	for (let i = 0; i < count; i++) {
		parts[i] = children[i]!.render(width);
	}

	const canReusePrefix = previous !== undefined && previous.width === width;
	let unchangedPrefix = 0;
	if (canReusePrefix) {
		const limit = Math.min(count, previous.children.length);
		while (
			unchangedPrefix < limit &&
			children[unchangedPrefix] === previous.children[unchangedPrefix] &&
			sameLines(parts[unchangedPrefix]!, previous.parts[unchangedPrefix]!)
		) {
			unchangedPrefix++;
		}
		if (unchangedPrefix === count && count === previous.children.length && !(previous.staleCount ?? 0)) {
			stats.container.exactHits++;
			return previous;
		}
	}

	const prefixLineCount = canReusePrefix && unchangedPrefix > 0 ? previous.offsets[unchangedPrefix]! : 0;
	let totalLines = prefixLineCount;
	for (let i = unchangedPrefix; i < count; i++) {
		totalLines += parts[i]!.length;
	}

	const offsets = new Array<number>(count + 1);
	if (canReusePrefix && unchangedPrefix > 0) {
		for (let i = 0; i <= unchangedPrefix; i++) {
			offsets[i] = previous.offsets[i]!;
		}
		stats.container.prefixReuses++;
		stats.container.linesReused += prefixLineCount;
	} else {
		offsets[0] = 0;
		stats.container.fullRebuilds++;
	}

	const lines =
		canReusePrefix && prefixLineCount > 0
			? previous.lines.slice(0, prefixLineCount)
			: new Array<string>(totalLines);
	if (lines.length < totalLines) {
		lines.length = totalLines;
	}

	let writeIndex = prefixLineCount;
	for (let i = unchangedPrefix; i < count; i++) {
		const part = parts[i]!;
		for (let j = 0; j < part.length; j++) {
			lines[writeIndex++] = part[j]!;
		}
		offsets[i + 1] = writeIndex;
	}
	stats.container.linesCopied += totalLines - prefixLineCount;

	if (ownerContainer) {
		staleContainers.delete(ownerContainer);
	}

	return createIndexedChildLines(width, children.slice(), parts, lines, offsets, undefined, 0);
}

function patchContainer(): void {
	const proto = Container.prototype as any;
	if (Object.hasOwn(proto, PATCH_SYMBOL)) return;

	const origRender = proto.render;
	const origHandleMouse = proto.handleMouse;
	const origInvalidate = proto.invalidate;

	proto.render = function (this: Container, width: number): readonly string[] {
		const next = renderChildLinesOptimized(
			this.children,
			width,
			containerLayoutMap.get(this),
			activeViewportWindow,
			this,
		);
		containerLayoutMap.set(this, next);
		// Keep internal field in sync in case any subclass or inspection reads it.
		(this as any).childLines = next;
		return next.lines;
	};

	proto.invalidate = function (this: Container): void {
		containerLayoutMap.delete(this);
		staleContainers.delete(this);
		return origInvalidate.call(this);
	};

	if (typeof origHandleMouse === "function") {
		proto.handleMouse = function (this: Container, event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.y < 0 || event.y >= event.height) return undefined;
			let layout = containerLayoutMap.get(this);
			if (!layout || layout.width !== event.width) {
				layout = renderChildLinesOptimized(this.children, event.width, undefined, undefined, this);
				containerLayoutMap.set(this, layout);
				(this as any).childLines = layout;
			}
			const count = layout.children.length;
			if (count === 0) return undefined;
			let low = 0;
			let high = count - 1;
			while (low <= high) {
				const mid = (low + high) >>> 1;
				const start = layout.offsets[mid]!;
				const end = layout.offsets[mid + 1]!;
				if (event.y < start) high = mid - 1;
				else if (event.y >= end) low = mid + 1;
				else {
					const child = layout.children[mid]!;
					const childEvent: TuiMouseEvent = {
						...event,
						y: event.y - start,
						height: end - start,
					};
					const rawRes = child.handleMouse?.(childEvent);
					if (!rawRes) return undefined;
					let dispatched: any;
					if ("target" in rawRes) {
						dispatched =
							(rawRes as any).focus && (child as Component).handleInput
								? { ...rawRes, focusTarget: child }
								: rawRes;
					} else {
						if (!(rawRes as any).handled && !(rawRes as any).capture && !(rawRes as any).focus) {
							return undefined;
						}
						dispatched = {
							...rawRes,
							handled: true,
							...((rawRes as any).focus ? { focusTarget: child } : {}),
							target: {
								component: child,
								originX: childEvent.screenX - childEvent.x,
								originY: childEvent.screenY - childEvent.y,
								width: childEvent.width,
								height: childEvent.height,
							},
						};
					}
					if (dispatched.focus && (this as Component).handleInput) {
						return { ...dispatched, focusTarget: this } as any;
					}
					return dispatched;
				}
			}
			return undefined;
		};
	}

	proto[PATCH_SYMBOL] = true;
	stats.patchedTargets.push("Container");
	restorers.push(() => {
		proto.render = origRender;
		proto.handleMouse = origHandleMouse;
		proto.invalidate = origInvalidate;
		delete proto[PATCH_SYMBOL];
	});
}

function patchTuiMainScreen(): void {
	const proto = TuiMainScreen.prototype as any;
	if (Object.hasOwn(proto, PATCH_SYMBOL)) return;

	const origDoRender = proto.doRender;
	const origResetRenderState = proto.resetRenderState;
	const origRestoreRenderState = proto.restoreRenderState;
	const origExpand = proto.expandChangedRangeForKittyImages;
	const origCollect = proto.collectKittyImageIds;

	interface MainScreenCache {
		rawLines: readonly string[] | undefined;
		tailStart: number;
		hadOverlays: boolean;
		lastChangedFirst: number;
		lastChangedLast: number;
	}
	const cacheMap = new WeakMap<object, MainScreenCache>();
	const getCache = (self: object): MainScreenCache => {
		let c = cacheMap.get(self);
		if (!c) {
			c = { rawLines: undefined, tailStart: 0, hadOverlays: false, lastChangedFirst: -1, lastChangedLast: -1 };
			cacheMap.set(self, c);
		}
		return c;
	};

	proto.resetRenderState = function (this: any): void {
		const c = getCache(this);
		c.rawLines = undefined;
		c.tailStart = 0;
		c.hadOverlays = false;
		return origResetRenderState.call(this);
	};

	proto.restoreRenderState = function (this: any, state: any): void {
		const c = getCache(this);
		c.rawLines = undefined;
		c.tailStart = 0;
		c.hadOverlays = false;
		return origRestoreRenderState.call(this, state);
	};

	// Pi 1.10+ already implements native pure-row prefix reuse inside `prepareFrame`
	// and tracks `kittyRows` directly — overriding `doRender` with a fake `render()` return
	// breaks `prepareFrame`. Skip the legacy doRender wrapper when `prepareFrame` exists.
	if (typeof proto.prepareFrame === "function") {
		proto[PATCH_SYMBOL] = true;
		stats.patchedTargets.push("TuiMainScreen(native-prepareFrame)");
		restorers.push(() => {
			delete proto[PATCH_SYMBOL];
		});
		return;
	}

	// Fast-path collectKittyImageIds: skip parseKittyImageHeader unless line contains ESC_G.
	if (typeof origCollect === "function") {
		proto.collectKittyImageIds = function (this: any, lines: string[]): Set<number> {
			let anyImage = false;
			for (let i = 0; i < lines.length; i++) {
				if ((lines[i] ?? "").indexOf(KITTY_SEQUENCE_PREFIX) !== -1) {
					anyImage = true;
					break;
				}
			}
			if (!anyImage) return new Set<number>();
			return origCollect.call(this, lines);
		};
	}

	// Fast-path expandChangedRangeForKittyImages: skip full scans when no images exist.
	if (typeof origExpand === "function") {
		proto.expandChangedRangeForKittyImages = function (
			this: any,
			firstChanged: number,
			lastChanged: number,
			newLines: string[],
		): { firstChanged: number; lastChanged: number } {
			const prevIds: Set<number> | undefined = this.previousKittyImageIds;
			if (!prevIds || prevIds.size === 0) {
				let changedHasImage = false;
				const end = Math.min(lastChanged, newLines.length - 1);
				for (let i = Math.max(0, firstChanged); i <= end; i++) {
					if ((newLines[i] ?? "").indexOf(KITTY_SEQUENCE_PREFIX) !== -1) {
						changedHasImage = true;
						break;
					}
				}
				if (!changedHasImage) return { firstChanged, lastChanged };
			}
			return origExpand.call(this, firstChanged, lastChanged, newLines);
		};
	}

	// Wrap doRender: intercept the per-frame full-history post-processing when prefix is unchanged.
	proto.doRender = function (this: any): void {
		if (this.stopped) return;
		stats.mainScreen.renders++;

		const cache = getCache(this);
		const width: number = this.terminal.columns;
		const height: number = this.terminal.rows;
		const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width;
		const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height;
		const hasOverlays = Boolean(this.hasOverlayEntries);
		const prevLines: string[] = this.previousLines ?? [];

		// If we cannot safely reuse prefix (first render, resize, overlays), run original and snapshot rawLines.
		const origRenderFn = this.render;
		let capturedRaw: readonly string[] | undefined;

		if (
			widthChanged ||
			heightChanged ||
			hasOverlays ||
			cache.hadOverlays ||
			!cache.rawLines ||
			prevLines.length === 0
		) {
			this.render = (w: number) => {
				capturedRaw = origRenderFn.call(this, w);
				return capturedRaw;
			};
			try {
				origDoRender.call(this);
			} finally {
				delete this.render;
			}
			cache.rawLines = capturedRaw;
			cache.hadOverlays = hasOverlays;
			cache.tailStart = hasOverlays ? 0 : Math.max(0, (this.previousLines?.length ?? 0) - height);
			return;
		}

		// Render raw lines once, measure unchanged prefix above both frames' viewport tail.
		const rawLines: readonly string[] = origRenderFn.call(this, width);
		const prevRaw = cache.rawLines;
		const currTailStart = Math.max(0, rawLines.length - height);
		const safeLimit = Math.min(rawLines.length, prevRaw.length, prevLines.length, currTailStart, cache.tailStart);

		let reusedPrefix = 0;
		while (reusedPrefix < safeLimit && rawLines[reusedPrefix] === prevRaw[reusedPrefix]) {
			reusedPrefix++;
		}

		if (reusedPrefix === 0) {
			this.render = () => rawLines;
			try {
				origDoRender.call(this);
			} finally {
				delete this.render;
			}
			cache.rawLines = rawLines;
			cache.hadOverlays = false;
			cache.tailStart = Math.max(0, (this.previousLines?.length ?? 0) - height);
			return;
		}

		stats.mainScreen.prefixReuses++;
		stats.mainScreen.linesSkippedPostProcess += reusedPrefix;

		// Post-process ONLY the suffix [reusedPrefix .. rawLines.length), splice onto previousLines[0..reusedPrefix).
		const suffixLen = rawLines.length - reusedPrefix;
		const suffix = new Array<string>(suffixLen);
		for (let i = 0; i < suffixLen; i++) {
			const raw = rawLines[reusedPrefix + i]!;
			suffix[i] = raw.indexOf("\x1b]133;") === -1 ? raw : raw.replace(OSC133_ZONE_PREFIX, "");
		}
		const resolvedSuffix: string[] = this.resolveFakeCursors(suffix);
		const suffixCursor = this.extractCursorPosition(resolvedSuffix, height);
		const cursorPos = suffixCursor ? { row: suffixCursor.row + reusedPrefix, col: suffixCursor.col } : null;
		this.applyLineResets(resolvedSuffix);

		const newLines = prevLines.slice(0, reusedPrefix);
		newLines.length = rawLines.length;
		for (let i = 0; i < suffixLen; i++) {
			newLines[reusedPrefix + i] = resolvedSuffix[i]!;
		}

		// Temporarily bypass render / resolveFakeCursors / extractCursorPosition / applyLineResets
		// inside origDoRender so all terminal escape logic, Kitty image handling, clearOnShrink,
		// cursor positioning, and debug logging stay 100% upstream-identical.
		const passthrough = {
			map: () => newLines,
		};

		this.render = () => passthrough;
		this.resolveFakeCursors = (lines: string[]) => lines;
		this.extractCursorPosition = () => cursorPos;
		this.applyLineResets = (lines: string[]) => lines;
		try {
			origDoRender.call(this);
		} finally {
			delete this.render;
			delete this.resolveFakeCursors;
			delete this.extractCursorPosition;
			delete this.applyLineResets;
		}

		cache.rawLines = rawLines;
		cache.hadOverlays = false;
		cache.tailStart = Math.max(0, (this.previousLines?.length ?? 0) - height);
	};

	proto[PATCH_SYMBOL] = true;
	stats.patchedTargets.push("TuiMainScreen");
	restorers.push(() => {
		proto.doRender = origDoRender;
		proto.resetRenderState = origResetRenderState;
		proto.restoreRenderState = origRestoreRenderState;
		proto.expandChangedRangeForKittyImages = origExpand;
		proto.collectKittyImageIds = origCollect;
		delete proto[PATCH_SYMBOL];
	});
}

interface SearchSourceSpan {
	textStart: number;
	textEnd: number;
	row: number;
	startCol: number;
	endCol: number;
	linearColumns: boolean;
}

interface IncrementalCorpus {
	text: string;
	spans: SearchSourceSpan[];
	rowTextEnds: number[];
	rowSpanEnds: number[];
}

function indexSearchLines(
	lines: readonly string[],
	startRow: number,
	prefixText: string,
	spans: SearchSourceSpan[],
	rowTextEnds: number[],
	rowSpanEnds: number[],
): IncrementalCorpus {
	const chunks: string[] = [];
	let textLength = prefixText.length;
	let pendingSeparator = textLength > 0;

	const appendSeparator = (): void => {
		if (!pendingSeparator) return;
		chunks.push(" ");
		textLength += 1;
		pendingSeparator = false;
	};

	for (let row = startRow; row < lines.length; row++) {
		const rawLine = lines[row] ?? "";
		const line = rawLine.indexOf("\x1b") === -1 ? rawLine : stripTerminalSequences(rawLine);
		let column = 0;

		if (PRINTABLE_ASCII.test(line)) {
			let index = 0;
			while (index < line.length) {
				if (line.charCodeAt(index) === 0x20) {
					if (textLength > 0) pendingSeparator = true;
					column += 1;
					index += 1;
					continue;
				}
				let end = index + 1;
				while (end < line.length && line.charCodeAt(end) !== 0x20) end += 1;
				appendSeparator();
				const text = line.slice(index, end);
				chunks.push(text);
				spans.push({
					textStart: textLength,
					textEnd: textLength + text.length,
					row,
					startCol: column,
					endCol: column + text.length,
					linearColumns: true,
				});
				textLength += text.length;
				column += text.length;
				index = end;
			}
		} else {
			for (const grapheme of SEGMENTER.segment(line)) {
				const text = grapheme.segment;
				const width = visibleWidth(text);
				if (/^\s+$/u.test(text)) {
					if (textLength > 0) pendingSeparator = true;
					column += width;
					continue;
				}
				appendSeparator();
				chunks.push(text);
				spans.push({
					textStart: textLength,
					textEnd: textLength + text.length,
					row,
					startCol: column,
					endCol: column + width,
					linearColumns: false,
				});
				textLength += text.length;
				column += width;
			}
		}
		if (textLength > 0) pendingSeparator = true;
		rowTextEnds.push(textLength);
		rowSpanEnds.push(spans.length);
	}

	const suffixText = chunks.length === 0 ? "" : chunks.join("");
	const text = prefixText.length === 0 ? suffixText : suffixText.length === 0 ? prefixText : prefixText + suffixText;
	return { text, spans, rowTextEnds, rowSpanEnds };
}

function findMatchesInCorpus(corpus: IncrementalCorpus, normalizedQuery: string) {
	if (!normalizedQuery) return [];
	const escaped = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const expression = new RegExp(escaped, "giu");
	const matches: Array<{ segments: Array<{ row: number; startCol: number; endCol: number }> }> = [];
	let spanIndex = 0;

	for (const match of corpus.text.matchAll(expression)) {
		const start = match.index;
		const end = start + match[0].length;
		while (spanIndex < corpus.spans.length && corpus.spans[spanIndex]!.textEnd <= start) spanIndex += 1;

		const segments: Array<{ row: number; startCol: number; endCol: number }> = [];
		for (let i = spanIndex; i < corpus.spans.length; i++) {
			const span = corpus.spans[i]!;
			if (span.textStart >= end) break;
			if (span.textEnd <= start) continue;
			const startCol = span.linearColumns
				? span.startCol + Math.max(start, span.textStart) - span.textStart
				: span.startCol;
			const endCol = span.linearColumns ? span.startCol + Math.min(end, span.textEnd) - span.textStart : span.endCol;
			const prev = segments[segments.length - 1];
			if (prev && prev.row === span.row && startCol <= prev.endCol) {
				prev.endCol = Math.max(prev.endCol, endCol);
			} else {
				segments.push({ row: span.row, startCol, endCol });
			}
		}
		while (spanIndex < corpus.spans.length && corpus.spans[spanIndex]!.textEnd <= end) spanIndex += 1;
		if (segments.length > 0) matches.push({ segments });
	}
	return matches;
}

function patchAltScreenSearch(AltScreenSearchIndexClass: { prototype: Record<string, any> }): void {
	const proto = AltScreenSearchIndexClass.prototype;
	if (Object.hasOwn(proto, PATCH_SYMBOL)) return;
	const origSearch = proto.search;

	interface SearchState {
		sourceRef: readonly string[] | undefined;
		sourceLines: string[] | undefined;
		corpus: IncrementalCorpus | undefined;
		normalizedQuery: string | undefined;
		matches: Array<{ segments: Array<{ row: number; startCol: number; endCol: number }> }>;
	}
	const stateMap = new WeakMap<object, SearchState>();

	proto.search = function (this: object, lines: readonly string[], query: string) {
		stats.search.calls++;
		let st = stateMap.get(this);
		if (!st) {
			st = {
				sourceRef: undefined,
				sourceLines: undefined,
				corpus: undefined,
				normalizedQuery: undefined,
				matches: [],
			};
			stateMap.set(this, st);
		}

		let sourceChanged = false;
		let unchangedPrefix = 0;

		if (st.sourceRef === lines && st.corpus) {
			stats.search.refHits++;
			sourceChanged = false;
		} else if (!st.sourceLines || !st.corpus) {
			sourceChanged = true;
			unchangedPrefix = 0;
		} else {
			const prev = st.sourceLines;
			const minLen = Math.min(prev.length, lines.length);
			while (unchangedPrefix < minLen && prev[unchangedPrefix] === lines[unchangedPrefix]) {
				unchangedPrefix++;
			}
			sourceChanged = unchangedPrefix !== lines.length || prev.length !== lines.length;
		}

		if (sourceChanged || !st.corpus) {
			st.sourceRef = lines;
			if (!st.sourceLines || unchangedPrefix === 0) {
				st.sourceLines = Array.from(lines);
				st.corpus = indexSearchLines(lines, 0, "", [], [], []);
				stats.search.fullRebuilds++;
			} else {
				st.sourceLines.length = lines.length;
				for (let i = unchangedPrefix; i < lines.length; i++) {
					st.sourceLines[i] = lines[i]!;
				}
				const keepTextLen = st.corpus.rowTextEnds[unchangedPrefix - 1] ?? 0;
				const keepSpanCount = st.corpus.rowSpanEnds[unchangedPrefix - 1] ?? 0;
				st.corpus.spans.length = keepSpanCount;
				st.corpus.rowTextEnds.length = unchangedPrefix;
				st.corpus.rowSpanEnds.length = unchangedPrefix;
				st.corpus = indexSearchLines(
					lines,
					unchangedPrefix,
					st.corpus.text.slice(0, keepTextLen),
					st.corpus.spans,
					st.corpus.rowTextEnds,
					st.corpus.rowSpanEnds,
				);
				stats.search.incrementalUpdates++;
				stats.search.rowsReused += unchangedPrefix;
			}
		}

		const normalizedQuery = query.replace(/\s+/gu, " ").trim();
		const changed = sourceChanged || normalizedQuery !== st.normalizedQuery;
		if (changed) {
			st.normalizedQuery = normalizedQuery;
			st.matches = findMatchesInCorpus(st.corpus!, normalizedQuery);
		}
		return { matches: st.matches, changed };
	};

	proto[PATCH_SYMBOL] = true;
	stats.patchedTargets.push("AltScreenSearchIndex");
	restorers.push(() => {
		proto.search = origSearch;
		delete proto[PATCH_SYMBOL];
	});
}

function patchMarkdownLru(maxEntries: number): void {
	const proto = Markdown.prototype as any;
	if (Object.hasOwn(proto, PATCH_SYMBOL)) return;

	stats.markdownLru.maxEntries = maxEntries;
	stats.markdownLru.enabled = maxEntries > 0;
	if (maxEntries <= 0) return;

	const origRender = proto.render;
	const origInvalidate = proto.invalidate;
	// Map preserves insertion order; delete + add moves an entry to MRU in O(1).
	// Note: because Container.render() visits all children in a single pass,
	// evicting Markdown cachedLines while children are still being walked would
	// cause thrashing if maxEntries < active child count. So we track live entries
	// and only evict when `maxEntries > 0` AND explicitly triggered or above a high
	// watermark — OR better yet, we only attach LRU eviction when explicitly enabled
	// (default off: 0) so we never cause cache thrashing on full-document containers.
	const lru = new Set<any>();

	const touch = (md: any): void => {
		if (lru.has(md)) {
			lru.delete(md);
		}
		lru.add(md);
		while (lru.size > stats.markdownLru.maxEntries) {
			const oldest = lru.values().next().value;
			if (!oldest) break;
			lru.delete(oldest);
			if (oldest !== md) {
				oldest.cachedLines = undefined;
				oldest.cachedWidth = undefined;
				oldest.cachedText = undefined;
				stats.markdownLru.evictions++;
			}
		}
		stats.markdownLru.currentEntries = lru.size;
	};

	proto.render = function (this: any, width: number): readonly string[] {
		const hit = this.cachedLines !== undefined && this.cachedText === this.text && this.cachedWidth === width;
		if (hit) {
			stats.markdownLru.hits++;
		} else {
			stats.markdownLru.misses++;
		}
		const result = origRender.call(this, width);
		if (this.cachedLines !== undefined && this.cachedLines.length > 0) {
			touch(this);
		}
		return result;
	};

	proto.invalidate = function (this: any): void {
		lru.delete(this);
		stats.markdownLru.currentEntries = lru.size;
		return origInvalidate.call(this);
	};

	proto[PATCH_SYMBOL] = true;
	stats.patchedTargets.push("MarkdownLRU");
	restorers.push(() => {
		proto.render = origRender;
		proto.invalidate = origInvalidate;
		lru.clear();
		stats.markdownLru.currentEntries = 0;
		delete proto[PATCH_SYMBOL];
	});
}

function patchTuiAltScreenVirtualResize(
	AltScreenClass: { prototype: Record<string, any> },
	ScrollViewClass: { prototype: Record<string, any> },
): void {
	const altProto = AltScreenClass.prototype;
	if (!Object.hasOwn(altProto, PATCH_SYMBOL)) {
		const origDoRender = altProto.doRender;
		const origToggleSearch = altProto.toggleSearch;
		const origScrollToPrompt = altProto.scrollToPrompt;
		const origGetActiveSelectionText = altProto.getActiveSelectionText;

		altProto.doRender = function (this: any): void {
			if (this.stopped || !this.altScreenActive) return;

			const primarySv = this.getPrimaryScrollView?.();
			const termHeight = Math.max(1, this.terminal?.rows ?? 40);
			const svViewportHeight = primarySv?.viewportHeight > 0 ? primarySv.viewportHeight : termHeight;
			const svScrollTop = primarySv?.scrollTop ?? 0;
			const svFollowingEnd = Boolean(primarySv?.isFollowingEnd);

			// If we have stale containers AND the user scrolled or is searching/selecting,
			// ensure contentChanged is true so the newly scrolled-into-view children materialize.
			if (staleContainers.size > 0 && !this.contentChanged) {
				this.contentChanged = true;
			}

			const hasSearch = Boolean(this.activeSearch);
			const prevWindow = activeViewportWindow;
			activeViewportWindow =
				virtualResizeEnabled && primarySv
					? {
							startRow: svScrollTop,
							endRow: svScrollTop + svViewportHeight,
							followingEnd: svFollowingEnd,
							forceMaterialize: hasSearch,
							requestRender: () => this.requestRender(),
							scrollView: primarySv,
							altScreen: this,
						}
					: undefined;

			try {
				return origDoRender.call(this);
			} finally {
				activeViewportWindow = prevWindow;
			}
		};

		// Materialize all off-screen stale children before search opens so Ctrl+F matches are 100% exact.
		if (typeof origToggleSearch === "function") {
			altProto.toggleSearch = function (this: any): void {
				if (!this.activeSearch && staleContainers.size > 0) {
					materializeAllVirtualContainers();
					this.contentChanged = true;
				}
				return origToggleSearch.call(this);
			};
		}

		// Materialize before OSC133 prompt jumps so row indices match exact wrapped layout.
		if (typeof origScrollToPrompt === "function") {
			altProto.scrollToPrompt = function (this: any, direction: number): void {
				if (staleContainers.size > 0) {
					materializeAllVirtualContainers();
					this.contentChanged = true;
					this.doRender();
				}
				return origScrollToPrompt.call(this, direction);
			};
		}

		// Materialize if selection spans any stale off-screen rows.
		if (typeof origGetActiveSelectionText === "function") {
			altProto.getActiveSelectionText = function (this: any): string | undefined {
				if (staleContainers.size > 0 && this.selectionAnchor && this.selectionFocus) {
					materializeAllVirtualContainers();
					this.contentChanged = true;
				}
				return origGetActiveSelectionText.call(this);
			};
		}

		altProto[PATCH_SYMBOL] = true;
		stats.patchedTargets.push("TuiAltScreen(VirtualResize)");
		restorers.push(() => {
			cancelIdleHydration();
			staleContainers.clear();
			altProto.doRender = origDoRender;
			if (typeof origToggleSearch === "function") altProto.toggleSearch = origToggleSearch;
			if (typeof origScrollToPrompt === "function") altProto.scrollToPrompt = origScrollToPrompt;
			if (typeof origGetActiveSelectionText === "function") altProto.getActiveSelectionText = origGetActiveSelectionText;
			delete altProto[PATCH_SYMBOL];
		});
	}

	// Also hook ScrollView scroll methods: when scrolling while stale containers exist,
	// ensure the next frame re-renders the newly visible window instead of reusing stale renderCache.
	const svProto = ScrollViewClass.prototype;
	if (!Object.hasOwn(svProto, PATCH_SYMBOL)) {
		const origScrollBy = svProto.scrollBy;
		const origScrollTo = svProto.scrollTo;
		const origScrollToStart = svProto.scrollToStart;
		const origScrollToEnd = svProto.scrollToEnd;

		const wrapScroll = (orig: any) =>
			function (this: any, ...args: any[]) {
				const prevTop = this.currentScrollTop;
				const res = orig.apply(this, args);
				if (staleContainers.size > 0 && this.currentScrollTop !== prevTop) {
					// Request a full render if any container still has un-hydrated stale rows.
					// TuiAltScreen.doRender also checks `staleContainers.size > 0` and forces
					// contentChanged = true so newly visible rows materialize immediately.
					this.requestRenderCallback?.();
				}
				return res;
			};

		if (typeof origScrollBy === "function") svProto.scrollBy = wrapScroll(origScrollBy);
		if (typeof origScrollTo === "function") svProto.scrollTo = wrapScroll(origScrollTo);
		if (typeof origScrollToStart === "function") svProto.scrollToStart = wrapScroll(origScrollToStart);
		if (typeof origScrollToEnd === "function") svProto.scrollToEnd = wrapScroll(origScrollToEnd);

		svProto[PATCH_SYMBOL] = true;
		stats.patchedTargets.push("ScrollView");
		restorers.push(() => {
			if (typeof origScrollBy === "function") svProto.scrollBy = origScrollBy;
			if (typeof origScrollTo === "function") svProto.scrollTo = origScrollTo;
			if (typeof origScrollToStart === "function") svProto.scrollToStart = origScrollToStart;
			if (typeof origScrollToEnd === "function") svProto.scrollToEnd = origScrollToEnd;
			delete svProto[PATCH_SYMBOL];
		});
	}
}

export function installTuiTurbo(options: TuiTurboOptions = {}): TuiTurboStats {
	// Default 0 (disabled) for Markdown LRU because Container.render() walks all children
	// on every changed frame; evicting below child count would thrash. Can be enabled via
	// options when paired with a virtualized transcript.
	const maxEntries = options.markdownLruMaxEntries ?? 0;
	virtualResizeEnabled = options.virtualResize ?? true;
	virtualResizeMinChildren = Math.max(10, Math.floor(options.virtualResizeMinChildren ?? 80));
	virtualResizeOverscanRows = Math.max(5, Math.floor(options.virtualResizeOverscanRows ?? 40));
	stats.virtualResize.enabled = virtualResizeEnabled;

	patchContainer();
	patchTuiMainScreen();
	if (virtualResizeEnabled) {
		patchTuiAltScreenVirtualResize(
			options.TuiAltScreenClass ?? (TuiAltScreen as any),
			options.ScrollViewClass ?? (ScrollView as any),
		);
	}
	if (options.AltScreenSearchIndexClass) {
		patchAltScreenSearch(options.AltScreenSearchIndexClass);
	}
	if (maxEntries > 0) {
		patchMarkdownLru(maxEntries);
	} else {
		stats.markdownLru.enabled = false;
		stats.markdownLru.maxEntries = 0;
	}
	stats.installed = true;
	return getTuiTurboStats();
}

export function uninstallTuiTurbo(): void {
	cancelIdleHydration();
	staleContainers.clear();
	activeViewportWindow = undefined;
	while (restorers.length > 0) {
		const fn = restorers.pop()!;
		fn();
	}
	stats.installed = false;
	stats.patchedTargets = [];
}

export function getTuiTurboStats(): TuiTurboStats {
	return {
		installed: stats.installed,
		patchedTargets: [...stats.patchedTargets],
		container: { ...stats.container },
		mainScreen: { ...stats.mainScreen },
		virtualResize: { ...stats.virtualResize },
		search: { ...stats.search },
		markdownLru: { ...stats.markdownLru },
	};
}

export function resetTuiTurboStats(): void {
	stats.container = { renders: 0, exactHits: 0, prefixReuses: 0, fullRebuilds: 0, linesReused: 0, linesCopied: 0 };
	stats.mainScreen = { renders: 0, prefixReuses: 0, linesSkippedPostProcess: 0 };
	stats.virtualResize = {
		enabled: virtualResizeEnabled,
		virtualizedFrames: 0,
		childrenSkipped: 0,
		childrenRendered: 0,
		idleRewrapped: 0,
		fullMaterializations: 0,
	};
	stats.search = { calls: 0, refHits: 0, incrementalUpdates: 0, fullRebuilds: 0, rowsReused: 0 };
	stats.markdownLru.evictions = 0;
	stats.markdownLru.hits = 0;
	stats.markdownLru.misses = 0;
}

export function setMarkdownLruMaxEntries(maxEntries: number): void {
	stats.markdownLru.maxEntries = Math.max(0, Math.floor(maxEntries));
	stats.markdownLru.enabled = stats.markdownLru.maxEntries > 0;
}
