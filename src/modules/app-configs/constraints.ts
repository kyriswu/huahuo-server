export const appConfigKeyPattern = '^[A-Za-z][A-Za-z0-9_-]{0,63}$';
const keyPattern = new RegExp(appConfigKeyPattern);

export function isAppConfigKey(key: string): boolean {
  return keyPattern.test(key) && key !== 'prototype' && !Object.hasOwn(Object.prototype, key);
}
