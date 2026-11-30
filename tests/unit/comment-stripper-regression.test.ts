import { describe, expect, it } from 'vitest';
import { stripComments, type SupportedLanguage } from '../../apps/gateway/src/services/engines/comment-stripper.js';

for (const language of ['javascript', 'typescript'] satisfies SupportedLanguage[]) {
  describe(`${language} comment and regular-expression boundaries`, () => {
    it('removes line comments after a statement without changing its string', () => {
      const result = stripComments('const value = "literal"; // remove me\n', { language });
      expect(result.compressed).toBe('const value = "literal"; \n');
      expect(result.commentsRemoved).toBe(1);
    });

    it('removes block comments without treating their delimiters as a regex', () => {
      const result = stripComments('const first = 1; /* remove me */ const second = 2;', { language });
      expect(result.compressed).toBe('const first = 1;  const second = 2;');
      expect(result.commentsRemoved).toBe(1);
    });

    it('preserves URL and comment-like content inside a string', () => {
      const input = 'const url = "https://example.invalid/path/*literal*/"; // remove\n';
      expect(stripComments(input, { language }).compressed).toBe('const url = "https://example.invalid/path/*literal*/"; \n');
    });

    it('preserves escaped slashes and comment delimiters inside regex literals', () => {
      const input = 'const slash = /\\/\\/literal/; const symbols = /[/*]/g; /* remove */\n';
      const result = stripComments(input, { language });
      expect(result.compressed).toBe('const slash = /\\/\\/literal/; const symbols = /[/*]/g; \n');
      expect(result.commentsRemoved).toBe(1);
    });

    it('preserves division operators while removing their following comments', () => {
      const result = stripComments('const ratio = total / count; // remove\n', { language });
      expect(result.compressed).toBe('const ratio = total / count; \n');
      expect(result.commentsRemoved).toBe(1);
    });

    it.each(['if (enabled)', 'while (enabled)', 'for (; enabled;)'])(
      'preserves regex statements following %s', prefix => {
        const input = `${prefix} /[/*]/.test(text); // remove\n`;
        const result = stripComments(input, { language });
        expect(result.compressed).toBe(`${prefix} /[/*]/.test(text); \n`);
        expect(result.commentsRemoved).toBe(1);
      },
    );

    it('preserves lexical separation when a block comment separates tokens', () => {
      const result = stripComments('function f(){return/* remove */value;}', { language });
      expect(result.compressed).toBe('function f(){return value;}');
    });

    it('preserves block-comment line terminators and automatic semicolon insertion', () => {
      const result = stripComments('function f(){return/*\n remove\n*/value;}', { language });
      expect(result.compressed).toBe('function f(){return\n\nvalue;}');
    });

    it('does not collapse blank lines inside template literals', () => {
      const result = stripComments('const text = `keep\n\n\nliteral`; /* remove */', { language });
      expect(result.compressed).toBe('const text = `keep\n\n\nliteral`; ');
    });

    it('distinguishes template text from comments in template expressions', () => {
      const result = stripComments('const text = `/* keep */ ${value /* remove */}`;', { language });
      expect(result.compressed).toBe('const text = `/* keep */ ${value }`;');
      expect(result.commentsRemoved).toBe(1);
    });

    it('preserves comment-like JSX text', () => {
      const result = stripComments('const view = <div>/* keep */</div>; // remove\n', { language });
      expect(result.compressed).toBe('const view = <div>/* keep */</div>; \n');
    });

    it('uses UTF-16 parser offsets without damaging multibyte strings', () => {
      const result = stripComments('const label = "😀 /* keep */"; // remove\n', { language });
      expect(result.compressed).toBe('const label = "😀 /* keep */"; \n');
    });

    it('preserves unsupported or invalid syntax unchanged', () => {
      const input = 'const broken = ; /* retain on parse failure */';
      const result = stripComments(input, { language });
      expect(result.compressed).toBe(input);
      expect(result.commentsRemoved).toBe(0);
    });

    it('preserves oversized input instead of parsing without a bound', () => {
      const input = ' '.repeat(200_001) + '// retain bounded parser input';
      const result = stripComments(input, { language });
      expect(result.compressed === input).toBe(true);
      expect(result.commentsRemoved).toBe(0);
    });

    it('honors disabled line-comment removal for legacy HTML-style comments', () => {
      const input = 'const value = 1; <!-- retain\n';
      const result = stripComments(input, { language, removeSingleLine: false });
      expect(result.compressed).toBe(input);
      expect(result.commentsRemoved).toBe(0);
    });

    it('honors independently disabled line and block comment removal', () => {
      const line = 'const value = 1; // retain\n';
      const block = 'const value = 1; /* retain */';
      expect(stripComments(line, { language, removeSingleLine: false }).compressed).toBe(line);
      expect(stripComments(block, { language, removeMultiLine: false }).compressed).toBe(block);
    });

    it('retains docblocks by default and removes them only when explicitly requested', () => {
      const input = '/** public contract */\nconst value = 1;';
      expect(stripComments(input, { language }).compressed).toBe(input);
      const stripped = stripComments(input, { language, removeDocblocks: true });
      expect(stripped.compressed).toBe('\nconst value = 1;');
      expect(stripped.commentsRemoved).toBe(1);
    });
  });
}

it('preserves TypeScript angle-bracket assertions while removing comments', () => {
  const result = stripComments('const value = <number>answer; /* remove */', { language: 'typescript' });
  expect(result.compressed).toBe('const value = <number>answer; ');
});
