import { Type, type Static } from '@sinclair/typebox';
import { DomainError } from '../../lib/domain-error.js';
import { Strict } from '../identity/schemas.js';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
// An unconstrained value schema preserves JSON types in both AJV and the response serializer.
const ConfigValue = Type.Unsafe<JsonValue>({ description: '任意 JSON 值。' });
export const PublicConfig = Type.Object({}, { additionalProperties: ConfigValue });
export const DeleteConfigBody = Type.Object({
  expectedRevision: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Strict);
export type DeleteConfigBody = Static<typeof DeleteConfigBody>;
export const AppConfigItem = Type.Object({
  templateId: Type.Optional(Type.String()), accessScope: Type.Optional(Type.Union([Type.Literal('public'), Type.Literal('authenticated')])),
  key: Type.String(), label: Type.Union([Type.String(), Type.Null()]), value: ConfigValue, published: Type.Boolean(),
  revision: Type.Integer({ minimum: 1 }), updatedAt: Type.String({ format: 'date-time' }),
}, Strict);
export type AppConfigItem = Static<typeof AppConfigItem>;

function invalidDatabaseText(value: string) {
  return value.includes('\0') || /\p{Surrogate}/u.test(value);
}

export function configLabel(label: string | undefined) {
  if (label !== undefined && invalidDatabaseText(label)) throw new DomainError(400, 'APP_CONFIG_LABEL_INVALID');
  return label?.trim() || null;
}

export function encodeConfigValue(value: JsonValue) {
  try {
    return JSON.stringify(value, (key: string, entry: unknown) => {
      if (invalidDatabaseText(key) || typeof entry === 'string' && invalidDatabaseText(entry)
        || typeof entry === 'number' && !Number.isFinite(entry)) {
        throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
      }
      return entry;
    });
  } catch (error) {
    if (error instanceof RangeError) throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
    throw error;
  }
}
