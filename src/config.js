import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(filePath = process.env.AVATAR_CONFIG || path.join(ROOT, 'avatar.config.json')) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Could not read avatar config ${filePath}: ${error.message}`);
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Avatar config ${filePath} is not valid JSON: ${error.message}`);
  }
  if (!config || typeof config !== 'object') {
    throw new Error('Avatar config must be a JSON object');
  }
  if (!config.model || typeof config.model.url !== 'string' || !config.model.url) {
    throw new Error('Avatar config needs model.url');
  }
  return config;
}
