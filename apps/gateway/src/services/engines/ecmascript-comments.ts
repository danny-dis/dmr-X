import { parse, type ParserPlugin } from '@babel/parser';

export interface EcmaScriptSegment {
  type: 'code' | 'comment';
  content: string;
  commentKind?: 'line' | 'block';
  replacement?: string;
}

const MAX_SOURCE_CHARACTERS = 200_000;

// https://babeljs.io/docs/babel-parser#options
export function tokenizeEcmaScriptComments(
  code: string,
  language: 'javascript' | 'typescript',
): EcmaScriptSegment[] {
  const preserved: EcmaScriptSegment[] = [{ type: 'code', content: code }];
  if (code.length > MAX_SOURCE_CHARACTERS) return preserved;

  const grammars: ParserPlugin[][] = language === 'typescript'
    ? [['typescript'], ['typescript', 'jsx']]
    : [['jsx']];

  for (const plugins of grammars) {
    try {
      const comments = parse(code, {
        sourceType: 'unambiguous',
        allowReturnOutsideFunction: true,
        attachComment: false,
        errorRecovery: false,
        plugins,
      }).comments ?? [];
      const segments: EcmaScriptSegment[] = [];
      let cursor = 0;

      for (const comment of comments) {
        const { start, end } = comment;
        if (start == null || end == null || !Number.isInteger(start) || !Number.isInteger(end)
          || start < cursor || end <= start || end > code.length
          || (comment.type !== 'CommentLine' && comment.type !== 'CommentBlock')) return preserved;

        const content = code.slice(start, end);
        const block = comment.type === 'CommentBlock';
        const lineBreaks = content.match(/[\r\n\u2028\u2029]/g)?.join('') ?? '';
        const separatesTokens = start > 0 && end < code.length
          && !/\s/.test(code[start - 1]) && !/\s/.test(code[end]);
        segments.push({ type: 'code', content: code.slice(cursor, start) });
        segments.push({
          type: 'comment', content,
          commentKind: block ? 'block' : 'line',
          replacement: block ? lineBreaks || (separatesTokens ? ' ' : '') : '',
        });
        cursor = end;
      }

      segments.push({ type: 'code', content: code.slice(cursor) });
      return segments;
    } catch {
      // A failed parse cannot establish safe comment boundaries.
    }
  }
  return preserved;
}
