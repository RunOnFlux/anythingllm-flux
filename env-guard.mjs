// AnythingLLM keeps its settings, model API keys included, in /app/server/.env as plain text.
// On Flux that file would sit in the synced volume, so every standby node and every backup would
// carry the keys in the clear. This guard keeps the file encrypted at rest instead:
//
//   at rest   $STORAGE_DIR/.env.enc        AES-256-GCM, key from ANYTHINGLLM_FLUX_KEY (spec env)
//             $STORAGE_DIR/.env.enc.bak    a second, identical copy (written after the first)
//   in use    /dev/shm/anythingllm-flux/.env  (RAM only, symlinked from /app/server/.env)
//
// The plain file exists only while AnythingLLM reads it (at start) or has just rewritten it
// (after a settings change): the guard encrypts it and deletes it again. The key never reaches
// AnythingLLM's environment, core dumps are off, and nothing here logs a value.
//
// Never blocks and never deletes: an unreadable file (a wrong key, a damaged copy) is set aside
// under a dated name and AnythingLLM starts with fresh settings, so a failover never leaves the
// app down. Documents and chats live in the database and are not touched.

import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const STORAGE = process.env.STORAGE_DIR || '/app/server/storage';
const ENC = join(STORAGE, '.env.enc');
const BAK = `${ENC}.bak`;
const RAM_DIR = '/dev/shm/anythingllm-flux';
const PLAIN = join(RAM_DIR, '.env');
const TEMPLATE = '/app/server/.env.template';
const PORT = process.env.SERVER_PORT || '3001';
const MAGIC = 'AFLX1.';
const AAD = Buffer.from('anythingllm-flux/env/v1');
const POLL_MS = 500;

const log = (msg) => console.log(`[flux-env] ${msg}`);

const keyFrom = (name) => {
  const v = (process.env[name] || '').trim();
  if (!v) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(v)) { log(`${name} is not 64 hex characters, ignored`); return null; }
  return Buffer.from(v, 'hex');
};

const KEY = keyFrom('ANYTHINGLLM_FLUX_KEY');
const OLD_KEY = keyFrom('ANYTHINGLLM_FLUX_KEY_PREVIOUS');
if (!KEY) {
  // Without a key there is nothing to encrypt with. Refusing here is the only stop in this file:
  // it happens before anything is read or written, so no settings are at risk.
  log('ANYTHINGLLM_FLUX_KEY (64 hex characters) is required; not starting');
  process.exit(64);
}

const encrypt = (plain, key = KEY) => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(AAD);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return MAGIC + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
};

const decrypt = (text, key) => {
  if (!text.startsWith(MAGIC)) throw new Error('not an encrypted settings file');
  const raw = Buffer.from(text.slice(MAGIC.length), 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAAD(AAD);
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
};

/** Write next to the target, flush, then rename: a reader (or Syncthing) never sees half a file. */
const atomicWrite = (path, data, mode = 0o600) => {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w', mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
};

const sha = (b) => createHash('sha256').update(b).digest('hex');

/** The current settings, from the first copy that opens with a key we hold. */
const load = () => {
  for (const path of [ENC, BAK]) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    for (const [key, which] of [[KEY, 'key'], [OLD_KEY, 'previous key']]) {
      if (!key) continue;
      try {
        const plain = decrypt(text, key);
        if (path !== ENC || key !== KEY) log(`settings opened from ${path === ENC ? 'the main copy' : 'the backup copy'} with the ${which}`);
        return { plain, rewrite: path !== ENC || key !== KEY };
      } catch { /* try the next key or copy */ }
    }
  }
  if (existsSync(ENC) || existsSync(BAK)) {
    // Unreadable with every key we hold. Set the copies aside, never delete them.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const path of [ENC, BAK]) if (existsSync(path)) renameSync(path, `${path}.unreadable-${stamp}`);
    log(`saved settings could not be decrypted with the key in the spec; kept as .env.enc*.unreadable-${stamp}, starting with fresh settings`);
  } else {
    log('first start: fresh settings');
  }
  return { plain: existsSync(TEMPLATE) ? readFileSync(TEMPLATE) : Buffer.from(''), rewrite: true };
};

let lastHash = null;
/** Encrypt the RAM copy into the volume when it changed: two identical copies, one after the
 * other, so a damaged one never costs a change. */
const save = (plain) => {
  const h = sha(plain);
  if (h === lastHash) return false;
  const data = encrypt(plain);
  atomicWrite(ENC, data);
  atomicWrite(BAK, data);
  lastHash = h;
  return true;
};

mkdirSync(STORAGE, { recursive: true });
mkdirSync(RAM_DIR, { recursive: true, mode: 0o700 });
const { plain, rewrite } = load();
if (rewrite) { lastHash = null; save(plain); } else lastHash = sha(plain);
atomicWrite(PLAIN, plain);

// AnythingLLM's processes: no key in their environment, no core dumps.
const env = { ...process.env };
delete env.ANYTHINGLLM_FLUX_KEY;
delete env.ANYTHINGLLM_FLUX_KEY_PREVIOUS;
const cmd = process.argv.slice(2);
const child = spawn('/bin/bash', ['-c', 'ulimit -c 0; exec "$@"', 'anythingllm', ...cmd], { env, stdio: 'inherit' });

let ready = false;
const readPlain = () => { try { return readFileSync(PLAIN); } catch { return null; } };
const sweep = () => {
  const now = readPlain();
  if (!now) return;
  const again = readPlain();
  if (!again || sha(now) !== sha(again)) return; // mid-write: next poll
  try {
    if (save(now)) log('settings changed: encrypted');
  } catch (e) {
    // Keep the RAM copy: deleting it now would lose the change. The next poll tries again.
    log(`could not write the encrypted settings (${e.code || e.message}); retrying`);
    return;
  }
  if (ready) { try { unlinkSync(PLAIN); } catch { /* already gone */ } }
};

// Every dotenv read happens while the server and the collector load, before the server answers.
// From then on the plain copy is only ever a fresh write by AnythingLLM.
const waitReady = async () => {
  while (!ready && child.exitCode === null) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) { ready = true; await new Promise((res) => setTimeout(res, 3000)); sweep(); log('ready: plain settings removed from RAM'); }
    } catch { /* not up yet */ }
    if (!ready) await new Promise((res) => setTimeout(res, 1000));
  }
};
waitReady();
const timer = setInterval(sweep, POLL_MS);

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => {
  clearInterval(timer);
  sweep();
  try { unlinkSync(PLAIN); } catch { /* gone */ }
  process.exit(code ?? (signal ? 128 + 15 : 1));
});
