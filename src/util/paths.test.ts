import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureDir, concurextHome, daemonInfoPath, stateDbPath } from "./paths.js";

describe("CONCUREXT_HOME", () => {
  const saved = process.env.CONCUREXT_HOME;
  afterEach(() => {
    if (saved === undefined) delete process.env.CONCUREXT_HOME;
    else process.env.CONCUREXT_HOME = saved;
  });

  it("moves every piece of daemon state, so harnesses never touch the real one", () => {
    const dir = path.join(path.sep, "tmp", "isolated-home");
    process.env.CONCUREXT_HOME = dir;
    expect(concurextHome()).toBe(dir);
    expect(daemonInfoPath()).toBe(path.join(dir, "daemon.json"));
    expect(stateDbPath()).toBe(path.join(dir, "state.db"));
    expect(captureDir()).toBe(path.join(dir, "payloads"));
  });

  it("defaults to ~/.concurext when unset or empty", () => {
    delete process.env.CONCUREXT_HOME;
    expect(concurextHome()).toBe(path.join(homedir(), ".concurext"));
    process.env.CONCUREXT_HOME = "";
    expect(concurextHome()).toBe(path.join(homedir(), ".concurext"));
  });

  it("ignores a relative value, which would split state per working directory", () => {
    for (const value of ["state", ".", path.join("..", "state"), "~/.concurext"]) {
      process.env.CONCUREXT_HOME = value;
      expect(concurextHome()).toBe(path.join(homedir(), ".concurext"));
    }
  });
});
