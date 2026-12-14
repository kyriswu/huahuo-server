import { describe, expect, it } from 'vitest';
import { kbImageTag } from '../../src/lib/kb-images.js';
import { inputImages } from '../../src/lib/markdown-images.js';
import { imageNoteMarkdown } from '../../src/modules/content-assets/image-note-markdown.js';

const first = kbImageTag('11111111-1111-4111-8111-111111111111', '图片 1');
const second = kbImageTag('22222222-2222-4222-8222-222222222222', '图片 2');

describe('image note Markdown', () => {
  it('preserves Markdown, intentional escapes, ordinary links and literal code examples', () => {
    const text = [
      '## **核心信息提取**', '', '1. `a_b`  ', '   续行', '2. \\*原文\\*',
      '', '[链接](https://example.org/a_b?q=1&v=2)', '',
      '```md', '![示例](example.png)', '<img src="example.png">', '```',
    ].join('\n');
    expect(imageNoteMarkdown([first, second], [text, '普通文字'])).toBe(first+'\n\n'+text+'\n\n'+second+'\n\n普通文字');
  });

  it('treats generated images, raw HTML and unsafe links as text without flattening nearby Markdown', () => {
    const text = [
      '**标题**', '', '![远程](https://example.org/photo.jpg)', '![引用][ref]',
      '', '[ref]: https://example.org/image.png', '', second, '',
      '<img src="example.jpg">', '', '[打开](javascript:alert)', '', '- 列表',
    ].join('\n');
    const result = imageNoteMarkdown([first], [text])!;
    expect(inputImages(result)).toHaveLength(1);
    expect(result).toContain('**标题**');
    expect(result).toContain('- 列表');
    expect(result).toContain('远程');
    expect(result).not.toContain(second);
    expect(result).not.toContain('<img');
    expect(result).not.toContain('[打开](javascript:alert)');
  });

  it('does not let an unterminated code fence hide the next uploaded photo', () => {
    expect(imageNoteMarkdown([first, second], ['```ts\nconst a = 1', '第二张'])).toBeUndefined();
  });
});
