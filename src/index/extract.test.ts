import { describe, expect, it } from "vitest";
import { fileReferences, importResolvesTo } from "../relevance/references.js";
import { contractDeltas } from "./diff.js";
import { findLineRanges, indexSource, normalizeContract, symbolsInRange } from "./extract.js";

const contractOf = async (file: string, source: string) => {
  const index = await indexSource(file, source);
  return Object.fromEntries(index.symbols.map((s) => [s.id.split("#")[1], s.contract]));
};

describe("TypeScript extraction", () => {
  it("extracts exported surface and ignores bodies", async () => {
    const contracts = await contractOf(
      "src/a.ts",
      `export async function getUser(id: number, opts?: Opts): Promise<User> { return db(id); }
export const add = (a: number, b: number): number => a + b;
export const LIMIT: number = 5;
export interface User { id: number; name: string }
export type Id = string | number;
export enum Color { Red, Green }
function local(a: string) { return a; }
`,
    );
    expect(contracts["function:getUser"]).toBe(
      "async function getUser(id: number, opts?: Opts): Promise<User>",
    );
    expect(contracts["function:add"]).toBe("add = (a: number, b: number): number");
    expect(contracts["const:LIMIT"]).toBe("LIMIT: number");
    expect(contracts["interface:User"]).toBe("interface User { id: number; name: string }");
    expect(contracts["type:Id"]).toBe("type Id = string | number");
    expect(contracts["enum:Color"]).toBe("enum Color { Red, Green }");
    // Not exported: tracked as a symbol (for leases) but has no contract.
    expect(contracts["function:local"]).toBeNull();
  });

  it("extracts public class members and hides private ones", async () => {
    const contracts = await contractOf(
      "src/repo.ts",
      `export class UserRepo extends Base {
  private cache = new Map();
  public name: string = "users";
  #secret = 1;
  static make(): UserRepo { return new UserRepo(); }
  async findById(id: string): Promise<User> { return null as any; }
  protected helper() {}
}
`,
    );
    expect(contracts["class:UserRepo"]).toBe("class UserRepo extends Base { public name: string }");
    expect(contracts["class:UserRepo.findById"]).toBe("async findById(id: string): Promise<User>");
    expect(contracts["class:UserRepo.make"]).toBe("static make(): UserRepo");
    expect(contracts).not.toHaveProperty("class:UserRepo.helper");
  });

  it("honors a separate export clause and merges overloads", async () => {
    const contracts = await contractOf(
      "src/b.ts",
      `function hidden(a: number): number { return a; }
function shown(a: number): number { return a; }
export { shown };
export function over(a: string): void;
export function over(a: number): void;
export function over(a: any): void {}
`,
    );
    expect(contracts["function:hidden"]).toBeNull();
    expect(contracts["function:shown"]).toBe("function shown(a: number): number");
    expect(contracts["function:over"]).toBe(
      "function over(a: string): void; function over(a: number): void; function over(a: any): void",
    );
  });

  it("treats reformatting and comments as no change", async () => {
    const compact = await indexSource(
      "src/a.ts",
      "export function f(a: number, b: string): void {}\nexport interface T { a: number; b: string }\n",
    );
    const reflowed = await indexSource(
      "src/a.ts",
      `export function f(
  a: number, // the first
  b: string,
): void {
  console.log("body changed too");
}
export interface T {
  /** doc */
  a: number;
  b: string;
}
`,
    );
    expect(contractDeltas("src/a.ts", compact, reflowed).size).toBe(0);
  });

  it("parses JavaScript and JSX with the same grammar", async () => {
    const contracts = await contractOf(
      "src/view.jsx",
      "export function View(props) { return <div>{props.name}</div>; }\n",
    );
    expect(contracts["function:View"]).toBe("function View(props)");
  });
});

describe("Python extraction", () => {
  it("extracts public functions, classes, fields and methods", async () => {
    const contracts = await contractOf(
      "app/billing.py",
      `from dataclasses import dataclass

@dataclass
class Order:
    id: int
    total: float = 0.0
    _internal: int = 0

    def pay(self, amount: float) -> bool:
        return True

    def _hidden(self):
        pass

def charge_card(card: str, amount: int = 5) -> Receipt:
    """Docstring is not part of the contract."""
    return make(card)

async def _private():
    pass
`,
    );
    expect(contracts["function:charge_card"]).toBe(
      "def charge_card(card: str, amount: int = 5) -> Receipt",
    );
    expect(contracts["class:Order"]).toBe("class Order { id: int; total: float }");
    expect(contracts["class:Order.pay"]).toBe("def pay(self, amount: float) -> bool");
    expect(contracts).not.toHaveProperty("class:Order._hidden");
    expect(contracts["function:_private"]).toBeNull();
  });

  it("uses __all__ when present", async () => {
    const contracts = await contractOf(
      "app/mod.py",
      `__all__ = ["keep"]

def keep(): pass
def drop(): pass
`,
    );
    expect(contracts["function:keep"]).toBe("def keep()");
    expect(contracts["function:drop"]).toBeNull();
  });
});

describe("fallbacks", () => {
  it("uses a whole-file symbol for unsupported languages", async () => {
    const index = await indexSource("db/schema.sql", "create table users (id int);");
    expect(index.symbols.map((s) => s.id)).toEqual(["db/schema.sql#file"]);
    expect(symbolsInRange(index, 1, 1)).toHaveLength(1);
  });

  it("flags files that do not parse", async () => {
    const index = await indexSource("src/broken.ts", "export function f(a: number { return 1 }");
    expect(index.hasErrors).toBe(true);
  });
});

describe("contract deltas", () => {
  it("classifies changes", async () => {
    const before = await indexSource(
      "src/a.ts",
      "export function a(x: number): void {}\nexport interface T { a: number }\nexport function gone(): void {}\n",
    );
    const after = await indexSource(
      "src/a.ts",
      "export function a(x: string): void {}\nexport interface T { a: string }\nexport function fresh(): void {}\n",
    );
    const deltas = contractDeltas("src/a.ts", before, after);
    expect(deltas.get("src/a.ts#function:a")).toMatchObject({
      kind: "signature",
      before: "function a(x: number): void",
      after: "function a(x: string): void",
    });
    expect(deltas.get("src/a.ts#interface:T")?.kind).toBe("type");
    expect(deltas.get("src/a.ts#function:gone")?.kind).toBe("removed");
    expect(deltas.get("src/a.ts#function:fresh")?.kind).toBe("added");
  });
});

describe("regions", () => {
  const source = `export class Repo {
  first(): void {
    one();
  }
  second(): void {
    two();
  }
}

export function after(): void {
  three();
}
`;

  it("maps an edit region to the innermost symbol", async () => {
    const index = await indexSource("src/r.ts", source);
    const [range] = findLineRanges(source, "two();", false);
    expect(range).toEqual([6, 6]);
    expect(symbolsInRange(index, 6, 6).map((s) => s.name)).toEqual(["Repo.second"]);
    expect(
      symbolsInRange(index, 3, 6)
        .map((s) => s.name)
        .sort(),
    ).toEqual(["Repo", "Repo.first", "Repo.second"]);
    expect(symbolsInRange(index, 11, 11).map((s) => s.name)).toEqual(["after"]);
  });

  it("finds every occurrence for replace-all edits", () => {
    expect(findLineRanges("a\nb\na\n", "a", true)).toEqual([
      [1, 1],
      [3, 3],
    ]);
    expect(findLineRanges("a\nb\n", "missing", false)).toEqual([]);
  });
});

describe("references", () => {
  it("resolves relative, aliased and python imports", () => {
    expect(importResolvesTo("../routes/user", "src/api/profile.ts", "src/routes/user.ts")).toBe(
      true,
    );
    expect(importResolvesTo("./user.js", "src/routes/index.ts", "src/routes/user.ts")).toBe(true);
    expect(importResolvesTo("./models", "src/a.ts", "src/models/index.ts")).toBe(true);
    expect(importResolvesTo("@/routes/user", "src/api/profile.ts", "src/routes/user.ts")).toBe(
      true,
    );
    expect(importResolvesTo("../routes/order", "src/api/profile.ts", "src/routes/user.ts")).toBe(
      false,
    );
    expect(importResolvesTo("react", "src/a.ts", "src/react.ts")).toBe(false);
    expect(importResolvesTo(".models", "app/views.py", "app/models.py")).toBe(true);
    expect(importResolvesTo("app.billing", "worker/job.py", "app/billing.py")).toBe(true);
    expect(importResolvesTo("os", "worker/job.py", "app/os.py")).toBe(false);
  });

  it("requires both the import and the identifier", async () => {
    const symbol = "src/routes/user.ts#function:getUser";
    const caller = await indexSource(
      "src/api/profile.ts",
      'import { getUser } from "../routes/user";\nexport const p = (id: number) => getUser(id);\n',
    );
    expect(fileReferences(caller, symbol)).toEqual({ how: "references", line: 2 });

    const unrelated = await indexSource(
      "src/api/other.ts",
      "function getUser() {}\nexport const p = () => getUser();\n",
    );
    expect(fileReferences(unrelated, symbol)).toBeNull();

    const importsOnlySibling = await indexSource(
      "src/api/list.ts",
      'import { listUsers } from "../routes/user";\nexport const all = () => listUsers();\n',
    );
    expect(fileReferences(importsOnlySibling, symbol)).toBeNull();
  });
});

describe("normalizeContract", () => {
  it("is stable under whitespace and trailing commas", () => {
    expect(normalizeContract("f(\n  a: number,\n  b: string,\n): void")).toBe(
      normalizeContract("f(a: number, b: string): void"),
    );
  });
});
