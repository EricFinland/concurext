import path from "node:path";
import { fileOfSymbol, referenceName } from "../index/extract.js";
import type { FileIndex } from "../types.js";

const posix = path.posix;

function stripExtension(file: string): string {
  return file.replace(/\.(d\.ts|tsx?|jsx?|mts|cts|mjs|cjs|py)$/i, "");
}

/**
 * Does `spec`, written in `fromFile`, point at `targetFile`? Both paths are repo-relative.
 * Relative specifiers are resolved exactly. Aliased or package-style specifiers cannot be
 * resolved without the project's build config, so they match on a path suffix instead.
 */
export function importResolvesTo(spec: string, fromFile: string, targetFile: string): boolean {
  const target = stripExtension(targetFile);
  const isPython = fromFile.toLowerCase().endsWith(".py");

  if (isPython) {
    const dots = spec.match(/^\.+/)?.[0].length ?? 0;
    const modulePath = spec.slice(dots).split(".").filter(Boolean).join("/");
    if (dots > 0) {
      let dir = posix.dirname(fromFile);
      for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
      const resolved = posix.normalize(posix.join(dir, modulePath));
      // `from . import models` names the package; the module is one of the imported names.
      if (!modulePath) return posix.dirname(targetFile) === resolved;
      return target === resolved || target === `${resolved}/__init__`;
    }
    if (!modulePath) return false;
    if (!modulePath.includes("/")) {
      // A bare top-level name such as `os` must not match `app/os.py` by suffix.
      return [modulePath, `${modulePath}/__init__`, `src/${modulePath}`].includes(target);
    }
    return (
      target === modulePath ||
      target.endsWith(`/${modulePath}`) ||
      target === `${modulePath}/__init__` ||
      target.endsWith(`/${modulePath}/__init__`)
    );
  }

  if (spec.startsWith(".")) {
    const resolved = stripExtension(posix.normalize(posix.join(posix.dirname(fromFile), spec)));
    return target === resolved || target === `${resolved}/index`;
  }
  const tail = stripExtension(spec.replace(/^[@~#]\//, ""));
  if (!tail.includes("/")) return false;
  return (
    target === tail ||
    target.endsWith(`/${tail}`) ||
    target === `${tail}/index` ||
    target.endsWith(`/${tail}/index`)
  );
}

export interface Reference {
  /** `defines` when the file is the symbol's own file, `references` otherwise. */
  how: "defines" | "references";
  line: number | null;
}

/**
 * Design rule 8.2: a file references symbol X when it imports X's module and contains the
 * identifier X. No call-graph analysis.
 */
export function fileReferences(index: FileIndex, symbol: string): Reference | null {
  const symbolFile = fileOfSymbol(symbol);
  if (index.file === symbolFile) return { how: "defines", line: null };

  const name = referenceName(symbol);
  if (!name) return null;
  const line = index.identifiers.get(name);
  if (line === undefined && !index.importedNames.has(name)) return null;
  if (!index.imports.some((spec) => importResolvesTo(spec, index.file, symbolFile))) return null;
  return { how: "references", line: line ?? null };
}
