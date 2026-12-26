#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCargoVersion, syncVersionCopies } from './version.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try {
  const version = readCargoVersion(ROOT);
  const changed = syncVersionCopies(ROOT, version);
  console.log(`[version] Cargo.toml = ${version}${changed.length ? `；已同步 ${changed.join(', ')}` : '；派生副本已一致'}`);
} catch (error) {
  console.error(`[version] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
