import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * Verification of OpenSSH signatures (the SSHSIG format written by `ssh-keygen -Y sign`).
 * Signing is left to ssh-keygen, which knows about agents and passphrases. Verifying is
 * done here, in process, because it runs on untrusted input from other machines.
 *
 * Supported key types: ssh-ed25519, ssh-rsa, ecdsa-sha2-nistp256/384/521. Hardware-backed
 * `sk-` keys are not supported yet.
 */

class Reader {
  private at = 0;
  constructor(private readonly buffer: Buffer) {}

  bytes(length: number): Buffer {
    if (length < 0 || this.at + length > this.buffer.length) throw new Error("truncated");
    const out = this.buffer.subarray(this.at, this.at + length);
    this.at += length;
    return out;
  }

  uint32(): number {
    return this.bytes(4).readUInt32BE(0);
  }

  string(): Buffer {
    return this.bytes(this.uint32());
  }

  get done(): boolean {
    return this.at === this.buffer.length;
  }
}

function sshString(value: Buffer | string): Buffer {
  const body = typeof value === "string" ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  return Buffer.concat([length, body]);
}

const b64url = (bytes: Buffer) => bytes.toString("base64url");

/** Multi-precision integers carry a leading zero byte when the top bit is set. */
function unsigned(mpint: Buffer): Buffer {
  let start = 0;
  while (start < mpint.length - 1 && mpint[start] === 0) start++;
  return mpint.subarray(start);
}

const CURVES: Record<string, { crv: string; size: number; hash: string }> = {
  nistp256: { crv: "P-256", size: 32, hash: "sha256" },
  nistp384: { crv: "P-384", size: 48, hash: "sha384" },
  nistp521: { crv: "P-521", size: 66, hash: "sha512" },
};

interface ParsedKey {
  type: string;
  key: KeyObject;
  curve?: { size: number; hash: string };
}

function parseKeyBlob(blob: Buffer): ParsedKey {
  const reader = new Reader(blob);
  const type = reader.string().toString("ascii");
  if (type === "ssh-ed25519") {
    const jwk = { kty: "OKP", crv: "Ed25519", x: b64url(reader.string()) };
    return { type, key: createPublicKey({ key: jwk, format: "jwk" }) };
  }
  if (type === "ssh-rsa") {
    const e = unsigned(reader.string());
    const n = unsigned(reader.string());
    const jwk = { kty: "RSA", e: b64url(e), n: b64url(n) };
    return { type, key: createPublicKey({ key: jwk, format: "jwk" }) };
  }
  if (type.startsWith("ecdsa-sha2-")) {
    const curve = CURVES[reader.string().toString("ascii")];
    const point = reader.string();
    if (!curve || point[0] !== 4 || point.length !== 1 + 2 * curve.size) {
      throw new Error("unsupported curve");
    }
    const jwk = {
      kty: "EC",
      crv: curve.crv,
      x: b64url(point.subarray(1, 1 + curve.size)),
      y: b64url(point.subarray(1 + curve.size)),
    };
    return { type, key: createPublicKey({ key: jwk, format: "jwk" }), curve };
  }
  throw new Error(`unsupported key type ${type}`);
}

/**
 * Canonical form of a public key line (`<type> <base64>`, comment dropped), or null if it
 * is not a key this module can verify with.
 */
export function normalizeSshKey(line: string): string | null {
  const [type, body] = line.trim().split(/\s+/);
  if (!type || !body) return null;
  try {
    const blob = Buffer.from(body, "base64");
    if (parseKeyBlob(blob).type !== type) return null;
    return `${type} ${blob.toString("base64")}`;
  } catch {
    return null;
  }
}

function leftPad(value: Buffer, size: number): Buffer {
  const trimmed = unsigned(value);
  if (trimmed.length > size) throw new Error("integer too large");
  return Buffer.concat([Buffer.alloc(size - trimmed.length), trimmed]);
}

/**
 * Check an armored SSH signature over `message` in `namespace`. Returns the canonical form
 * of the key that made it, or null if the signature is invalid or unsupported. The caller
 * decides whether that key is one it trusts.
 */
export function verifySshSignature(
  armored: string,
  message: Buffer,
  namespace: string,
): string | null {
  try {
    const match = armored.match(
      /-----BEGIN SSH SIGNATURE-----([A-Za-z0-9+/=\s]+)-----END SSH SIGNATURE-----/,
    );
    if (!match?.[1]) return null;
    const reader = new Reader(Buffer.from(match[1].replace(/\s+/g, ""), "base64"));
    if (reader.bytes(6).toString("ascii") !== "SSHSIG" || reader.uint32() !== 1) return null;
    const keyBlob = reader.string();
    const signedNamespace = reader.string().toString("utf8");
    const reserved = reader.string();
    const hashName = reader.string().toString("ascii");
    const signature = new Reader(reader.string());
    if (!reader.done || signedNamespace !== namespace) return null;
    if (hashName !== "sha256" && hashName !== "sha512") return null;

    const signed = Buffer.concat([
      Buffer.from("SSHSIG"),
      sshString(namespace),
      sshString(reserved),
      sshString(hashName),
      sshString(createHash(hashName).update(message).digest()),
    ]);
    const parsed = parseKeyBlob(keyBlob);
    const sigType = signature.string().toString("ascii");
    const sigBytes = signature.string();

    let ok = false;
    if (parsed.type === "ssh-ed25519") {
      ok = sigType === "ssh-ed25519" && verify(null, signed, parsed.key, sigBytes);
    } else if (parsed.type === "ssh-rsa") {
      const digest = { "rsa-sha2-512": "sha512", "rsa-sha2-256": "sha256" }[sigType];
      ok = !!digest && verify(digest, signed, parsed.key, sigBytes);
    } else if (parsed.curve) {
      const parts = new Reader(sigBytes);
      const r = leftPad(parts.string(), parsed.curve.size);
      const s = leftPad(parts.string(), parsed.curve.size);
      ok =
        sigType === parsed.type &&
        verify(
          parsed.curve.hash,
          signed,
          { key: parsed.key, dsaEncoding: "ieee-p1363" },
          Buffer.concat([r, s]),
        );
    }
    return ok ? `${parsed.type} ${keyBlob.toString("base64")}` : null;
  } catch {
    return null;
  }
}
