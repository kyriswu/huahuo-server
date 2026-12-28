import { Type, type TSchema } from '@sinclair/typebox';
import { ErrorSchema } from '../../contracts/envelope.js';
import { Display } from '../system-tags/contracts.js';
import { Envelope, Id, Nullable, Strict } from '../identity/schemas.js';

export const empty = Type.Object({}, Strict);
export const tagParams = Type.Object({tagId:Id}, Strict);
const articleId = Type.String({pattern:'^[1-9][0-9]{0,15}$'});
export const domainArticleParams = Type.Object({tagId:Id,articleId},Strict);
export const articleParams = Type.Object({articleId}, Strict);
export const feedQuery = Type.Object({
  limit:Type.Optional(Type.Integer({minimum:1, maximum:50})),
  cursor:Type.Optional(Type.String({minLength:1,maxLength:512})),
},Strict);

const named = {id:Id,name:Type.String(),display:Display};
const leaf = Type.Object(named);
const domain = Type.Object({...named,available:Type.Boolean(),followed:Type.Boolean()});
export const domains = Type.Object({
  myDomains:Type.Array(domain),
  recommendedDomains:Type.Array(Type.Object({...named,children:Type.Array(domain)})),
});
const topic = Type.Object({...domain.properties,children:Type.Array(leaf)});
export const tags = Type.Object({items:Type.Array(Type.Object({...named,children:Type.Array(topic)}))});
export const follow = Type.Object({tagId:Id,followed:Type.Boolean()});

const card = {
  assetSave:Type.Object({
    status:Type.Union([Type.Literal('not_saved'),Type.Literal('saved'),Type.Literal('deleted')]),
    contentAssetId:Nullable(Id),
  }),
  articleId, title:Type.String(), description:Type.String(), author:Type.String(),
  platform:Type.String(), coverUrl:Nullable(Type.String()), sourceUrl:Type.String(),
  publishedAt:Nullable(Type.String()),
  matchedTags:Type.Array(Type.Object({tagId:Id,name:Type.String()})),
};
const page = {
  items:Type.Array(Type.Object(card)),hasMore:Type.Boolean(),nextCursor:Nullable(Type.String()),
};
export const feed = Type.Object({...page,hasFollows:Type.Boolean()});
export const domainFeed = Type.Object({...page,domain});
export const article = Type.Object({...card, parts:Type.Array(Type.Object({
  part:Type.String(),origin:Type.String(),text:Type.String(),
}))});

export const responses = (data: TSchema) => ({
  200:Envelope(data),400:ErrorSchema,401:ErrorSchema,404:ErrorSchema,503:ErrorSchema,
});
