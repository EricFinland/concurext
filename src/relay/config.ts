import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { concurextHome } from "../util/paths.js";
import { type Identity, memberIdFor, newIdentity } from "./crypto.js";

export function identityPath(): string {
  return path.join(concurextHome(), "identity.json");
}

/** Private keys live in a file only its owner can read (where the platform supports modes). */
export function saveIdentity(identity: Identity): void {
  const file = identityPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Not supported everywhere. The directory is in the user's home either way.
  }
}

export function loadIdentity(): Identity | null {
  if (!existsSync(identityPath())) return null;
  try {
    const saved = JSON.parse(readFileSync(identityPath(), "utf8")) as Identity;
    const complete =
      saved.publicKey && saved.privateKey && saved.boxPublicKey && saved.boxPrivateKey;
    return complete && memberIdFor(saved.publicKey) === saved.member ? saved : null;
  } catch {
    return null;
  }
}

/** This machine's keys, created on first use. */
export function loadOrCreateIdentity(): Identity {
  const existing = loadIdentity();
  if (existing) return existing;
  const identity = newIdentity();
  saveIdentity(identity);
  return identity;
}
