import { flatOverview } from './flat-overview.js';

// 不复制标题和资产 ID，不再运行一遍力导向模拟。
globalThis.onmessage = ({ data }) => globalThis.postMessage(flatOverview(data));
