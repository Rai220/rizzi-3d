// Minimal browser shims so three.js loaders and the Avatar runtime work in Node (no rendering).
import fs from 'node:fs';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '..');
globalThis.self = globalThis;
globalThis.createImageBitmap = async () => ({ width: 4, height: 4, close() {} });
globalThis.ProgressEvent = class { constructor(t, o) { Object.assign(this, o, { type: t }); } };
globalThis.document = { createElementNS: () => ({ style: {} }) };
const realFetch = globalThis.fetch;
// http://rizzi.local/<path> is served from public/, http://rizzi.fs/<abs path> from disk
globalThis.fetch = async (url, opts) => {
  const u = String(url.url ?? url);
  if (u.startsWith('http://rizzi.local/')) return new Response(fs.readFileSync(path.join(root, 'public', u.slice(19))), { status: 200 });
  if (u.startsWith('http://rizzi.fs/')) return new Response(fs.readFileSync(decodeURIComponent(u.slice(15))), { status: 200 });
  return realFetch(url, opts);
};
export const LOCAL = 'http://rizzi.local/';
export const fsUrl = (p) => 'http://rizzi.fs' + path.resolve(p).split('/').map(encodeURIComponent).join('/');
