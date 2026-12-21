import { createRequire } from 'node:module';
import { dirname, sep } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { AnnotationMode, getDocument, OPS, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

const textOperators = new Set([
  OPS.dependency, OPS.save, OPS.restore, OPS.transform, OPS.beginText, OPS.endText,
  OPS.setFont, OPS.setLeading, OPS.setCharSpacing, OPS.setWordSpacing, OPS.setHScale,
  OPS.moveText, OPS.setLeadingMoveText, OPS.setTextMatrix, OPS.nextLine, OPS.showText,
  OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText,
]);
const pdfjsDirectory = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));

async function readPdf(data: Uint8Array) {
  const loading = getDocument({
    data, stopAtErrors: true, useSystemFonts: false, disableFontFace: true,
    useWorkerFetch: false, useWasm: false, verbosity: VerbosityLevel.ERRORS,
    cMapUrl: pdfjsDirectory + sep + 'cmaps' + sep,
    standardFontDataUrl: pdfjsDirectory + sep + 'standard_fonts' + sep,
  });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages < 1 || pdf.numPages > 12) return { reason: 'page_limit', pageCount: pdf.numPages } as const;
    const pages: string[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      if (page.rotate !== 0 || (await page.getAnnotations()).length) return { reason: 'pdf_layout', pageCount: pdf.numPages } as const;
      const operators = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
      if (operators.fnArray.length > 20_000 || operators.fnArray.some((code, index) => {
        if (textOperators.has(code)) return false;
        const args = operators.argsArray[index];
        return code !== OPS.setFillRGBColor || args?.length !== 1 || args[0] !== '#000000';
      }))
        return { reason: 'pdf_objects', pageCount: pdf.numPages } as const;
      const { items } = await page.getTextContent({ disableNormalization: true });
      const lines = items.flatMap(item => 'str' in item && item.str.trim() ? [item] : []);
      if (lines.length === 0 || !lines.some(line => /\p{L}/u.test(line.str))) return { reason: 'pdf_empty', pageCount: pdf.numPages } as const;
      const [left, bottom, right, top] = page.view as [number, number, number, number];
      const first = lines[0]!;
      let previousY = top + first.height;
      for (const line of lines) {
        const [sx, skewY, skewX, sy, x, y] = line.transform as [number, number, number, number, number, number];
        if (line.dir !== first.dir || line.dir === 'ttb' || sx <= 0 || sy <= 0 || skewY !== 0 || skewX !== 0 ||
            line.fontName !== first.fontName || line.height < first.height * .9 || line.height > first.height * 1.1 ||
            Math.abs(x - Number(first.transform[4])) > 4 || previousY - y < first.height * .7 ||
            x < left || x + line.width > right + 1 || y < bottom || y + line.height > top + 1 ||
            /[\u2070-\u209f\u25a1\ufffd\p{Cc}\p{Co}\p{Sm}¹²³|$^]/u.test(line.str) || / {3,}/u.test(line.str))
          return { reason: 'pdf_layout', pageCount: pdf.numPages } as const;
        previousY = y;
      }
      pages.push(lines.map(line => line.str.trim()).join('\n\n'));
      page.cleanup();
    }
    return { reason: 'extracted', pages } as const;
  } finally {
    await loading.destroy();
  }
}

const outcome = await readPdf(workerData as Uint8Array).catch(() => ({ reason: 'pdf_read' }));
parentPort!.postMessage(outcome);
