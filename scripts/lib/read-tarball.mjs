import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

function nulTerminated(buf) {
  const end = buf.indexOf(0);
  return buf.subarray(0, end === -1 ? buf.length : end).toString('utf8');
}

export function listTarEntries(tgzPath) {
  const tar = gunzipSync(readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const name = nulTerminated(header.subarray(0, 100));
    if (!name) break; // end-of-archive zero block

    const size = parseInt(
      nulTerminated(header.subarray(124, 136)).trim() || '0',
      8,
    );
    const prefix = nulTerminated(header.subarray(345, 500));
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataStart = offset + 512;

    entries.push(fullName);
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function readTarEntry(tgzPath, entryName) {
  const tar = gunzipSync(readFileSync(tgzPath));
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    const name = nulTerminated(header.subarray(0, 100));
    if (!name) break; // end-of-archive zero block

    const size = parseInt(
      nulTerminated(header.subarray(124, 136)).trim() || '0',
      8,
    );
    const prefix = nulTerminated(header.subarray(345, 500));
    const fullName = prefix ? `${prefix}/${name}` : name;
    const dataStart = offset + 512;

    if (fullName === entryName) {
      return tar.subarray(dataStart, dataStart + size);
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw new Error(`Entry ${entryName} not found in ${tgzPath}`);
}

export function hasTarEntry(tgzPath, entryName) {
  return listTarEntries(tgzPath).includes(entryName);
}

export function readPackageJsonFromTarball(tgzPath) {
  return JSON.parse(
    readTarEntry(tgzPath, 'package/package.json').toString('utf8'),
  );
}

export function assertNoWorkspaceProtocol(manifest, label) {
  const hits = [];
  const walk = (value, path) => {
    if (typeof value === 'string' && value.includes('workspace:')) {
      hits.push(`${path}=${value}`);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        walk(child, `${path}.${key}`);
      }
    }
  };
  walk(manifest, label);
  if (hits.length) {
    throw new Error(
      `workspace: protocol left in packed manifest:\n${hits.join('\n')}`,
    );
  }
}
