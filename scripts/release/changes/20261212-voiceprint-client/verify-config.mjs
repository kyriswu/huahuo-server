const env = process.env;
if (['api-server', 'worker'].includes(env.SERVICE_ROLE)) {
  if (env.APP_ENV !== 'test' || env.VOICEPRINT_ASR_ENABLED !== 'true'
    || env.VOICEPRINT_BASE_URL !== 'http://huahuo-voiceprint.ns-applications.svc.cluster.local:8000'
    || env.ZILLIZ_ENDPOINT !== 'https://in01-563c09ae1c6e719.ali-cn-beijing.vectordb.zilliz.com.cn:19530'
    || env.VOICEPRINT_THRESHOLD !== '0.50' || env.VOICEPRINT_MARGIN !== '0.05'
    || !/^[!-~]+$/u.test(env.VOICEPRINT_API_TOKEN ?? '') || !/^[!-~]+$/u.test(env.ZILLIZ_TOKEN ?? '')
    || env.ZILLIZ_TOKEN !== env.MILVUS_TOKEN) {
    throw new Error('TEST_VOICEPRINT_CLIENT_CONFIG_INVALID');
  }
}
