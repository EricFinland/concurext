import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";

/**
 * Trust model (ADR 0007):
 *
 * - The member list is a list of GitHub usernames in `concurext.toml`, committed to the repo.
 * - A machine proves which GitHub user it belongs to with a certificate: its own public keys
 *   signed by an SSH key that GitHub lists for that user (see github.ts).
 * - Each published snapshot is encrypted with a fresh key, and that key is wrapped
 *   separately for every current member's machine. There is no shared team key, so removing
 *   a member is just no longer wrapping for them.
 * - The relay sees ciphertext, opaque ids and sizes. The channel id and the certificates
 *   are protected with a secret that lives in the repo, so the relay operator learns
 *   neither the repository nor the usernames.
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");

// --- repo identity ----------------------------------------------------------

/**
 * `git@github.com:Owner/Repo.git`, `https://github.com/owner/repo` and
 * `ssh://git@github.com/owner/repo.git` all name the same repository.
 */
export function normalizeOrigin(url: string): string {
  let text = url.trim();
  const scp = text.match(/^[\w.-]+@([\w.-]+):(.+)$/);
  if (scp) text = `${scp[1]}/${scp[2]}`;
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]+@/, "");
  text = text.replace(/^([\w.-]+):\d+\//, "$1/");
  return text
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

export function originHash(url: string): string {
  return createHash("sha256")
    .update(`origin:${normalizeOrigin(url)}`)
    .digest("hex")
    .slice(0, 32);
}

/** `owner/repo` when the origin is on github.com, otherwise null. */
export function githubRepo(url: string): { owner: string; repo: string } | null {
  const match = normalizeOrigin(url).match(/^github\.com\/([^/]+)\/([^/]+)$/);
  return match?.[1] && match[2] ? { owner: match[1], repo: match[2] } : null;
}

function derive(secret: string, purpose: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), `concurext/${purpose}`, 32),
  );
}

/** Opaque to anyone who cannot read the repo's `concurext.toml`, including the relay. */
export function channelId(teamId: string, repoOriginHash: string): string {
  return createHmac("sha256", derive(teamId, "channel")).update(repoOriginHash).digest("hex");
}

export function newTeamId(): string {
  return b64(randomBytes(18));
}

// --- member identity --------------------------------------------------------

/** Proof that a machine belongs to a GitHub user. Built and checked in github.ts. */
export interface Cert {
  v: 1;
  /** GitHub login, as the user typed it. Compared case-insensitively. */
  github: string;
  /** This machine's Ed25519 signing key. */
  sign: string;
  /** This machine's X25519 key, used to wrap snapshot keys for it. */
  box: string;
  issuedAt: number;
  /** Armored SSH signature over `certMessage`, made with a key on the GitHub account. */
  proof: string;
}

export interface Identity {
  /** Self-certifying: a hash of the signing public key. */
  member: string;
  publicKey: string;
  privateKey: string;
  boxPublicKey: string;
  boxPrivateKey: string;
  /** Present once `concurext login` has run. */
  cert?: Cert;
}

export function memberIdFor(publicKey: string): string {
  return createHash("sha256").update(unb64(publicKey)).digest("hex").slice(0, 32);
}

export function newIdentity(): Identity {
  const signing = generateKeyPairSync("ed25519");
  const box = generateKeyPairSync("x25519");
  const publicKey = b64(signing.publicKey.export({ type: "spki", format: "der" }));
  return {
    member: memberIdFor(publicKey),
    publicKey,
    privateKey: b64(signing.privateKey.export({ type: "pkcs8", format: "der" })),
    boxPublicKey: b64(box.publicKey.export({ type: "spki", format: "der" })),
    boxPrivateKey: b64(box.privateKey.export({ type: "pkcs8", format: "der" })),
  };
}

/** The exact bytes a certificate's SSH signature covers. */
export function certMessage(cert: Omit<Cert, "proof">): Buffer {
  return Buffer.from(
    `concurext identity v${cert.v}\ngithub:${cert.github.toLowerCase()}\n` +
      `sign:${cert.sign}\nbox:${cert.box}\nissued:${cert.issuedAt}\n`,
  );
}

// --- envelopes --------------------------------------------------------------

/** What travels through the relay. */
export interface Envelope {
  channel: string;
  member: string;
  /** Sender's signing key. The member id is its hash, so the relay can check ownership. */
  pub: string;
  /** Strictly increasing per member. Older envelopes are ignored (replay protection). */
  seq: number;
  /** The sender's certificate, encrypted so only people with repo access can read it. */
  hello: string;
  /** Ephemeral X25519 key used to wrap the snapshot key for each recipient. */
  eph: string;
  /** Member id to the snapshot key wrapped for that member. */
  recipients: Record<string, string>;
  data: string;
  sig: string;
}

export interface Recipient {
  member: string;
  box: string;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function signedBytes(e: Omit<Envelope, "sig">): Buffer {
  const recipients = Object.keys(e.recipients)
    .sort()
    .map((member) => `${member}=${e.recipients[member]}`)
    .join(",");
  return Buffer.from(
    [
      "concurext-v2",
      e.channel,
      e.member,
      e.pub,
      e.seq,
      digest(e.hello),
      e.eph,
      digest(recipients),
      digest(e.data),
    ].join("\n"),
  );
}

function aesSeal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function aesOpen(key: Buffer, sealed: Buffer, aad: string): Buffer {
  if (sealed.length < 28) throw new Error("too short");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([
    decipher.update(sealed.subarray(12, sealed.length - 16)),
    decipher.final(),
  ]);
}

function wrapKey(ephPrivate: string | null, ephPublic: string, box: string, boxPrivate?: string) {
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: unb64(ephPrivate ?? (boxPrivate as string)),
      type: "pkcs8",
      format: "der",
    }),
    publicKey: createPublicKey({
      key: unb64(ephPrivate ? box : ephPublic),
      type: "spki",
      format: "der",
    }),
  });
  const salt = createHash("sha256").update(`${ephPublic}\n${box}`).digest();
  return Buffer.from(hkdfSync("sha256", shared, salt, "concurext/wrap", 32));
}

export function seal(
  identity: Identity,
  teamId: string,
  channel: string,
  seq: number,
  payload: unknown,
  recipients: Recipient[],
): Envelope {
  if (!identity.cert) throw new Error("not signed in");
  const context = `${channel}\n${identity.member}\n${seq}`;
  const contentKey = randomBytes(32);
  const eph = generateKeyPairSync("x25519");
  const ephPublic = b64(eph.publicKey.export({ type: "spki", format: "der" }));
  const ephPrivate = b64(eph.privateKey.export({ type: "pkcs8", format: "der" }));

  const wrapped: Record<string, string> = {};
  for (const recipient of recipients) {
    try {
      const key = wrapKey(ephPrivate, ephPublic, recipient.box);
      wrapped[recipient.member] = b64(aesSeal(key, contentKey, `${context}\n${recipient.member}`));
    } catch {
      // A malformed key from one member must not stop the others from being served.
    }
  }
  const body = aesSeal(contentKey, Buffer.from(JSON.stringify(payload), "utf8"), context);
  const unsigned = {
    channel,
    member: identity.member,
    pub: identity.publicKey,
    seq,
    hello: b64(
      aesSeal(derive(teamId, "hello"), Buffer.from(JSON.stringify(identity.cert)), context),
    ),
    eph: ephPublic,
    recipients: wrapped,
    data: b64(body),
  };
  const key = createPrivateKey({ key: unb64(identity.privateKey), type: "pkcs8", format: "der" });
  return { ...unsigned, sig: b64(sign(null, signedBytes(unsigned), key)) };
}

function isEnvelope(value: unknown): value is Envelope {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  const strings = ["channel", "member", "pub", "hello", "eph", "data", "sig"];
  if (!strings.every((field) => typeof e[field] === "string")) return false;
  if (typeof e.seq !== "number" || !Number.isSafeInteger(e.seq)) return false;
  if (!e.recipients || typeof e.recipients !== "object" || Array.isArray(e.recipients))
    return false;
  const entries = Object.entries(e.recipients as Record<string, unknown>);
  return entries.length <= 500 && entries.every(([, v]) => typeof v === "string");
}

/**
 * The check the relay can do without any secret: the envelope is well formed, the member id
 * matches the signing key, and the signature covers every field. This stops anyone from
 * overwriting or altering another member's stored state.
 */
export function verifyEnvelope(value: unknown): value is Envelope {
  if (!isEnvelope(value)) return false;
  try {
    if (memberIdFor(value.pub) !== value.member) return false;
    const key = createPublicKey({ key: unb64(value.pub), type: "spki", format: "der" });
    const { sig, ...unsigned } = value;
    return verify(null, signedBytes(unsigned), key, unb64(sig));
  } catch {
    return false;
  }
}

/** The sender's certificate, readable by anyone who has the repo's team id. Not yet trusted. */
export function readHello(teamId: string, envelope: Envelope): Cert | null {
  try {
    const context = `${envelope.channel}\n${envelope.member}\n${envelope.seq}`;
    const cert = JSON.parse(
      aesOpen(derive(teamId, "hello"), unb64(envelope.hello), context).toString("utf8"),
    ) as Cert;
    const fields = [cert.github, cert.sign, cert.box, cert.proof];
    if (cert.v !== 1 || !fields.every((f) => typeof f === "string")) return null;
    if (typeof cert.issuedAt !== "number") return null;
    // The certificate must be for the key that signed this envelope.
    return cert.sign === envelope.pub ? cert : null;
  } catch {
    return null;
  }
}

/**
 * Decrypt a snapshot addressed to this machine. Returns undefined when the envelope was not
 * wrapped for us (the sender does not know us yet, or we are no longer a member) or does
 * not decrypt.
 */
export function open(identity: Identity, envelope: Envelope): unknown {
  const wrapped = envelope.recipients[identity.member];
  if (!wrapped) return undefined;
  try {
    const context = `${envelope.channel}\n${envelope.member}\n${envelope.seq}`;
    const key = wrapKey(null, envelope.eph, identity.boxPublicKey, identity.boxPrivateKey);
    const contentKey = aesOpen(key, unb64(wrapped), `${context}\n${identity.member}`);
    return JSON.parse(aesOpen(contentKey, unb64(envelope.data), context).toString("utf8"));
  } catch {
    return undefined;
  }
}
