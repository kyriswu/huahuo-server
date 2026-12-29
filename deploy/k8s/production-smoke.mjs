// Launched only as a short-lived release Job with the production API configuration.
import {createHash, randomUUID} from 'node:crypto';
import {loadConfig} from './dist/config/config.js';
import {poolFor} from './dist/plugins/dependencies.js';
import {loadEd25519Keys, signAccessToken, verifyAccessToken} from './dist/modules/identity/jwt.js';
import {readSmokeConfig, runSmoke} from './scripts/release/smoke.mjs';

async function main() {
  const [stage, userId, workspaceId] = process.argv.slice(1);
  const config = loadConfig('api-server');
  if (config.appEnv !== 'production' || process.env.SERVICE_ROLE !== 'api-server'
      || !['smoke-preflight', 'smoke'].includes(stage)) throw new Error();
  const pool = poolFor(config);
  try {
    const account = await pool.query(
      "SELECT 1 FROM users u JOIN workspaces w ON w.user_id=u.id WHERE u.id=$1 AND w.id=$2 " +
      "AND u.status='active' AND u.deleted_at IS NULL AND w.state='ready' AND w.is_default " +
      "AND NOT EXISTS (SELECT 1 FROM user_identities WHERE user_id=u.id)", [userId, workspaceId]);
    if (account.rowCount !== 1) throw new Error();
    const keys = await loadEd25519Keys(config.jwt);
    const sessionId = randomUUID();
    const settings = {...config.jwt, accessTtlSeconds: 120};
    const {token, expiresAt} = await signAccessToken(keys.privateKey, settings, userId, sessionId);
    await verifyAccessToken(keys, settings, token);
    const smoke = readSmokeConfig({
      SMOKE_BASE_URL: 'https://api.huahuoai.net', SMOKE_ACCESS_TOKEN: token,
      SMOKE_USER_ID: userId, SMOKE_WORKSPACE_ID: workspaceId,
    });
    if (stage === 'smoke-preflight') return;

    const hash = createHash('sha256').update(token).digest('hex');
    await pool.query(
      "INSERT INTO user_sessions(id,user_id,client_type,client_id,access_jti,access_hash,access_expires_at,expires_at) " +
      "VALUES($1,$2,'app','production-release-smoke',$1,$3,$4,$4)", [sessionId, userId, hash, expiresAt]);
    try {
      const report = await runSmoke(smoke);
      console.log(JSON.stringify(report));
      if (report.status !== 'passed') throw new Error();
    } finally {
      const revoked = await pool.query(
        "UPDATE user_sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND access_hash=$3",
        [sessionId, userId, hash]);
      if (revoked.rowCount !== 1) throw new Error();
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
  console.log('PRODUCTION_SMOKE_OK');
} catch {
  console.error('PRODUCTION_SMOKE_FAILED');
  process.exitCode = 1;
}
