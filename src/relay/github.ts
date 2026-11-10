import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { type Cert, certMessage, type Identity } from "./crypto.js";
import { normalizeSshKey, verifySshSignature } from "./sshsig.js";

/**
 * "Sign in with GitHub" without an OAuth app or any token leaving the machine. GitHub
 * publishes every user's SSH public keys at https://github.com/<user>.keys. A machine
 * proves it belongs to a user by signing its own public keys with one of those SSH keys.
 * Anyone can check that against GitHub directly, so no server has to be trusted.
 */

export const SSH_NAMESPACE = "concurext";
const LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;

export function isGithubLogin(value: unknown): value is string {
  return typeof value === "string" && LOGIN.test(value);
}

/** Where a user's current SSH public keys can be looked up. */
export interface KeyDirectory {
  /** Canonical key lines, or null when the directory could not be reached. */
  keysFor(login: string): Promise<string[] | null>;
}

const KEYS_TTL_MS = 10 * 60_000;
const FAILURE_TTL_MS = 60_000;

/**
 * GitHub's public key listing, cached briefly. A key removed from the account stops being
 * accepted once the cache entry expires.
 */
export class GitHubKeys implements KeyDirectory {
  private readonly cache = new Map<string, { at: number; keys: string[] | null }>();
  private readonly base: string;

  constructor(base = process.env.CONCUREXT_KEY_DIRECTORY_URL || "https://github.com") {
    this.base = base.replace(/\/+$/, "");
  }

  async keysFor(login: string): Promise<string[] | null> {
    if (!isGithubLogin(login)) return [];
    const user = login.toLowerCase();
    const cached = this.cache.get(user);
    if (cached && Date.now() - cached.at < (cached.keys ? KEYS_TTL_MS : FAILURE_TTL_MS)) {
      return cached.keys;
    }
    let keys: string[] | null = null;
    try {
      const response = await fetch(`${this.base}/${user}.keys`, {
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      if (response.ok) {
        keys = (await response.text())
          .split("\n")
          .map(normalizeSshKey)
          .filter((key): key is string => key !== null);
      } else if (response.status === 404) {
        keys = [];
      }
    } catch {
      keys = null;
    }
    // Keep the last good answer through an outage instead of locking everyone out.
    if (keys === null && cached?.keys) return cached.keys;
    this.cache.set(user, { at: Date.now(), keys });
    return keys;
  }
}

function isCert(value: unknown): value is Cert {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    c.v === 1 &&
    isGithubLogin(c.github) &&
    typeof c.sign === "string" &&
    typeof c.box === "string" &&
    typeof c.issuedAt === "number" &&
    typeof c.proof === "string" &&
    c.proof.length < 8192
  );
}

/**
 * Does this certificate prove its machine belongs to the GitHub user it names? True only
 * when the SSH signature is valid and was made by a key GitHub currently lists for them.
 */
export async function verifyCert(cert: unknown, directory: KeyDirectory): Promise<boolean> {
  if (!isCert(cert)) return false;
  const { proof, ...body } = cert;
  const signer = verifySshSignature(proof, certMessage(body), SSH_NAMESPACE);
  if (!signer) return false;
  const keys = await directory.keysFor(cert.github);
  return keys?.includes(signer) ?? false;
}

function sshKeygen(): string {
  const candidates = [
    "ssh-keygen",
    "C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe",
    "C:\\Program Files\\Git\\usr\\bin\\ssh-keygen.exe",
  ];
  for (const candidate of candidates) {
    if (candidate === "ssh-keygen" || existsSync(candidate)) {
      const probe = spawnSync(candidate, ["-?"], { stdio: "ignore", windowsHide: true });
      if (!probe.error) return candidate;
    }
  }
  throw new Error("ssh-keygen was not found. Install OpenSSH (it ships with Git).");
}

/**
 * Create the certificate by asking ssh-keygen to sign with `keyPath`. Accepts a private key
 * file, or a public key file whose private half is in the SSH agent. May prompt for a
 * passphrase on the terminal.
 */
export function signCert(identity: Identity, github: string, keyPath: string): Cert {
  const body = {
    v: 1 as const,
    github,
    sign: identity.publicKey,
    box: identity.boxPublicKey,
    issuedAt: Date.now(),
  };
  const usesAgent = keyPath.endsWith(".pub");
  const result = spawnSync(
    sshKeygen(),
    ["-Y", "sign", "-n", SSH_NAMESPACE, ...(usesAgent ? ["-U"] : []), "-f", keyPath],
    { input: certMessage(body), stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const proof = result.stdout?.toString("utf8") ?? "";
  if (result.status !== 0 || !proof.includes("BEGIN SSH SIGNATURE")) {
    const detail = result.stderr?.toString("utf8").trim();
    throw new Error(
      `ssh-keygen could not sign with that key.${
        detail
          ? `
${detail}`
          : ""
      }`,
    );
  }
  return { ...body, proof };
}
