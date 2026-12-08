// store.js — reads and writes the JSON files in /data. There's no database.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "data");

// Read a data file. If it doesn't exist yet, return the fallback.
export function load(name, fallback) {
  const file = path.join(DATA_DIR, name);
  if (!fs.existsSync(file) && fallback !== undefined) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Write to a temp file, then rename, so a crash can't leave half a file behind.
export function save(name, data) {
  const file = path.join(DATA_DIR, name);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}
