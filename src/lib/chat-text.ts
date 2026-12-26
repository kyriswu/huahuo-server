const maxChatTextCharacters = 50_000;

export interface ChatTextPrefix {
  text: string;
  totalChars: number;
}

// PostgreSQL counts Unicode code points for text, including supplementary characters.
export function chatTextPrefixSql(column: 'p.content_markdown' | 'content_text') {
  return `left(${column},${maxChatTextCharacters}) AS text, char_length(${column}) AS "totalChars"`;
}

export function chatTextReceipt({ text, totalChars }: ChatTextPrefix) {
  return { text, totalChars, truncated: totalChars > maxChatTextCharacters };
}
