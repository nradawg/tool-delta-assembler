import { describe, expect, it } from 'vitest';
import { ValueBoundaryScanner, beginsValue, isBlank, scanFirstValue } from '../src/index.js';

function streamed(text: string, size: number): ValueBoundaryScanner {
  const scanner = new ValueBoundaryScanner();
  for (let i = 0; i < text.length; i += size) scanner.push(text.slice(i, i + size));
  return scanner;
}

describe('scanFirstValue', () => {
  it('finds the end of a flat object', () => {
    expect(scanFirstValue('{"a":1}')).toMatchObject({ complete: true, end: 7, trailing: -1 });
  });

  it('finds the end of a nested object', () => {
    const text = '{"a":{"b":[1,{"c":2}]}}';
    expect(scanFirstValue(text)).toMatchObject({ complete: true, end: text.length, trailing: -1 });
  });

  it('ignores braces inside strings', () => {
    expect(scanFirstValue('{"a":"}}}"}')).toMatchObject({ complete: true, end: 11 });
  });

  it('ignores an escaped quote inside a string', () => {
    const text = '{"a":"x\\"}y"}';
    expect(scanFirstValue(text)).toMatchObject({ complete: true, end: text.length });
  });

  it('treats an escaped backslash before a quote as the end of the string', () => {
    const text = '{"a":"C:\\\\"}';
    expect(scanFirstValue(text)).toMatchObject({ complete: true, end: text.length });
    expect(JSON.parse(text)).toEqual({ a: 'C:\\' });
  });

  it('reports an unterminated object as incomplete', () => {
    expect(scanFirstValue('{"a":1')).toMatchObject({ complete: false, end: -1 });
  });

  it('reports an unterminated string as incomplete', () => {
    expect(scanFirstValue('{"a":"x')).toMatchObject({ complete: false });
  });

  it('reports trailing text after a complete value', () => {
    expect(scanFirstValue('{"a":1} {"b":2}')).toMatchObject({ complete: true, end: 7, trailing: 8 });
  });

  it('does not count trailing whitespace as trailing text', () => {
    expect(scanFirstValue('{"a":1}   \n')).toMatchObject({ complete: true, trailing: -1 });
  });

  it('refuses to split a value whose closers go past zero depth', () => {
    expect(scanFirstValue('}{"a":1}')).toMatchObject({ complete: false });
  });

  it('scans a top level string', () => {
    expect(scanFirstValue('"hello" rest')).toMatchObject({ complete: true, end: 7, trailing: 8 });
  });

  it('scans a top level array', () => {
    expect(scanFirstValue('[1,[2,3]]')).toMatchObject({ complete: true, end: 9, trailing: -1 });
  });

  it('scans a bare literal', () => {
    expect(scanFirstValue('true')).toMatchObject({ complete: true, end: 4, trailing: -1 });
    expect(scanFirstValue('-12.5 x')).toMatchObject({ complete: true, end: 5, trailing: 6 });
  });

  it('reports blank text as empty', () => {
    expect(scanFirstValue('   ')).toMatchObject({ empty: true, complete: false });
    expect(scanFirstValue('')).toMatchObject({ empty: true });
  });

  it('skips leading whitespace', () => {
    expect(scanFirstValue('  {"a":1}')).toMatchObject({ complete: true, end: 9 });
  });

  it('scans from an offset', () => {
    expect(scanFirstValue('{"a":1}{"b":2}', 7)).toMatchObject({ complete: true, end: 14 });
  });
});

describe('isBlank and beginsValue', () => {
  it('recognises blank text', () => {
    expect(isBlank('')).toBe(true);
    expect(isBlank(' \t\n\r')).toBe(true);
    expect(isBlank(' x ')).toBe(false);
  });

  it('recognises characters that can open a value', () => {
    for (const ch of ['{', '[', '"', '-', '0', '9', 't', 'f', 'n']) {
      expect(beginsValue(ch)).toBe(true);
    }
    for (const ch of ['}', ']', ',', ':', ' ', 'x']) {
      expect(beginsValue(ch)).toBe(false);
    }
  });
});

describe('ValueBoundaryScanner', () => {
  it('agrees with the full scan whatever the fragment size', () => {
    const cases = [
      '{"a":1}',
      '{"a":"}{"}',
      '{"a":{"b":[1,2,{"c":"x\\"y"}]}}',
      '{"a":1} {"b":2}',
      '"top level string"',
      '[1,2,3][4]',
    ];
    for (const text of cases) {
      const full = scanFirstValue(text);
      for (const size of [1, 2, 3, 5, 11, text.length]) {
        const scanner = streamed(text, size);
        expect(scanner.verdict(text), `${text} at ${size}`).toMatchObject({
          complete: full.complete,
          end: full.end,
          trailing: full.trailing,
        });
      }
    }
  });

  it('closes as soon as the value closes, before the rest arrives', () => {
    const scanner = new ValueBoundaryScanner();
    scanner.push('{"a":');
    expect(scanner.complete).toBe(false);
    scanner.push('1}');
    expect(scanner.complete).toBe(true);
    expect(scanner.end).toBe(7);
    expect(scanner.trailing).toBe(-1);
  });

  it('reports the offset of a second value the moment it starts', () => {
    const scanner = new ValueBoundaryScanner();
    scanner.push('{"a":1}');
    scanner.push('  ');
    expect(scanner.trailing).toBe(-1);
    scanner.push('{');
    expect(scanner.trailing).toBe(9);
  });

  it('stays incomplete while a string is open across fragments', () => {
    const scanner = new ValueBoundaryScanner();
    scanner.push('{"a":"}');
    expect(scanner.complete).toBe(false);
    scanner.push('"}');
    expect(scanner.complete).toBe(true);
  });

  it('hands a bare token to the full scan', () => {
    const scanner = streamed('false', 2);
    expect(scanner.verdict('false')).toMatchObject({ complete: true, end: 5 });
  });

  it('hands structurally broken text to the full scan', () => {
    const scanner = streamed('{"a":1}}}', 3);
    expect(scanner.verdict('{"a":1}}}')).toMatchObject(scanFirstValue('{"a":1}}}'));
  });

  it('treats an empty scanner as empty', () => {
    expect(new ValueBoundaryScanner().verdict('')).toMatchObject({ empty: true, complete: false });
  });
});
