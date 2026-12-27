import { expect, test } from 'vitest';
import en from '../i18n/en.json';
import de from '../i18n/de.json';

function entries(node: object, prefix = ''): [string, string][] {
  return Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string' ? [[prefix + key, value] as [string, string]] : entries(value, `${prefix}${key}.`),
  );
}

const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();

test('English and German have the same keys and placeholders', () => {
  const german = new Map(entries(de));
  const english = entries(en);
  expect([...german.keys()].sort()).toEqual(english.map(([key]) => key).sort());
  const mismatched = english.filter(([key, text]) => placeholders(german.get(key)!).join() !== placeholders(text).join());
  expect(mismatched).toEqual([]);
});
