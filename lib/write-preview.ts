import * as fs from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";

export const maxBytes = 1024 * 1024;
export type Snapshot = { data: Buffer; mode: number } | null;

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Unsafe path, unsupported file or concurrent change");
}

/**
 * Reject ambiguous Pi path expansions rather than guessing which file it mutated.
 */
export function localPath(root: string, input: string): string {
	check(input && !/^[@~]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(input));
	check(!input.split(sep).includes("..") && !input.endsWith("/"));
	const p = relative(root, resolve(root, input));
	check(p && !p.split(sep).some((part) => ["..", ".git", ".hg", ".svn", ".pi"].includes(part)));
	return p;
}

const dirFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;

function atParent<T>(root: string, filePath: string, fn: (file: string) => T): T {
	check(process.platform === "linux" && root !== "/" && localPath(root, filePath) === filePath);
	let fd = fs.openSync("/", dirFlags);
	try {
		for (const part of dirname(resolve(root, filePath)).split("/").filter(Boolean)) {
			const next = fs.openSync(`/proc/self/fd/${fd}/${part}`, dirFlags);
			fs.closeSync(fd);
			fd = next;
		}
		return fn(`/proc/self/fd/${fd}/${basename(filePath)}`);
	} finally {
		fs.closeSync(fd);
	}
}

function readSnapshot(file: string): Snapshot {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return null;
	check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes && !(stat.mode & 0o7000));
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const opened = fs.fstatSync(fd, { bigint: true });
		check(opened.isFile() && opened.nlink === 1n && opened.size <= maxBytes && !(opened.mode & 0o7000n));
		const data = Buffer.alloc(Number(opened.size));
		check(fs.readSync(fd, data) === data.length && fs.fstatSync(fd, { bigint: true }).ctimeNs === opened.ctimeNs);
		return { data, mode: Number(opened.mode & 0o777n) };
	} finally {
		fs.closeSync(fd);
	}
}

export function snapshot(root: string, filePath: string): Snapshot {
	try {
		return atParent(root, filePath, readSnapshot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}
