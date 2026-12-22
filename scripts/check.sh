#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
REPO_DIR="$(pwd)"

# Find Pi's active release node_modules so @earendil-works/pi-* and typebox resolve cleanly
PI_NODE_MODULES=""
PI_INSTALL_DIR="${PI_MANAGED_INSTALL_ROOT:-${HOME}/.pi/agent/install}"
PI_CANDIDATES=()
if [[ -f "$PI_INSTALL_DIR/current-version" ]]; then
  PI_CUR_VER="$(tr -d '[:space:]' < "$PI_INSTALL_DIR/current-version")"
  if [[ -n "$PI_CUR_VER" ]]; then
    PI_CANDIDATES+=("$PI_INSTALL_DIR/releases/$PI_CUR_VER/node_modules")
  fi
fi
PI_CANDIDATES+=("$PI_INSTALL_DIR/current/node_modules")
if [[ -d "$PI_INSTALL_DIR/releases" ]]; then
  while IFS= read -r ver; do
    [[ -n "$ver" ]] && PI_CANDIDATES+=("$PI_INSTALL_DIR/releases/$ver/node_modules")
  done < <(ls -1 "$PI_INSTALL_DIR/releases" 2>/dev/null | sort -V -r)
fi
for candidate in "${PI_CANDIDATES[@]+${PI_CANDIDATES[@]}}"; do
  if [[ -d "$candidate/@earendil-works/pi-coding-agent" ]]; then
    PI_NODE_MODULES="$candidate"
    break
  fi
done

if [[ -z "$PI_NODE_MODULES" ]]; then
  echo "Warning: Pi bundled node_modules not found; Pi-dependent tests may fail." >&2
fi

# Exercise a clean sandboxed HOME (never mutates real ~/.pi/agent or ~/.optchat)
mkdir -p "$HOME/Temp"
sandbox="$(mktemp -d "$HOME/Temp/pi-ext-check-XXXXXX")"
CREATED_NODE_MODULES=0
LINKED_PEERS=()
cleanup() {
  for p in "${LINKED_PEERS[@]+${LINKED_PEERS[@]}}"; do
    [[ -L "$p" ]] && rm -f "$p"
  done
  if [[ "$CREATED_NODE_MODULES" -eq 1 && -d "$REPO_DIR/node_modules" ]]; then
    rmdir "$REPO_DIR/node_modules" 2>/dev/null || true
  fi
  if [[ -L "$REPO_DIR/node_modules" && "$(readlink "$REPO_DIR/node_modules")" == "$PI_NODE_MODULES" ]]; then
    rm -f "$REPO_DIR/node_modules"
  fi
  rm -rf "$sandbox"
}
trap cleanup EXIT

# Temporarily expose Pi's bundled peer deps (@earendil-works, typebox) into node_modules
if [[ -n "$PI_NODE_MODULES" ]]; then
  if [[ ! -e "$REPO_DIR/node_modules" ]]; then
    mkdir -p "$REPO_DIR/node_modules"
    CREATED_NODE_MODULES=1
  fi
  if [[ -d "$REPO_DIR/node_modules" && ! -L "$REPO_DIR/node_modules" ]]; then
    for peer in "@earendil-works" "typebox"; do
      if [[ -e "$PI_NODE_MODULES/$peer" && ! -e "$REPO_DIR/node_modules/$peer" ]]; then
        ln -s "$PI_NODE_MODULES/$peer" "$REPO_DIR/node_modules/$peer"
        LINKED_PEERS+=("$REPO_DIR/node_modules/$peer")
      fi
    done
  fi
fi

export HOME="$sandbox"
export PI_CODING_AGENT_DIR="$sandbox/agent"
unset PI_REX_AGENT_SOCKET PI_REX_CHILD PI_AGENT_PLACEMENT
mkdir -p "$HOME/Temp" "$PI_CODING_AGENT_DIR"

TESTS_ONLY=0
if [[ "${1:-}" == "--tests-only" ]]; then
  TESTS_ONLY=1
  shift
fi

# Forward focused test file args directly to node --test
if (( $# )); then
  node --test "$@"
  exit
fi

failed=()
run() {
  local label="$1"
  shift
  printf '\n== %s ==\n' "$label"
  "$@" || failed+=("$label")
}

# 1. Unit & integration tests (Node native test runner + TS stripping)
run "Unit & Integration Tests" node --test lib/*.test.ts

if [[ "$TESTS_ONLY" -eq 0 ]]; then
  # 2. Extension load & parse smoke check (every package.json pi.extensions entry must import cleanly)
  run "Extension Import Smoke" node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    let count = 0;
    for (const rel of pkg.pi.extensions) {
      const mod = await import("./" + rel.replace(/^\.\//, ""));
      if (typeof mod.default !== "function") {
        throw new Error(rel + " missing default export function");
      }
      count++;
    }
    console.log("All " + count + " extensions imported cleanly.");
  '

  # 3. Manifest parity check (every tracked extensions/*.ts is in package.json pi.extensions)
  run "Manifest Parity" node --input-type=module -e '
    import { execFileSync } from "node:child_process";
    import { existsSync, readdirSync, readFileSync } from "node:fs";
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const listed = new Set(pkg.pi.extensions.map((p) => p.replace(/^\.\/extensions\//, "")));
    let tracked = null;
    try {
      const out = execFileSync("git", ["ls-files", "extensions/*.ts"], { encoding: "utf8" }).trim();
      tracked = new Set(out ? out.split(/\r?\n/).map((p) => p.replace(/^extensions\//, "")) : []);
    } catch {}
    const onDisk = tracked ?? new Set(readdirSync("extensions").filter((f) => f.endsWith(".ts")));
    const missingFromPkg = [...onDisk].filter((f) => !listed.has(f));
    const missingFromDisk = [...listed].filter((f) => !existsSync("extensions/" + f));
    if (missingFromPkg.length || missingFromDisk.length) {
      throw new Error(JSON.stringify({ missingFromPkg, missingFromDisk }));
    }
    console.log("Manifest parity OK (" + listed.size + " extensions).");
  '

  # 4. Syntax/transpile check across all TS files
  if command -v bun >/dev/null 2>&1; then
    run "Transpile Check" bun -e '
      import { readdirSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      const transpiler = new Bun.Transpiler({ loader: "ts" });
      let checked = 0;
      for (const dir of ["extensions", "lib"]) {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith(".ts")) continue;
          transpiler.transformSync(readFileSync(join(dir, f), "utf8"));
          checked++;
        }
      }
      console.log("Transpiled " + checked + " TypeScript files cleanly.");
    '
  fi
fi

if (( ${#failed[@]} )); then
  printf '\nFailed checks: %s\n' "${failed[*]}" >&2
  exit 1
fi
printf '\nAll checks passed.\n'
