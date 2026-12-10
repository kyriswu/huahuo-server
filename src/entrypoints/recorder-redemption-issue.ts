import { loadConfig } from '../config/config.js';
import { issueRecorderRedemptionCodes, parseRecorderIssuanceDevices, recorderIssuanceInputLimit } from '../modules/membership-redemption/issuance.js';
import { poolFor } from '../plugins/dependencies.js';

async function issue(): Promise<void> {
  const keyHex = process.env.RECORDER_REDEMPTION_FF1_KEY_HEX;
  if (keyHex?.length !== 32 || !/^[0-9a-f]+$/i.test(keyHex)) {
    throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_KEY');
  }

  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > recorderIssuanceInputLimit) throw new Error('RECORDER_REDEMPTION_ISSUE_INVALID_SN_LIST');
  }
  const devices = parseRecorderIssuanceDevices(input);
  const pool = poolFor(loadConfig('migrate'));
  pool.on('error', () => undefined);
  const key = Buffer.from(keyHex, 'hex');
  try {
    const cards = await issueRecorderRedemptionCodes(pool, devices, key);
    process.stdout.write(['device_id,redemption_code', ...cards.map(card => `${card.deviceId},${card.printCode}`), ''].join('\n'));
  } finally {
    key.fill(0);
    await pool.end();
  }
}

try {
  await issue();
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  const code = /^RECORDER_REDEMPTION_ISSUE_(INVALID_KEY|INVALID_SN_LIST|CONFLICT)$/.test(message)
    || /^INVALID_CONFIG:[A-Z_]+$/.test(message) ? message : 'RECORDER_REDEMPTION_ISSUE_FAILED';
  console.error(code);
  process.exitCode = 1;
}
