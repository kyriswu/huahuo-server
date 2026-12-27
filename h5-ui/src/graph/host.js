// App 通道的动作编号和返回格式只在 H5 入口解释。
export function createAppGraphHost(bridge) {
  return {
    clientType: 'app',
    errorMessages: {
      AUTH_REQUIRED: '请返回 App 确认登录',
      AUTH_SESSION_REPLACED: '账号已在其他设备登录，请返回 App 重新登录',
      NO_BRIDGE: '请在花火 App 内打开',
    },
    async getCredentials(reason) {
      try {
        return await (reason === 'expired' ? bridge.callApp(1, { reason }) : bridge.callApp(1));
      } catch (error) {
        if (error.message === 'BRIDGE_TIMEOUT') throw new Error('AUTH_UNAVAILABLE', { cause: error });
        throw error;
      }
    },
    async onAssetOpen(assetId) {
      const result = await bridge.callApp(10, { assetId });
      if (typeof result?.refresh !== 'boolean') throw new Error('OPEN_FAILED');
      return result;
    },
    cancelOpen: () => bridge.cancelOpen(),
    dispose: () => bridge.dispose(),
  };
}
