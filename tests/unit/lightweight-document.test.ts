import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { probeDocument } from '../../src/modules/ingestion/lightweight-document.js';
import { sampleOfficePackage, samplePdf } from '../support/document-extraction.js';

const para = 'BT /F1 12 Tf 72 720 Td (A native document) Tj 0 -24 Td (With a second line) Tj ET';
const source = (body: Buffer | string) => async () => Readable.from([Buffer.from(body)]);

describe('lightweight document preflight', () => {
  it('extracts all pages in order using a real PDF reader', async () => {
    const pdf = samplePdf([para, para.replace('A native document', 'Page two')]);
    // The cold PDF worker startup competes with other CI files. This fixture
    // checks page extraction, while production retains its two-second deadline.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 2_000 ? 10_000 : ms));
    try {
      expect(await probeDocument('pdf', source(pdf))).toEqual({
        reason: 'extracted', pages: ['A native document\n\nWith a second line', 'Page two\n\nWith a second line'],
      });
    } finally {
      deadline.mockRestore();
    }
  }, 15_000);

  it.each(['0 g', '0 0 0 rg'])('accepts explicit black (%s) with the same visible text', async color => {
    const expected = await probeDocument('pdf',source(samplePdf([para])));
    expect(expected.reason).toBe('extracted');
    expect(await probeDocument('pdf', source(samplePdf([color+' '+para])))).toEqual(expected);
  });

  it('rejects transparent black text even if all other operators are supported', async () => {
    const pdf=samplePdf([para,'/GS0 gs 0 g '+para],'/ExtGState << /GS0 << /Type /ExtGState /ca 0 /CA 0 >> >>');
    expect(await probeDocument('pdf',source(pdf))).toEqual({reason:'pdf_objects',pageCount:2});
  });

  it.each([
    ['graphics', para + ' 60 650 300 20 re S', 'pdf_objects'],
    ['white text', '1 g '+para, 'pdf_objects'],
    ['colored text', '0 0 1 rg '+para, 'pdf_objects'],
    ['invisible text', para.replace('12 Tf', '12 Tf 3 Tr'), 'pdf_objects'],
    ['columns', para + ' BT /F1 12 Tf 320 720 Td (A separate column) Tj ET', 'pdf_layout'],
    ['equation', para.replace('A native document', 'A = B'), 'pdf_layout'],
    ['blank page', '', 'pdf_empty'],
  ])('falls back for the entire file when a page has %s', async (_, operators, reason) => {
    expect(await probeDocument('pdf', source(samplePdf([para, operators])))).toEqual({ reason, pageCount: 2 });
  });

  it('preserves UTF-8 Markdown and leaves image references for the full parser', async () => {
    expect(await probeDocument('text', source('\uFEFF# 卷首\r\n\r\n正文\n'))).toEqual({
      reason: 'extracted', pages: ['# 卷首\r\n\r\n正文\n'],
    });
    expect(await probeDocument('text', source('![配图](figure.png)'))).toEqual({ reason: 'embedded_content' });
    expect(await probeDocument('text', source(Buffer.from([0xff])))).toEqual({ reason: 'text_encoding' });
  });

  it('only establishes an incomplete Office package from its complete ZIP directory', async () => {
    const incomplete = sampleOfficePackage(false);
    const possible = sampleOfficePackage(true);
    expect(await probeDocument('office', source(incomplete), incomplete.length)).toEqual({reason:'office_invalid'});
    expect(await probeDocument('office', source(possible), possible.length)).toEqual({reason:'office_unknown'});
    expect(await probeDocument('office', source(incomplete.subarray(0,-1)), incomplete.length)).toEqual({reason:'office_unknown'});
    expect(await probeDocument('office', source(incomplete), incomplete.length + 1)).toEqual({reason:'office_unknown'});
    expect(await probeDocument('office', async()=>{throw Error('temporary storage failure');}, incomplete.length)).toEqual({reason:'storage_read'});
  });

  it('keeps oversized files out of the lightweight storage read', async () => {
    const open = vi.fn(source(para));
    expect(await probeDocument('pdf', open, 3 * 1024 * 1024)).toEqual({ reason: 'size_limit' });
    expect(open).not.toHaveBeenCalled();
  });

  it('returns on a deadline while discarding an OSS stream that opens later', async () => {
    let opened!: (stream: Readable) => void;
    const open = () => new Promise<Readable>(resolve => { opened = resolve; });
    const controller = new AbortController();
    const attempt = probeDocument('pdf', open, undefined, controller.signal);
    controller.abort();
    expect(await attempt).toEqual({ reason: 'timeout' });
    const stream = Readable.from([]);
    opened(stream);
    await new Promise<void>(resolve => stream.once('close', resolve));
    expect(stream.destroyed).toBe(true);
  });
});
