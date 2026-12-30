import { randomInt, randomUUID, createHmac } from 'node:crypto';
import { Redis } from 'ioredis';

// Only seed the isolated HTTP test namespace. Never send a real message.
export async function isolatedOtp(phone) {
  const prefix=process.env.TEST_REDIS_KEY_PREFIX,secret=process.env.TEST_APP_TOKEN_SECRET;
  const url=process.env.TEST_REDIS_CACHE_URL;
  if(!url||!/^redis:\/\/(redis:6379|127\.0\.0\.1:\d+)\/14$/.test(url))throw new Error('ISOLATED_OTP_FIXTURE_REQUIRED');
  if(!prefix||!/^p0[23]-[a-f0-9]{12}$/.test(prefix)||!secret||!/^1[3-9]\d{9}$/.test(phone))throw new Error('ISOLATED_OTP_FIXTURE_REQUIRED');
  const smsRequestId=randomUUID(),code=String(randomInt(1_000_000)).padStart(6,'0');
  const mac=value=>createHmac('sha256',secret).update(value).digest('hex');
  const key=prefix+':auth:otp:'+mac('+86'+phone)+':active';
  const redis=new Redis(url,{maxRetriesPerRequest:1});
  try{
    const results=await redis.multi()
      .hset(key,{id:smsRequestId,mode:'mock',hash:mac(smsRequestId+':'+code),expires:Date.now()+300000})
      .expire(key,300).exec();
    if(!results||results.some(([error])=>error))throw new Error('ISOLATED_OTP_FIXTURE_FAILED');
    return {smsRequestId,code};
  }finally{redis.disconnect();}
}
