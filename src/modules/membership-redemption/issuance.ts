import { FF1 } from '@noble/ciphers/ff1.js';
import type pg from 'pg';
import { transaction } from '../identity/store.js';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const tweak = Buffer.from('hw-vip-3m:1', 'ascii');
const maxDevices = 10_000;
export const recorderIssuanceInputLimit = maxDevices * 12;

const isDeviceSn = (value: string) => value.length === 10 && /^[0-9A-Z]+$/.test(value);

export function parseRecorderIssuanceDevices(input: string): string[] {
  const serials = input.split(/\r?\n/);
  if (serials.at(-1) === '') serials.pop();
  if (!serials.length || serials.length > maxDevices || serials.some(serial => !isDeviceSn(serial))) {
    throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_SN_LIST');
  }
  return [...new Set(serials)];
}

export function generateRecorderRedemptionCode(deviceId: string, key: Uint8Array): string {
  if (!isDeviceSn(deviceId)) throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_SN_LIST');
  if (key.byteLength !== 16) throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_KEY');
  const digits = Array.from(deviceId, digit => alphabet.indexOf(digit));
  const encrypted = FF1(alphabet.length, key, tweak).encrypt(digits);
  return '1' + encrypted.map(digit => alphabet.charAt(digit)).join('');
}

interface RegisteredCode {
  device_id: string;
  redemption_code: string;
  grant_id: string | null;
}

export async function issueRecorderRedemptionCodes(pool: pg.Pool, deviceIds: readonly string[], key: Uint8Array) {
  if (!deviceIds.length || deviceIds.length > maxDevices) throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_SN_LIST');
  const codes = new Map(deviceIds.map(deviceId => [deviceId, generateRecorderRedemptionCode(deviceId, key)]));
  return transaction(pool, async tx => {
    try {
      await tx.query(`INSERT INTO recorder_redemption_codes(device_id, redemption_code)
        SELECT incoming.device_id, incoming.redemption_code
        FROM unnest($1::text[], $2::text[]) AS incoming(device_id, redemption_code)
        ORDER BY incoming.device_id
        ON CONFLICT (device_id) DO NOTHING`, [[...codes.keys()], [...codes.values()]]);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505') {
        throw new Error('RECORDER_REDEMPTION_ISSUE_CONFLICT', { cause: error });
      }
      throw error;
    }
    const { rows } = await tx.query<RegisteredCode>(`SELECT device_id, redemption_code, grant_id
      FROM recorder_redemption_codes WHERE device_id = ANY($1::text[])
      ORDER BY device_id FOR SHARE`, [[...codes.keys()]]);
    if (rows.length !== codes.size || rows.some(row => codes.get(row.device_id) !== row.redemption_code)) {
      throw new Error('RECORDER_REDEMPTION_ISSUE_CONFLICT');
    }
    return rows.filter(row => row.grant_id === null).map(row => ({
      deviceId: row.device_id,
      printCode: `${row.redemption_code[0]}-${row.redemption_code.slice(1, 6)}-${row.redemption_code.slice(6)}`,
    }));
  });
}
