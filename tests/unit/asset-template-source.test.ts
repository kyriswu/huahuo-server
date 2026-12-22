import { expect, it } from 'vitest';
import { assetTemplateSource, chatImageSource } from '../../src/modules/ai-templates/asset-source.js';
import { kbImageTag } from '../../src/lib/kb-images.js';

const id = 'a1111111-1111-4111-8111-111111111111';

it('measures the actual body text rather than the serialized image node', () => {
  const raw = '文'.repeat(50_000) + kbImageTag(id,'');
  const accepted = assetTemplateSource('文章',raw);
  expect(accepted.content).toEqual([
    {type:'text',text:'标题：文章\n\n'+'文'.repeat(50_000)},
    {type:'image',resourceId:id},
  ]);
  expect(() => assetTemplateSource('文章','文'+raw)).toThrow('AI_TEMPLATE_SOURCE_INVALID');
  expect(() => assetTemplateSource('标题','\n\n')).toThrow('AI_TEMPLATE_SOURCE_INVALID');
});

it('keeps original images beyond the chat text limit in article order', () => {
  const later = 'b2222222-2222-4222-8222-222222222222';
  const raw = kbImageTag(id,'') + '文'.repeat(50_001) + kbImageTag(later,'');
  expect(chatImageSource('文章',raw)).toEqual([
    {type:'text',text:'标题：文章\n\n'},
    {type:'image',resourceId:id},
    {type:'text',text:'文'.repeat(50_000)},
    {type:'image',resourceId:later},
    {type:'text',text:'\n正文较长，文字按聊天读取限额截取。所有原图按原顺序附上。'},
  ]);
  expect(chatImageSource('文章','纯文字')).toBeUndefined();
});

it('preserves authored captions and leaves literal image syntax in code as text', () => {
  const literal = '```xml\n'+kbImageTag(id,'示例')+'\n```\n';
  const raw = literal+kbImageTag(id,'图注','图标题')+'\n后续段落';
  expect(assetTemplateSource('文章',raw).content).toEqual([
    {type:'text',text:'标题：文章\n\n'+literal+'\n图片说明：图注。图标题\n'},
    {type:'image',resourceId:id},
    {type:'text',text:'\n后续段落'},
  ]);
});

it('turns external link image references into image parts and keeps their surrounding text', () => {
  const raw = '前文\n![图][photo]\n后文\n\n[photo]: <https://example.test/image.png>';
  const result = assetTemplateSource('文章',raw,true);
  expect(result.content).toEqual([
    {type:'text',text:'标题：文章\n\n前文\n\n图片说明：图\n'},
    {type:'link-image',url:'https://example.test/image.png'},
    {type:'text',text:'\n后文\n\n'},
  ]);
});
