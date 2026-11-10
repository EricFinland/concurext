import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { loadIdentity, loadOrCreateIdentity, saveIdentity } from "../relay/config.js";
import { githubRepo, newTeamId } from "../relay/crypto.js";
import { GitHubKeys, isGithubLogin, signCert, verifyCert } from "../relay/github.js";
import { parseRoster, TEAM_FILE, writeRoster } from "../relay/roster.js";
import { normalizeSshKey } from "../relay/sshsig.js";

function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

function run(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

// --- login --------------------------------------------------------------------

function localPublicKeys(): { file: string; key: string }[] {
  const dir = path.join(homedir(), ".ssh");
  if (!existsSync(dir)) return [];
  const keys: { file: string; key: string }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".pub")) continue;
    try {
      const key = normalizeSshKey(readFileSync(path.join(dir, name), "utf8"));
      if (key) keys.push({ file: path.join(dir, name), key });
    } catch {
      // Unreadable file: skip it.
    }
  }
  return keys;
}

export async function runLogin(args: string[]): Promise<number> {
  const github = flag(args, "--github") ?? run("gh", ["api", "user", "--jq", ".login"]);
  if (!isGithubLogin(github)) {
    console.error("Could not tell which GitHub user you are.");
    console.error("Pass it: concurext login --github <your username>");
    return 1;
  }
  const directory = new GitHubKeys();
  const published = await directory.keysFor(github);
  if (published === null) {
    console.error("Could not reach GitHub to look up your SSH keys. Try again when online.");
    return 1;
  }

  let keyFile = flag(args, "--key");
  if (!keyFile) {
    const match = localPublicKeys().find((local) => published.includes(local.key));
    if (!match) {
      console.error(`None of the SSH keys on this machine is on the GitHub account "${github}".`);
      console.error(
        "Concurext proves who you are by signing with an SSH key GitHub lists for you.",
      );
      console.error("Add one (https://github.com/settings/keys), for example:");
      console.error("  gh ssh-key add ~/.ssh/id_ed25519.pub");
      console.error("or point at a key that is already there: concurext login --key <path>");
      return 1;
    }
    // Prefer the private key file. Fall back to the agent when only the public half is here.
    const privateFile = match.file.replace(/\.pub$/, "");
    keyFile = existsSync(privateFile) ? privateFile : match.file;
  }

  const identity = loadOrCreateIdentity();
  try {
    identity.cert = signCert(identity, github, keyFile);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (!(await verifyCert(identity.cert, directory))) {
    console.error(`That key signed, but GitHub does not list it for "${github}".`);
    console.error("Teammates would not accept it. Add the key to your account or pick another.");
    return 1;
  }
  saveIdentity(identity);
  console.log(`Signed in as ${github}.`);
  console.log("This machine now joins any repo whose concurext.toml lists you as a member.");
  console.log(
    "No token or key left this machine. The proof is a signature teammates check against GitHub.",
  );
  return 0;
}

export function runLogout(): number {
  const identity = loadIdentity();
  if (!identity?.cert) {
    console.log("Not signed in.");
    return 0;
  }
  delete identity.cert;
  saveIdentity(identity);
  console.log("Signed out. This machine no longer shares anything with teammates.");
  return 0;
}

// --- team ---------------------------------------------------------------------

function repoRoot(): string | null {
  return run("git", ["rev-parse", "--show-toplevel"]);
}

function collaborators(owner: string, repo: string): string[] | null {
  const out = run("gh", [
    "api",
    `repos/${owner}/${repo}/collaborators`,
    "--paginate",
    "--jq",
    ".[].login",
  ]);
  if (out === null) return null;
  return out.split(/\s+/).filter(isGithubLogin);
}

const USAGE = `Usage:
  concurext team init --relay <ws://host:port> [--members a,b]
                                                  Set this repo up for a team
  concurext team add <github user> [...]          Add members
  concurext team remove <github user> [...]       Remove members
  concurext team sync                             Set members to the repo's GitHub collaborators
  concurext team list                             Show who is on the team

The team lives in concurext.toml. Commit it: it takes effect once it is on the default branch.`;

function unique(logins: string[]): string[] {
  const seen = new Set<string>();
  return logins.filter((login) => {
    const key = login.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function runTeam(args: string[]): number {
  const [command, ...rest] = args;
  if (!command || command === "help") {
    console.log(USAGE);
    return 0;
  }
  const root = repoRoot();
  const origin = run("git", ["config", "--get", "remote.origin.url"]);
  if (!root || !origin) {
    console.error("Run this inside a git repository that has an `origin` remote.");
    return 1;
  }
  const file = path.join(root, TEAM_FILE);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const current = parseRoster(text);
  const github = githubRepo(origin);
  const me = loadIdentity()?.cert?.github;

  const save = (id: string, relay: string, members: string[]) => {
    writeFileSync(file, writeRoster(text, { id, relay, members: unique(members) }));
    console.log(`Updated ${TEAM_FILE}. Members: ${unique(members).join(", ") || "(none)"}`);
    console.log("Commit and push it. It takes effect once it is on the default branch.");
  };

  switch (command) {
    case "init": {
      const relay = flag(rest, "--relay") ?? current?.relay;
      if (!relay || !/^wss?:\/\//.test(relay)) {
        console.error("Give the relay address, for example: --relay wss://relay.example.com");
        return 1;
      }
      const given = flag(rest, "--members")?.split(",").filter(isGithubLogin);
      let members = given ?? current?.members ?? [];
      if (members.length === 0) {
        // Start from who can already push to the repo, when GitHub will tell us.
        const fromGithub = github ? collaborators(github.owner, github.repo) : null;
        members = fromGithub ?? (me ? [me] : []);
        if (fromGithub) console.log("Members taken from the repo's GitHub collaborators.");
      }
      save(current?.id ?? newTeamId(), relay, members);
      if (!me) console.log("Then each person runs `concurext login` once on their machine.");
      return 0;
    }
    case "add":
    case "remove": {
      if (!current) {
        console.error(`No team here yet. Start with: concurext team init --relay <address>`);
        return 1;
      }
      const names = rest.filter((arg) => !arg.startsWith("--"));
      const invalid = names.filter((name) => !isGithubLogin(name));
      if (names.length === 0 || invalid.length > 0) {
        console.error(
          `Give GitHub usernames. ${invalid.length ? `Not valid: ${invalid.join(", ")}` : ""}`,
        );
        return 1;
      }
      const lowered = names.map((n) => n.toLowerCase());
      const members =
        command === "add"
          ? [...current.members, ...names]
          : current.members.filter((m) => !lowered.includes(m));
      save(current.id, current.relay, members);
      if (command === "remove") {
        console.log(
          "From then on nothing new is encrypted for them, so they can read nothing new.",
        );
      }
      return 0;
    }
    case "sync": {
      if (!current) {
        console.error(`No team here yet. Start with: concurext team init --relay <address>`);
        return 1;
      }
      const fromGithub = github ? collaborators(github.owner, github.repo) : null;
      if (!fromGithub) {
        console.error("Could not list the repo's collaborators. This needs the GitHub CLI (gh),");
        console.error("signed in with push access to a github.com repository.");
        return 1;
      }
      save(current.id, current.relay, fromGithub);
      return 0;
    }
    case "list": {
      if (!current) {
        console.log("No team in this repo. Everything stays on this machine.");
        return 0;
      }
      console.log(`Relay:   ${current.relay}`);
      console.log(`Members: ${current.members.join(", ") || "(none)"}`);
      console.log(`You:     ${me ?? "not signed in (run `concurext login`)"}`);
      console.log(
        `\nThis is ${TEAM_FILE} in your working tree. What is in effect is the copy on the`,
      );
      console.log("default branch. See `concurext status` for who is connected right now.");
      return 0;
    }
    default:
      console.log(USAGE);
      return 1;
  }
}

export async function runRelay(args: string[]): Promise<number> {
  const { startRelay } = await import("../relay/server.js");
  const port = Number(flag(args, "--port") ?? process.env.PORT ?? 8787);
  const host = flag(args, "--host") ?? "127.0.0.1";
  const token = flag(args, "--token") ?? process.env.CONCUREXT_RELAY_TOKEN;
  const relay = await startRelay({ port, host, ...(token ? { token } : {}) });

  console.log(`Concurext relay listening on ws://${host}:${relay.port}`);
  console.log(
    token
      ? "Access token required (clients set CONCUREXT_RELAY_TOKEN)."
      : "No access token set (anyone who can reach it can connect, but not read anything).",
  );
  if (host === "127.0.0.1" || host === "localhost") {
    console.log("Only this machine can reach it. Use --host 0.0.0.0 to accept other machines.");
  }
  console.log("It forwards encrypted envelopes only and cannot read them. Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    process.on("SIGINT", resolve);
    process.on("SIGTERM", resolve);
  });
  await relay.close();
  return 0;
}
