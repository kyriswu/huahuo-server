import { DomainError } from '../modules/identity/store.js';
import { maskedPhone } from '../modules/identity/crypto.js';
import type { AppConfig } from '../config/config.js';
import type { AliyunOtpConfig, AuthOtpConfig } from '../config/sms.js';
import { AliyunSmsService } from './aliyun-sms.js';
import { AuthMessages } from './auth-messages.js';
export interface SmsMessage { phone: string; code: string; purpose: 'sign_in'; requestId: string; }
export interface SmsProvider { send(message: SmsMessage): Promise<void>; }
export class AliyunSmsProvider implements SmsProvider {
  constructor(private readonly config: AliyunOtpConfig, private readonly service = new AliyunSmsService(config)) {}
  async send(message: SmsMessage): Promise<void> {
    if (message.purpose !== 'sign_in' || !/^\d{6}$/.test(message.code)) throw new DomainError(400, 'SMS_INPUT_INVALID');
    await this.service.sendTemplate({
      phone: message.phone, signName: this.config.signName, templateCode: this.config.templateCode,
      templateParams: { [this.config.codeParam]: message.code }, outId: message.requestId,
    });
  }
}
export class AuthSmsProvider implements SmsProvider {
  constructor(private readonly config: AuthOtpConfig,
    private readonly messages = new AuthMessages(config.messageUrl)) {}

  async send(message: SmsMessage): Promise<void> {
    if (message.purpose !== 'sign_in' || !/^\d{6}$/.test(message.code)) throw new DomainError(400, 'SMS_INPUT_INVALID');
    await this.messages.send({ text: [
      '【花火测试验证码】', `环境：${this.config.environment}`, `手机号：${maskedPhone(message.phone)}`,
      `验证码：${message.code}`, '有效期：5 分钟',
    ].join('\n') }, message.requestId);
  }
}

export function createSmsProvider(config: Pick<AppConfig, 'smsAliyun' | 'smsAuth'>): SmsProvider {
  if (config.smsAuth) return new AuthSmsProvider(config.smsAuth);
  if (config.smsAliyun) return new AliyunSmsProvider(config.smsAliyun);
  return { async send() { throw new Error('SMS_MOCK_CHANNEL_NOT_CONFIGURED'); } };
}
