/**
 * Zero-dependency shared formatting & text helpers for `pi-extensions`.
 *
 * Consolidates single-line sanitization/truncation, compact token/byte/USD
 * formatters, and safe JSON reading across extensions and lib modules.
 */

import { existsSync, readFileSync } from "node:fs";

/**
 * Collapse all runs of whitespace/newlines/tabs into a single space and trim.
 * If `max` is provided and positive, clip to `max` chars with a trailing `…`.
 */
export function oneLine(text: string, max?: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (typeof max === "number" && max > 0 && clean.length > max) {
		return `${clean.slice(0, Math.max(1, max - 1))}…`;
	}
	return clean;
}

export interface FormatTokensOptions {
	/**
	 * When true (default), uses 1 decimal place for `< 10k` and whole `k` for `10k..999k`
	 * (e.g. `1.2k`, `45k`). When false, always shows 1 decimal place for `k` (`45.0k`).
	 */
	compactThousands?: boolean;
	/** Decimal places for millions (default 2: `1.25M`). */
	millionDecimals?: number;
}

/**
 * Format a token count compactly (e.g. `850`, `4.2k`, `45k`, `1.25M`).
 */
export function formatTokensCompact(n: number, opts?: FormatTokensOptions): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	const compactThousands = opts?.compactThousands ?? true;
	const millionDecimals = opts?.millionDecimals ?? 2;
	if (n >= 1_000_000) {
		return `${(n / 1_000_000).toFixed(millionDecimals)}M`;
	}
	if (n >= 1_000) {
		if (compactThousands && n >= 10_000) {
			return `${Math.round(n / 1_000)}k`;
		}
		return `${(n / 1_000).toFixed(1)}k`;
	}
	return String(Math.round(n));
}

/**
 * Format a byte count compactly (`512B`, `12.4KB`, `3.2MB`).
 * Pass `roundKb: true` for whole-number KB (`12KB`).
 */
export function formatBytes(bytes: number, opts?: { roundKb?: boolean }): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0B";
	if (bytes < 1024) return `${Math.round(bytes)}B`;
	if (bytes < 1024 * 1024) {
		return opts?.roundKb
			? `${Math.round(bytes / 1024)}KB`
			: `${(bytes / 1024).toFixed(1)}KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Format a USD cost (`$0.00`, `$0.0042`, `$1.25`).
 * Pass `smallStyle: "precision"` for 2-significant-digit small values (`$0.0042`).
 */
export function formatCostUsd(usd: number, opts?: { smallStyle?: "fixed4" | "precision" }): string {
	if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
	if (usd >= 0.01) return `$${usd.toFixed(2)}`;
	if (opts?.smallStyle === "precision") return `$${usd.toPrecision(2)}`;
	return `$${usd.toFixed(4)}`;
}

/**
 * Read and parse a JSON file, returning `null` if missing or invalid.
 */
export function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}
