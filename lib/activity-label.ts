import { oneLine } from "./format.ts";

/**
 * Extract a human-readable activity label from the first non-@options comment line
 * of a codemode script, e.g. `// Check git status and recent commits`.
 *
 * Pi reserves line 1 for `// @options: {...}`. While streaming args (`complete = false`),
 * the last line may still be growing, so only return a label once its newline has arrived.
 */
export function activityLabel(args: unknown, complete = true): string | undefined {
	if (!args || typeof args !== "object" || !("code" in args) || typeof args.code !== "string") return;
	const lines = args.code.trimStart().split(/\r\n|[\n\r\u2028\u2029]/, 3);
	if (!complete) lines.pop();
	const line = lines[0]?.startsWith("// @options:") ? lines[1]?.trimStart() : lines[0];
	const label = line?.match(/^\/\/[ \t]+(.+)$/)?.[1].trim();
	if (!label || /^[@#]/.test(label) || /[\p{Cc}\p{Cf}]/u.test(label)) return;
	return oneLine(label, 120);
}
