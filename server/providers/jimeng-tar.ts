// RAI-47: read the official Jimeng guide archive (`skill.tar.gz`) without starting any other program.
//
// Rainbow-only file. Pure code, Node built-ins only. It applies the same safety rules as the official installer script:
// every entry must sit under `dreamina-canvas-cli/`, no `.`/`..` parts, no backslash or colon, and only plain files and
// folders are allowed (no links or devices). GNU long names (`L`) and pax `path` records are read, then checked by the same rules.
// Anything else rejects the whole archive.
import { gunzipSync } from 'node:zlib';

export interface SkillEntry { path: string; dir: boolean; data: Buffer }

const MAX_ENTRIES = 2000;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const ROOT = 'dreamina-canvas-cli';

function field(block: Buffer, start: number, end: number): string {
  const slice = block.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8');
}

export function safeSkillPath(name: string): boolean {
  if (name !== ROOT && !name.startsWith(`${ROOT}/`)) return false;
  if (/[\\:\0]/.test(name)) return false;
  return name.split('/').every((part) => part !== '.' && part !== '..' && part !== '');
}

/** Returns the entries of the archive, or throws when it breaks any rule above. */
export function parseSkillArchive(gz: Buffer): SkillEntry[] {
  const tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES + 1024 * 1024 });
  const entries: SkillEntry[] = [];
  let total = 0;
  let offset = 0;
  let longName: string | undefined; // set by a GNU `L` or pax `x` record for the entry that follows
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const posix = header.subarray(257, 263).toString('latin1') === 'ustar\0';
    const prefix = posix ? field(header, 345, 500) : '';
    const raw = field(header, 0, 100);
    const type = String.fromCharCode(header[156] || 0x30);
    const size = Number.parseInt(field(header, 124, 136).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('bad size');
    const start = offset + 512;
    if (start + size > tar.length) throw new Error('truncated');
    const body = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = field(body, 0, body.length); continue; }
    if (type === 'x') {
      for (const record of body.toString('utf8').split('\n')) {
        const m = /^\d+ path=(.*)$/.exec(record);
        if (m) longName = m[1];
      }
      continue;
    }
    if (type === 'g') continue;
    const name = (longName ?? (prefix ? `${prefix}/${raw}` : raw)).replace(/\/+$/, '');
    longName = undefined;
    if (type !== '0' && type !== '5') throw new Error('unsupported entry type');
    if (!safeSkillPath(name)) throw new Error('unsafe path');
    if (type === '5' && size !== 0) throw new Error('bad folder');
    total += size;
    if (total > MAX_UNPACKED_BYTES || entries.length >= MAX_ENTRIES) throw new Error('archive too large');
    entries.push({ path: name, dir: type === '5', data: Buffer.from(body) });
  }
  if (!entries.some((entry) => entry.path === `${ROOT}/SKILL.md` && !entry.dir)) throw new Error('missing SKILL.md');
  return entries;
}
