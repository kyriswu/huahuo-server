import { expect, it } from 'vitest';
import { imageTiles, mergeTileText } from '../../src/modules/image-interpretations/tiles.js';

it('leaves an image at the vision limit intact', () => {
  expect(imageTiles({width:8192,height:8192})).toEqual([]);
});

it('keeps the screenshot at native resolution with even overlap', () => {
  expect(imageTiles({width:1080,height:12064})).toEqual(
    [0,3932,7864].map(y => ({x:0,y,width:1080,height:4200})));
});

it.each([[8193,1000],[30000,1080],[12064,12064],[8192,30000],[1,8193]])(
  'covers %i × %i without gaps or oversized tiles in reading order', (width,height) => {
    const tiles=imageTiles({width,height});
    expect(tiles[0]).toMatchObject({x:0,y:0});
    const last=tiles.at(-1)!;
    expect([last.x+last.width,last.y+last.height]).toEqual([width,height]);
    for (const [index,tile] of tiles.entries()) {
      expect(tile.width).toBeLessThanOrEqual(8192);
      expect(tile.height).toBeLessThanOrEqual(8192);
      const prev=tiles[index-1];
      if (!prev) continue;
      if (tile.y===prev.y) {
        expect(tile.x).toBeGreaterThan(prev.x);
        expect(prev.x+prev.width-tile.x).toBeGreaterThanOrEqual(256);
      } else {
        expect(tile.x).toBe(0);
        expect(tile.y).toBeGreaterThan(prev.y);
        expect(prev.y+prev.height-tile.y).toBeGreaterThanOrEqual(256);
      }
    }
  });

it.each([[30001,1],[20000,20000],[0,10],[1.1,100]])('rejects invalid OSS bounds %i × %i', (width,height) => {
  expect(()=>imageTiles({width,height})).toThrow();
});

it('deduplicates the join without removing repeated labels elsewhere', () => {
  expect(mergeTileText(['标题\n这里有一句跨片文字','这里有一句跨片文字\n标题','结尾'])).toBe('标题\n这里有一句跨片文字\n标题\n\n结尾');
});
