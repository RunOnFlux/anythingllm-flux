#!/usr/bin/env node
// Reads an upstream AnythingLLM release from GitHub and Docker Hub, and optionally pins the
// Dockerfile to it.
//
//   node scripts/upstream.mjs current          the release the Dockerfile pins
//   node scripts/upstream.mjs latest           the newest stable release that has its image on
//                                              Docker Hub (a release whose image is not pushed
//                                              yet reports the current one, to try again later)
//   node scripts/upstream.mjs info <version>   digest and compressed size of that image
//   node scripts/upstream.mjs apply <version>  rewrite the Dockerfile pins
//
// Nothing is pulled: the registry is read through its API.
import { readFileSync, writeFileSync } from 'node:fs';

const REPO = 'Mintplex-Labs/anything-llm';
const IMAGE = 'mintplexlabs/anythingllm';
const DOCKERFILE = new URL('../Dockerfile', import.meta.url);
const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

async function get(url, headers = {}) {
  const res = await fetch(url, { headers: { 'user-agent': 'anythingllm-flux', ...headers } });
  return res;
}
async function getJson(url, headers = {}) {
  const res = await get(url, headers);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function registryAuth() {
  const { token } = await getJson(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${IMAGE}:pull`);
  return { authorization: `Bearer ${token}` };
}

async function latestRelease() {
  const headers = process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  const rel = await getJson(`https://api.github.com/repos/${REPO}/releases/latest`, headers);
  if (rel.prerelease || rel.draft) throw new Error(`latest release ${rel.tag_name} is not stable`);
  const version = rel.tag_name.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`unexpected tag ${rel.tag_name}`);
  return version;
}

async function info(version) {
  const auth = await registryAuth();
  const res = await get(`https://registry-1.docker.io/v2/${IMAGE}/manifests/${version}`, { ...auth, accept: INDEX });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${IMAGE}:${version}: HTTP ${res.status}`);
  const digest = res.headers.get('docker-content-digest');
  const index = await res.json();
  const amd64 = (index.manifests ?? []).find((m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64');
  if (!amd64) throw new Error(`${version} has no linux/amd64 image`);
  const manifest = await getJson(`https://registry-1.docker.io/v2/${IMAGE}/manifests/${amd64.digest}`, { ...auth, accept: MANIFEST });
  const out = {
    ANYTHINGLLM_VERSION: version,
    UPSTREAM_DIGEST: digest,
    UPSTREAM_COMPRESSED_MB: String(Math.round(manifest.layers.reduce((s, l) => s + l.size, 0) / 1e6)),
  };
  for (const [k, v] of Object.entries(out)) if (!v) throw new Error(`${version}: could not read ${k}`);
  return out;
}

function current() {
  const m = readFileSync(DOCKERFILE, 'utf8').match(/^ARG ANYTHINGLLM_VERSION=(\S+)$/m);
  if (!m) throw new Error('Dockerfile has no ARG ANYTHINGLLM_VERSION=');
  return m[1];
}

function apply(values) {
  let text = readFileSync(DOCKERFILE, 'utf8');
  const set = (re, line) => {
    if (!re.test(text)) throw new Error(`Dockerfile: no line matching ${re}`);
    text = text.replace(re, line);
  };
  set(/^ARG ANYTHINGLLM_VERSION=\S+$/m, `ARG ANYTHINGLLM_VERSION=${values.ANYTHINGLLM_VERSION}`);
  set(/^ARG UPSTREAM_DIGEST=\S+$/m, `ARG UPSTREAM_DIGEST=${values.UPSTREAM_DIGEST}`);
  writeFileSync(DOCKERFILE, text);
}

const [cmd, arg] = process.argv.slice(2);
const print = (o) => console.log(Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n'));
try {
  if (cmd === 'current') console.log(current());
  else if (cmd === 'latest') {
    const v = await latestRelease();
    if (v !== current() && !(await info(v))) {
      console.error(`${v} is released but ${IMAGE}:${v} is not on Docker Hub yet`);
      console.log(current());
    } else console.log(v);
  } else if (cmd === 'info' && arg) {
    const v = await info(arg);
    if (!v) throw new Error(`${IMAGE}:${arg} is not on Docker Hub`);
    print(v);
  } else if (cmd === 'apply' && arg) {
    const v = await info(arg);
    if (!v) throw new Error(`${IMAGE}:${arg} is not on Docker Hub`);
    apply(v); print(v);
  } else { console.error('usage: upstream.mjs current | latest | info <version> | apply <version>'); process.exit(2); }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
