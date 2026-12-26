export interface DiffPoint {
  pointId: string;
  buildId: string;
}

export interface DiffEdit {
  step: number;
  operation: string;
  content: string;
}

const text = ['山海 😀。', 'database MVCC', 'Café 文本', 'https://example.test/asset', '边界水🌲'.repeat(130)];

export function generateDiffEdits(seed: number, steps: number): DiffEdit[] {
  let state = seed >>> 0;
  const random = (count: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % count;
  };
  const paragraph = () => text[random(text.length)]!;
  let paragraphs = ['开头', '保留段落 😀', '结尾'];
  let before = [...paragraphs];
  const separator = seed % 2 ? '\r\n\r\n' : '\n\n';
  const operations: Array<[string, () => void]> = [
    ['prepend', () => { paragraphs.unshift(paragraph()); }],
    ['append', () => { paragraphs.push(paragraph()); }],
    ['insert', () => { paragraphs.splice(random(paragraphs.length + 1), 0, paragraph(), paragraph()); }],
    ['delete', () => { paragraphs.splice(random(Math.max(1, paragraphs.length)), 1 + random(4)); }],
    ['duplicate', () => { paragraphs.splice(random(paragraphs.length + 1), 0, paragraphs[random(Math.max(1, paragraphs.length))] ?? paragraph()); }],
    ['reorder', () => { paragraphs.reverse(); }],
    ['replace-all', () => { paragraphs = Array.from({ length: 2 + random(4) }, paragraph); }],
    ['edit', () => {
      const index = random(Math.max(1, paragraphs.length));
      const chars = Array.from(paragraphs[index] ?? '');
      chars.splice(random(chars.length + 1), random(4), '改');
      paragraphs[index] = chars.join('');
    }],
    ['clear', () => { paragraphs = []; }],
    ['undo', () => { paragraphs = before; }],
    ['heading', () => { paragraphs.unshift('# ' + paragraph().slice(0, 18)); }],
  ];
  return Array.from({ length: steps }, (_, step) => {
    const [operation, apply] = operations[(step + random(operations.length)) % operations.length]!;
    const previous = [...paragraphs];
    apply();
    before = previous;
    return { step, operation, content: paragraphs.join(separator) };
  });
}
