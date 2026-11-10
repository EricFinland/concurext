import type { ContractDelta, DeltaKind, FileIndex, SymbolInfo } from "../types.js";

const TYPE_KINDS = new Set(["interface", "type", "enum"]);

function changeKind(symbol: SymbolInfo): DeltaKind {
  if (TYPE_KINDS.has(symbol.kind)) return "type";
  // A class symbol without a member name describes the class shape, not a callable.
  if (symbol.kind === "class" && !symbol.name.includes(".")) return "type";
  return "signature";
}

function contracts(index: FileIndex | null): Map<string, SymbolInfo> {
  const out = new Map<string, SymbolInfo>();
  for (const symbol of index?.symbols ?? []) {
    if (symbol.exported && symbol.contract !== null) out.set(symbol.id, symbol);
  }
  return out;
}

/**
 * Contract deltas of one file: the difference between its exported surface at the baseline
 * and now. Deltas are state, so an unchanged or reverted symbol simply does not appear.
 */
export function contractDeltas(
  file: string,
  baseline: FileIndex | null,
  current: FileIndex | null,
): Map<string, ContractDelta> {
  const before = contracts(baseline);
  const after = contracts(current);
  const deltas = new Map<string, ContractDelta>();

  for (const [id, now] of after) {
    const was = before.get(id);
    if (!was) {
      deltas.set(id, { symbol: id, file, kind: "added", before: null, after: now.contract });
    } else if (was.contract !== now.contract) {
      deltas.set(id, {
        symbol: id,
        file,
        kind: changeKind(now),
        before: was.contract,
        after: now.contract,
      });
    }
  }
  for (const [id, was] of before) {
    if (!after.has(id)) {
      deltas.set(id, { symbol: id, file, kind: "removed", before: was.contract, after: null });
    }
  }
  return deltas;
}
