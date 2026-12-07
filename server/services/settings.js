// @ts-check
import { dbApi } from '../db.js';
import { normalizeProviderName } from './providers/base.js';

/** @typedef {import('../../types/contracts.js').SettingKey} SettingKey */
/** @typedef {{ getPref?: (k: string) => unknown, setPref?: (k: string, v: string) => unknown, delPref?: (k: string) => unknown }} SettingsDb */
/** @typedef {{ db?: SettingsDb, env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} SettingsScope */

/** @type {readonly SettingKey[]} */
export const KEYS = [
  'adaptive_volume_enabled',
  'volume_safe_max',
  'like_target_listid',
  'like_target_name',
  'fish_api_key',
  'fish_voice_id',
  'weather_enabled',
  'openweather_api_key',
  'openweather_city',
  'ui_theme',
  'global_hotkey',
  'hotkey_media_key',
  'close_to_tray',
  'always_on_top_mini',
  'playback_quality',
  'music_provider',
];

/** @type {Partial<Record<SettingKey, string>>} */
export const DEFAULTS = {
  adaptive_volume_enabled: 'true',
  volume_safe_max: '85',
  weather_enabled: 'true',
  ui_theme: 'auto',
  global_hotkey: 'CTRL+ALT+K',
  hotkey_media_key: 'false',
  close_to_tray: 'true',
  always_on_top_mini: 'true',
  playback_quality: 'flac',
  music_provider: 'multi',
};

/** @type {Set<string>} */
const SENSITIVE = new Set(['openweather_api_key', 'fish_api_key']);

/** @param {string} key */
function envNamesFor(key) {
  return [key.toUpperCase()];
}

/** @param {string} key */
export function isSensitive(key) {
  return SENSITIVE.has(key);
}

/**
 * @param {string} key
 * @param {SettingsScope} [scope]
 */
export function get(key, { db = dbApi, env = process.env } = {}) {
  if (!/** @type {readonly string[]} */ (KEYS).includes(key)) return '';
  const pref = db?.getPref?.(key);
  if (pref != null && pref !== '') return String(pref);
  for (const name of envNamesFor(key)) {
    const val = env?.[name];
    if (val != null && val !== '') return val;
  }
  return '';
}

/**
 * @param {string} key
 * @param {SettingsScope} [scope]
 */
export function getWithDefault(key, scope = {}) {
  const val = get(key, scope);
  return val !== '' ? val : (DEFAULTS[/** @type {SettingKey} */ (key)] ?? '');
}

/**
 * @param {string} key
 * @param {boolean} [fallback]
 * @param {SettingsScope} [scope]
 */
export function getBoolean(key, fallback = false, scope = {}) {
  const raw = String(get(key, scope) || '').trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
  return fallback;
}

/**
 * @param {string} key
 * @param {number} [fallback]
 * @param {SettingsScope} [scope]
 */
export function getNumber(key, fallback = 0, scope = {}) {
  const raw = get(key, scope);
  if (raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * @param {SettingsScope} [scope]
 */
export function getAll(scope = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const k of KEYS) out[k] = get(k, scope);
  return out;
}

/**
 * @param {string} key
 * @param {unknown} value
 * @param {{ db?: SettingsDb }} [scope]
 */
export function set(key, value, { db = dbApi } = {}) {
  if (!/** @type {readonly string[]} */ (KEYS).includes(key)) {
    throw new Error(`unknown setting key: ${key}`);
  }
  if (value === '' || value == null) {
    db?.delPref?.(key);
    return;
  }
  let nextValue = String(value);
  if (key === 'music_provider') {
    const normalized = normalizeProviderName(nextValue, { allowMulti: true });
    if (!normalized) {
      throw new Error(`invalid music_provider: ${nextValue}`);
    }
    nextValue = normalized;
  }
  db?.setPref?.(key, nextValue);
}

export default { KEYS, DEFAULTS, getAll, get, getWithDefault, getBoolean, getNumber, set, isSensitive };
