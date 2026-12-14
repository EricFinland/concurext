import path from "node:path";
import { fsLabel } from "../daemon/engine.js";
import { daemonRequest, pingDaemon, readDaemonInfo } from "../daemon/server.js";
import { waitForDaemon } from "./daemon.js";
import { spawnDaemon } from "./hook.js";

/**
 * `concurext watch [dir] [--stop]`: watch a worktree that has no hooked agent in it (design
 * 11.4). Worktrees with a hooked session are watched without this. Lasts until `--stop` or
 * until the daemon stops.
 */
export async function runWatch(args: string[]): Promise<number> {
  const stop = args.includes("--stop");
  const dir = path.resolve(args.find((a) => !a.startsWith("--")) ?? process.cwd());
  let info = await readDaemonInfo();
  if (!info || !(await pingDaemon(info))) {
    spawnDaemon();
    if (!(await waitForDaemon(5000))) {
      console.error("The daemon did not come up. See daemon.log in the Concurext home directory.");
      return 1;
    }
    info = await readDaemonInfo();
  }
  if (!info) return 1;
  const res = await daemonRequest(info, "POST", "/v1/watch", JSON.stringify({ dir, stop }), 5000);
  if (res.status !== 200) {
    console.error(res.body || `The daemon answered ${res.status}.`);
    return 1;
  }
  const { workspace } = JSON.parse(res.body) as { workspace: string };
  if (stop) {
    console.log(
      `Stopped watching ${workspace} (it stays watched while a hooked agent works there).`,
    );
  } else {
    console.log(`Watching ${workspace}.`);
    console.log(
      `Edits there that no hooked agent reports show up as ${fsLabel(workspace)} until \`concurext watch --stop\` or the daemon stops.`,
    );
  }
  return 0;
}
