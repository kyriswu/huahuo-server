import { loadH5Config } from '../../../../dist/config/h5.js';

if (process.env.SERVICE_ROLE === 'h5') {
  const config = loadH5Config();
  if (process.env.APP_ENV !== 'test' || config.publicBaseUrl !== 'https://h5-test.hzkeyouxiang.cn'
    || config.host !== '0.0.0.0' || config.port !== 3000) throw new Error('H5_TEST_CONFIGURATION_INVALID');
}
