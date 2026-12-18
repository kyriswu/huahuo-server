import type {ExtractionResponse,FileContext} from '../../src/integrations/document-extraction.js';
import {createHash} from 'node:crypto';
export const sampleContext:FileContext={source_resource_id:'5fc9971b-a472-530c-b97c-eb8813abf8d2',parse_run_id:'d886ed0c-9b25-4587-b313-6cee3ddc2f23'};
export const sampleImage='998d9ecb-45d2-5624-a050-9cfcadf99ae6';

/** A small PDF with real operators, fonts and page offsets. */
export function samplePdf(streams: readonly string[], pageResources = ''): Buffer {
 const nodes = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Count ' + streams.length + ' /Kids [' + streams.map((_, i) => (4 + i * 2) + ' 0 R').join(' ') + '] >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ...streams.flatMap((stream, i) => [
   '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> '+pageResources+' >> /Contents ' + (5 + i * 2) + ' 0 R >>',
   '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + '\nendstream',
  ]),
 ];
 let pdf = '%PDF-1.7\n';
 const offsets: number[] = [];
 for (const [index, node] of nodes.entries()) {
  offsets.push(Buffer.byteLength(pdf));
  pdf += (index + 1) + ' 0 obj\n' + node + '\nendobj\n';
 }
 const xref = Buffer.byteLength(pdf);
 pdf += 'xref\n0 ' + (nodes.length + 1) + '\n0000000000 65535 f \n' +
  offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
  'trailer\n<< /Size ' + (nodes.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
 return Buffer.from(pdf);
}

// Ordinary ZIP archives generated with stored entries. Only their directory
// structure matters to the Office package probe.
export function sampleOfficePackage(rootRelationships: boolean) {
 return Buffer.from(rootRelationships
  ? 'UEsDBBQAAAAAAAAAIQDuQOUFBwAAAAcAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbGZpeHR1cmVQSwMEFAAAAAAAAAAhAO5A5QUHAAAABwAAAAsAAABfcmVscy8ucmVsc2ZpeHR1cmVQSwECFAMUAAAAAAAAACEA7kDlBQcAAAAHAAAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAAAAAIQDuQOUFBwAAAAcAAAALAAAAAAAAAAAAAACAATgAAABfcmVscy8ucmVsc1BLBQYAAAAAAgACAHoAAABoAAAAAAA='
  : 'UEsDBBQAAAAAAAAAIQDuQOUFBwAAAAcAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbGZpeHR1cmVQSwECFAMUAAAAAAAAACEA7kDlBQcAAAAHAAAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLBQYAAAAAAQABAEEAAAA4AAAAAAA=', 'base64');
}

export function sampleExtraction(context:FileContext=sampleContext,index=0,mime='application/pdf'):ExtractionResponse{
 const hash=createHash('sha1').update(Buffer.from(context.parse_run_id.replaceAll('-',''),'hex')).update(context.source_resource_id).digest().subarray(0,16);
 hash[6]=(hash[6]!&15)|80;hash[8]=(hash[8]!&63)|128;const hex=hash.toString('hex');
 const resourceId=context.source_resource_id===sampleContext.source_resource_id&&context.parse_run_id===sampleContext.parse_run_id?sampleImage:[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
 const content=`# Untyped document\n\nNative body 😀\n\n| Item | Amount |\n| --- | --- |\n| A | 3000000.00 |\n\n<KBIMAGE id="cd0c26c3-18ea-59dd-aa62-dd9fb5165d2d" page="1" ocr_status="unavailable" role="chart" uuid="${sampleImage}"><![CDATA[]]></KBIMAGE>\n\n<KBFORMULA id="a2939609-5925-5440-9ce2-700788315fc3" format="latex"><![CDATA[x^2]]></KBFORMULA>\n`;
 const image={resource_id:sampleImage,uuid:sampleImage,image_index:0,page_number:1,format:'jpeg',width:384,height:120,sha256:'31ef7a35c2fefcd9a932d0e10bd931602dc706dda99ccc4bbb2febc83ee00d00',bytes:10566,mime_type:'image/jpeg',bbox:null,ocr_status:'unavailable',coordinate_system:'source_defined_unknown',origin:'unknown',page_dimensions:null,ocr_errors:null};
 const result:ExtractionResponse={summary:{inputs:1,results:1,errors:0,remote_urls:0,pages_crawled:0,documents_downloaded:0},errors:[],results:[{
   content,mime_type:mime,metadata:{pages:{total_count:1,boundaries:[{byte_start:0,byte_end:24,page_number:1}]},additional:{native_first_routing:{routing:'legacy'}}},
   extraction_method:'native',tables:[{cells:[['Item','Amount'],['A','3000000.00']],page_number:1,grid:{rows:2,cols:2}}],counts:{pages:1,tables:1,images:1},
   pages:[{page_number:1,content,tables:[],image_indices:[0],is_blank:false}],quality_score:1,...context,content_format:'kb-markdown-v1',images:[image],chunks:null,
   kb:{version:1,blocks:[{id:'cd0c26c3-18ea-59dd-aa62-dd9fb5165d2d',kind:'image',...context,resource_id:sampleImage,source_content_byte_range:[10,20],attributes:{uuid:sampleImage},status:'retained'}],
    relationships:[],capability_gaps:[],uploaded_resources:[{...context,resource_id:sampleImage,uuid:sampleImage,bucket:'fixture-bucket',object_key:'fixture-resources/'+sampleImage,sha256:image.sha256,bytes:image.bytes,mime_type:image.mime_type,etag:'fixture-etag',page_number:1,reused:false}],
    dedicated_tags:['KBIMAGE','KBFORMULA'],tables_format:'markdown_or_existing_merge_html',source_offset_basis:'core_content_before_output_adapter'},input_index:index,
 }]};
 return JSON.parse(JSON.stringify(result).replaceAll(sampleImage,resourceId)) as ExtractionResponse;
}
