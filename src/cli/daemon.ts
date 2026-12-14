import { mkdir, unlink, writeFile } from "node:fs/promises";
import { daemonRequest, pingDaemon, readDaemonInfo, startDaemon } from "../daemon/server.js";
import { captureDir, captureFlagPath, concurextHome } from "../util/paths.js";
import { spawnDaemon } from "./hook.js";

export async function waitForDaemon(timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const info = await readDaemonInfo();
    if (info && (await pingDaemon(info))) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export async function runDaemonCommand(args: string[]): Promise<number> {
  switch (args[0]) {
    case "run": {
      const daemon = await startDaemon();
      if (!daemon) return 0; // Another daemon already owns the state directory.
      console.error(new Date().toISOString(), `daemon listening on 127.0.0.1:${daemon.info.port}`);
      const stop = () => void daemon.close();
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await daemon.closed;
      return 0;
    }
    case "start": {
      const info = await readDaemonInfo();
      if (info && (await pingDaemon(info))) {
        console.log(`Daemon already running (pid ${info.pid}).`);
        return 0;
      }
      spawnDaemon();
      if (await waitForDaemon(5000)) {
        console.log("Daemon started.");
        return 0;
      }
      console.error("Daemon did not come up. See daemon.log in the Concurext home directory.");
      return 1;
    }
    case "stop": {
      const info = await readDaemonInfo();
      if (!info || !(await pingDaemon(info))) {
        console.log("Daemon is not running.");
        return 0;
      }
      await daemonRequest(info, "POST", "/v1/shutdown", "", 2000).catch(() => undefined);
      console.log("Daemon stopped.");
      return 0;
    }
    default:
      console.log("Usage: concurext daemon start|stop|run");
      return 1;
  }
}

export async function runCapture(args: string[]): Promise<number> {
  await mkdir(concurextHome(), { recursive: true });
  if (args[0] === "on") {
    await writeFile(captureFlagPath(), "");
    console.log(`Capturing raw hook payloads to ${captureDir()}`);
    console.log("They contain your prompts and file contents. They never leave this machine.");
    return 0;
  }
  if (args[0] === "off") {
    await unlink(captureFlagPath()).catch(() => undefined);
    console.log("Capture off.");
    return 0;
  }
  console.log("Usage: concurext capture on|off");
  return 1;
}
