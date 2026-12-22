import assert from "node:assert";
import { describe, it, beforeEach, afterEach } from "node:test";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import {
	Container,
	Markdown,
	type MarkdownTheme,
	ScrollView,
	Text,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
} from "@earendil-works/pi-tui";
import {
	getTuiTurboStats,
	installTuiTurbo,
	resetTuiTurboStats,
	uninstallTuiTurbo,
} from "./tui-turbo-core.ts";

const tuiEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-tui"));
const searchMod = await import(pathToFileURL(path.join(path.dirname(tuiEntry), "alt-screen-search.js")).href);
const AltScreenSearchIndex = searchMod.AltScreenSearchIndex;

const theme: MarkdownTheme = {
	heading: (t) => t,
	link: (t) => t,
	linkUrl: (t) => t,
	code: (t) => t,
	codeBlock: (t) => t,
	codeBlockBorder: (t) => t,
	quote: (t) => t,
	quoteBorder: (t) => t,
	hr: (t) => t,
	listBullet: (t) => t,
	bold: (t) => t,
	italic: (t) => t,
	strikethrough: (t) => t,
	underline: (t) => t,
};

function makeFakeTerminal(columns = 100, rows = 40) {
	const writes: string[] = [];
	return {
		columns,
		rows,
		writes,
		start() {},
		stop() {},
		async drainInput() {},
		write(d: string) {
			writes.push(d);
		},
		get kittyProtocolActive() {
			return false;
		},
		moveBy() {},
		hideCursor() {},
		showCursor() {},
		clearLine() {},
		clearFromCursor() {},
		clearScreen() {},
		setTitle() {},
		setProgress() {},
		setProgramStatus() {},
	};
}

describe("tui-turbo-core correctness & perf", () => {
	beforeEach(() => {
		uninstallTuiTurbo();
		resetTuiTurboStats();
	});

	afterEach(() => {
		uninstallTuiTurbo();
	});

	it("Container prefix reuse matches stock output on append, tail update, middle update, delete, and resize", () => {
		const build = () => {
			const c = new Container();
			const items = Array.from({ length: 20 }, (_, i) => new Text(`line ${i}`, 0, 0));
			for (const item of items) c.addChild(item);
			return { c, items };
		};

		const stock = build();
		installTuiTurbo({ AltScreenSearchIndexClass: AltScreenSearchIndex });
		const turbo = build();

		assert.deepStrictEqual(turbo.c.render(80), stock.c.render(80));
		const ref1 = turbo.c.render(80);
		assert.strictEqual(turbo.c.render(80), ref1, "exact hit must preserve array identity");

		// Tail update
		stock.items[19]!.setText("tail updated\nextra line");
		turbo.items[19]!.setText("tail updated\nextra line");
		assert.deepStrictEqual(turbo.c.render(80), stock.c.render(80));

		// Append child
		stock.c.addChild(new Text("appended", 0, 0));
		turbo.c.addChild(new Text("appended", 0, 0));
		assert.deepStrictEqual(turbo.c.render(80), stock.c.render(80));

		// Middle update
		stock.items[5]!.setText("middle changed");
		turbo.items[5]!.setText("middle changed");
		assert.deepStrictEqual(turbo.c.render(80), stock.c.render(80));

		// Remove child
		stock.c.removeChild(stock.items[3]!);
		turbo.c.removeChild(turbo.items[3]!);
		assert.deepStrictEqual(turbo.c.render(80), stock.c.render(80));

		// Resize
		assert.deepStrictEqual(turbo.c.render(40), stock.c.render(40));

		const s = getTuiTurboStats();
		assert.ok(s.container.exactHits >= 1);
		assert.ok(s.container.prefixReuses >= 3);
	});

	it("Container O(log N) mouse dispatch hits the exact child", () => {
		installTuiTurbo();
		const hits: Array<{ id: number; y: number; height: number }> = [];
		const c = new Container();
		for (let i = 0; i < 50; i++) {
			const lineCount = (i % 3) + 1;
			c.addChild({
				render: () => Array.from({ length: lineCount }, (_, k) => `c${i}-${k}`),
				invalidate: () => {},
				handleMouse: (ev) => {
					hits.push({ id: i, y: ev.y, height: ev.height });
					return { handled: true };
				},
			});
		}
		const lines = c.render(40);
		// Child 0 has 1 line (row 0), child 1 has 2 lines (rows 1-2), child 2 has 3 lines (rows 3-5)
		c.handleMouse({
			type: "click",
			button: "left",
			x: 0,
			y: 4,
			screenX: 0,
			screenY: 4,
			width: 40,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.deepStrictEqual(hits, [{ id: 2, y: 1, height: 3 }]);
	});

	it("TuiMainScreen produces byte-identical terminal writes vs stock while skipping prefix post-processing", () => {
		const run = (withTurbo: boolean) => {
			if (withTurbo) installTuiTurbo();
			const term = makeFakeTerminal(80, 10);
			const tui = new TuiMainScreen(term as any, false);
			const chat = new Container();
			for (let i = 0; i < 100; i++) {
				chat.addChild(new Text(`message ${i} with text`, 0, 0));
			}
			const editor = new Text("prompt>", 0, 0);
			tui.addChild(chat);
			tui.addChild(editor);
			tui.start();
			tui.renderNow();

			editor.setText("prompt> hello");
			tui.renderNow();

			editor.setText("prompt> hello world");
			tui.renderNow();

			chat.addChild(new Text("new streamed line", 0, 0));
			tui.renderNow();

			tui.stop();
			return term.writes;
		};

		const stockWrites = run(false);
		const turboWrites = run(true);
		assert.deepStrictEqual(turboWrites, stockWrites);

		const s = getTuiTurboStats();
		const nativePrepare = s.patchedTargets.includes("TuiMainScreen(native-prepareFrame)");
		if (!nativePrepare) {
			assert.ok(s.mainScreen.prefixReuses >= 2, `expected prefixReuses >= 2, got ${s.mainScreen.prefixReuses}`);
			assert.ok(s.mainScreen.linesSkippedPostProcess >= 150);
		}
	});

	it("AltScreenSearchIndex incremental update produces identical matches to stock", () => {
		const baseLines = Array.from({ length: 200 }, (_, i) =>
			i % 5 === 0 ? `\x1b[32malpha beta ${i}\x1b[0m` : `row ${i} plain text`,
		);

		const stockIdx = new AltScreenSearchIndex();
		const stock1 = stockIdx.search(baseLines, "alpha beta");

		installTuiTurbo({ AltScreenSearchIndexClass: AltScreenSearchIndex });
		const turboIdx = new AltScreenSearchIndex();
		const turbo1 = turboIdx.search(baseLines, "alpha beta");
		assert.deepStrictEqual(turbo1.matches, stock1.matches);

		// Same reference fast path
		const turbo1b = turboIdx.search(baseLines, "alpha beta");
		assert.strictEqual(turbo1b.changed, false);
		assert.deepStrictEqual(turbo1b.matches, stock1.matches);

		// Streaming tail change
		const nextLines = [...baseLines.slice(0, 199), "alpha beta tail updated", "another alpha beta"];
		const turbo2 = turboIdx.search(nextLines, "alpha beta");
		uninstallTuiTurbo();
		const stock2 = stockIdx.search(nextLines, "alpha beta");
		assert.deepStrictEqual(turbo2.matches, stock2.matches);
		assert.strictEqual(turbo2.changed, true);

		const s = getTuiTurboStats();
		assert.strictEqual(s.search.refHits, 1);
		assert.strictEqual(s.search.incrementalUpdates, 1);
		assert.strictEqual(s.search.rowsReused, 199);
	});

	it("benchmark: 10,000-message thread shows clear speedup on MainScreen, streaming, and search", () => {
		const userMd = "## User\n\nPlease inspect this implementation carefully and report the relevant behavior.";
		const asstMd =
			"## Analysis\n\nThis response contains representative prose with **inline styles**, a [link](https://example.com), and enough words to wrap across terminal rows.\n\n```ts\nfunction f(x: number) { return x + 1; }\n```";

		const runBench = (label: string, enableTurbo: boolean) => {
			if (enableTurbo) installTuiTurbo({ AltScreenSearchIndexClass: AltScreenSearchIndex });
			else uninstallTuiTurbo();

			const N = 5_000;
			const chat = new Container();
			let lastMd!: Markdown;
			for (let i = 0; i < N; i++) {
				const md = new Markdown(i % 2 === 0 ? userMd : asstMd, 1, 0, theme);
				chat.addChild(md);
				lastMd = md;
			}
			const editor = new Text("prompt", 0, 0);
			const term = makeFakeTerminal(100, 50);

			// MainScreen
			const mainTui = new TuiMainScreen(term as any, false);
			mainTui.addChild(chat);
			mainTui.addChild(editor);
			mainTui.start();
			mainTui.renderNow();

			let t0 = performance.now();
			for (let i = 0; i < 20; i++) {
				editor.setText(`prompt ${"a".repeat(i + 1)}`);
				mainTui.renderNow();
			}
			const mainKeystrokeMs = (performance.now() - t0) / 20;

			t0 = performance.now();
			for (let i = 0; i < 20; i++) {
				lastMd.setText(`${asstMd}\n\nstream ${"x".repeat(i + 1)}`);
				mainTui.renderNow();
			}
			const mainStreamMs = (performance.now() - t0) / 20;
			mainTui.stop();

			// AltScreenSearchIndex streaming
			const idx = new AltScreenSearchIndex();
			const lines1 = chat.render(100);
			idx.search(lines1, "implementation");
			lastMd.setText(`${asstMd}\n\nnew token!`);
			const lines2 = chat.render(100);
			t0 = performance.now();
			idx.search(lines2, "implementation");
			const searchStreamMs = performance.now() - t0;

			console.log(
				`[${label}] MainScreen keystroke=${mainKeystrokeMs.toFixed(2)}ms stream=${mainStreamMs.toFixed(2)}ms | search(stream)=${searchStreamMs.toFixed(1)}ms`,
			);
			return { mainKeystrokeMs, mainStreamMs, searchStreamMs };
		};

		const stock = runBench("stock", false);
		const turbo = runBench("turbo", true);

		const s = getTuiTurboStats();
		const nativePrepare = s.patchedTargets.includes("TuiMainScreen(native-prepareFrame)");
		if (!nativePrepare) {
			assert.ok(
				turbo.mainKeystrokeMs < stock.mainKeystrokeMs * 0.5,
				`expected MainScreen keystroke >2x faster (stock=${stock.mainKeystrokeMs.toFixed(2)}ms, turbo=${turbo.mainKeystrokeMs.toFixed(2)}ms)`,
			);
		} else {
			// Pi 1.10+ already has native prefix reuse; turbo must not regress MainScreen keystroke latency.
			assert.ok(
				turbo.mainKeystrokeMs <= stock.mainKeystrokeMs * 1.5 + 0.5,
				`MainScreen keystroke regressed (stock=${stock.mainKeystrokeMs.toFixed(2)}ms, turbo=${turbo.mainKeystrokeMs.toFixed(2)}ms)`,
			);
		}
		assert.ok(
			turbo.searchStreamMs < stock.searchStreamMs * 0.5,
			`expected search(stream) >2x faster (stock=${stock.searchStreamMs.toFixed(1)}ms, turbo=${turbo.searchStreamMs.toFixed(1)}ms)`,
		);
	});

	it("Phase 2 virtualized resize: pixel-identical viewport, scroll anchoring, search materialization, and >10x faster resize drag", async () => {
		const buildAltApp = (N: number) => {
			const chat = new Container();
			for (let i = 0; i < N; i++) {
				chat.addChild(
					new Markdown(
						`Message ${i} — Here is a representative paragraph with **bold** and \`code\` that wraps into multiple lines when the terminal narrows.`,
						1,
						0,
						theme,
					),
				);
			}
			const doc = new Container();
			doc.addChild(new Text("Header", 1, 0));
			doc.addChild(chat);
			const sv = new ScrollView(doc, { follow: "end", primary: true });
			const editor = new Text("editor", 1, 0);
			const dock = new VStack([{ component: editor, basis: "auto", grow: 0, shrink: 1, minSize: 1 }]);
			const root = new VStack([
				{ component: sv, basis: 0, grow: 1, shrink: 1, minSize: 1 },
				{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
			]);
			const term = makeFakeTerminal(100, 40);
			const tui = new TuiAltScreen(term as any);
			tui.setLayoutRoot(root);
			tui.start();
			tui.renderNow();
			return { tui, term, sv, chat, doc };
		};

		// 1. Compare 10-step resize drag (100 -> 90) at 5,000 messages: stock vs turbo
		const stock = buildAltApp(5_000);
		let t0 = performance.now();
		for (const w of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) {
			stock.term.columns = w;
			stock.tui.renderNow();
		}
		const stockResizeMs = (performance.now() - t0) / 10;
		const stockScreenAt90 = stock.tui.getScreenLines();
		stock.tui.stop();

		installTuiTurbo({ AltScreenSearchIndexClass: AltScreenSearchIndex });
		const turbo = buildAltApp(5_000);
		t0 = performance.now();
		for (const w of [99, 98, 97, 96, 95, 94, 93, 92, 91, 90]) {
			turbo.term.columns = w;
			turbo.tui.renderNow();
		}
		const turboResizeMs = (performance.now() - t0) / 10;
		const turboScreenAt90 = turbo.tui.getScreenLines();

		console.log(
			`[resize 5k] stock=${stockResizeMs.toFixed(2)}ms/frame vs turbo=${turboResizeMs.toFixed(2)}ms/frame (${(stockResizeMs / Math.max(0.01, turboResizeMs)).toFixed(1)}x faster)`,
		);

		assert.deepStrictEqual(turboScreenAt90, stockScreenAt90, "visible viewport must be pixel-identical on resize");
		assert.ok(
			turboResizeMs < stockResizeMs * 0.1,
			`expected resize >10x faster (stock=${stockResizeMs.toFixed(2)}ms, turbo=${turboResizeMs.toFixed(2)}ms)`,
		);

		// 2. Scroll anchoring when scrolled to middle + narrow resize + background idle hydration
		const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b\]8;;\x07/g, "").trim();
		const midApp = buildAltApp(1_500);
		// Scroll to row 1001 (header=1 + 500 messages * 2 lines = start of Message 500)
		midApp.sv.scrollTo(1001);
		midApp.tui.renderNow();
		const beforeTop = strip(midApp.tui.getScreenLines()[0] ?? "");
		const msgMatch = beforeTop.match(/^Message (\d+)/);
		assert.ok(msgMatch, `expected a Message N line at top before resize, got: ${beforeTop}`);
		const anchoredPrefix = `Message ${msgMatch[1]}`;

		midApp.term.columns = 45;
		midApp.tui.renderNow();
		const afterResizeTop = strip(midApp.tui.getScreenLines()[0] ?? "");
		assert.ok(
			afterResizeTop.startsWith(anchoredPrefix),
			`expected ${anchoredPrefix} anchored right after resize, got: ${afterResizeTop}`,
		);

		// Wait for idle hydration to finish re-wrapping all off-screen messages
		await new Promise((r) => setTimeout(r, 400));
		midApp.tui.renderNow();
		const afterHydrateTop = strip(midApp.tui.getScreenLines()[0] ?? "");
		assert.ok(
			afterHydrateTop.startsWith(anchoredPrefix),
			`expected ${anchoredPrefix} still anchored after idle hydration, got: ${afterHydrateTop}`,
		);

		// 3. Opening search (Ctrl+F) immediately materializes any remaining stale rows
		turbo.term.columns = 75;
		turbo.tui.renderNow();
		turbo.tui.toggleSearch();
		turbo.tui.renderNow();
		const s = getTuiTurboStats();
		assert.ok(s.virtualResize.virtualizedFrames >= 10);
		assert.ok(s.virtualResize.childrenSkipped > 40_000);
		assert.ok(s.virtualResize.idleRewrapped > 0);
		assert.ok(s.virtualResize.fullMaterializations >= 1);

		turbo.tui.stop();
		midApp.tui.stop();
	});

	it("ScrollView resize anchoring matches stock Pi 1.11+ ChildLines on flat & nested containers", () => {
		const run = (withTurbo: boolean) => {
			if (withTurbo) installTuiTurbo();
			else uninstallTuiTurbo();

			const chat = new Container();
			for (let i = 0; i < 40; i++) {
				chat.addChild(
					new Text(
						`Message ${i}: alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu`,
						0,
						0,
					),
				);
			}
			const doc = new Container();
			doc.addChild(new Text("Header line", 0, 0));
			doc.addChild(chat);

			const sv = new ScrollView(doc, { follow: "end", primary: true });
			const lines80 = doc.render(80);
			sv.updateLayout(lines80.length, 10, () => {});
			sv.scrollTo(21); // Message 20 at width 80
			const lines80b = doc.render(80);
			sv.updateLayout(lines80b.length, 10, () => {});
			const top80 = lines80b[sv.scrollTop];

			// Narrow to 35 cols — ScrollView must shift scrollTop to keep the same text at the top
			const lines35 = doc.render(35);
			sv.updateLayout(lines35.length, 10, () => {});
			const scrollTop35 = sv.scrollTop;
			const top35 = lines35[scrollTop35];

			// Widen back to 80 cols — must return to the original row via sticky resizeAnchor
			const lines80c = doc.render(80);
			sv.updateLayout(lines80c.length, 10, () => {});
			const scrollTopBack = sv.scrollTop;
			const topBack = lines80c[scrollTopBack];

			return { top80, scrollTop35, top35, scrollTopBack, topBack };
		};

		const stock = run(false);
		const turbo = run(true);
		assert.ok(stock.scrollTop35 > 21, `expected stock to shift scrollTop on narrow resize, got ${stock.scrollTop35}`);
		assert.deepStrictEqual(turbo, stock);
	});
});
