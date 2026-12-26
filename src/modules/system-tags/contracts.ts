import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../identity/schemas.js';

const image = Type.Union([Type.String(), Type.Null()]);
const color = Type.Union([Type.String({pattern:'^#[0-9A-Fa-f]{6}$'}),Type.Null()]);
export const FontColor = Type.Optional(color);
export const Display = Type.Object({featured:Type.Boolean(), fontColor:color, icon:image, background: Type.Object({small: image, large: image})});
export type TagDisplay = Static<typeof Display>;
const upload = Type.Optional(Type.Union([Type.Object({
  filename: Type.String({minLength: 1, maxLength: 255}), fileBase64: Type.String({minLength: 1}),
}, Strict), Type.Null()]));
export const BackgroundChange = Type.Optional(Type.Object({small: upload, large: upload, icon: upload}, Strict));
export type BackgroundInput = Static<typeof BackgroundChange>;

export interface ManualTag {
  featured?: boolean;
  fontColor?: string | null;
  background?: BackgroundInput;
  parentId?: string;
  name: string;
  code?: string;
  description?: string;
  sortOrder?: number;
}
