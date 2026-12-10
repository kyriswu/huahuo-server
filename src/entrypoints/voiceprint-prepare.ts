import { voiceprintConnection, voiceprintMilvusClient } from '../integrations/voiceprint/connection.js';
import { prepareVoiceprints, voiceprintTarget } from '../integrations/voiceprint/schema.js';

const client = voiceprintMilvusClient(voiceprintConnection(process.env));
try {
  await client.connectPromise;
  console.log(JSON.stringify(await prepareVoiceprints(client, voiceprintTarget(process.env))));
} catch (error) {
  const code = error instanceof Error && /^VOICEPRINT_[A-Z0-9_]+$/u.test(error.message) ? error.message : 'VOICEPRINT_MILVUS_PREPARE_FAILED';
  console.error(code);
  process.exitCode = 1;
} finally {
  await client.closeConnection();
}
