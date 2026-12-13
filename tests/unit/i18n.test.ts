import {describe, expect, it} from 'vitest';
import {getLocale, LOCALES, setLocale, SUPPORTED_LOCALES, t, type TranslationNode} from '../../src/i18n';

function flattenKeys(node: TranslationNode, prefix = ''): string[] {
  if (typeof node === 'string') {
    return [prefix];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(node)) {
    const next = prefix ? `${prefix}.${k}` : k;
    keys.push(...flattenKeys(v, next));
  }
  return keys.sort();
}

describe('i18n dictionary integrity', () => {
  it('ensures every supported locale file has identical keys and non-empty strings', () => {
    expect(SUPPORTED_LOCALES.length).toBeGreaterThanOrEqual(2);
    const baselineLocale = SUPPORTED_LOCALES[0];
    const baselineKeys = flattenKeys(LOCALES[baselineLocale]);

    for (const locale of SUPPORTED_LOCALES) {
      const keys = flattenKeys(LOCALES[locale]);
      expect(keys).toEqual(baselineKeys);

      for (const key of keys) {
        const value = t(key, undefined, locale);
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toBe(key);
      }
    }
  });

  it('starts in English until the player picks a language', () => {
    expect(getLocale()).toBe('en');
  });

  it('interpolates parameters and switches locales cleanly', () => {
    setLocale('en');
    expect(t('proof.progress', {valid: 2, total: 5})).toContain('2 / 5');

    setLocale('zh-TW');
    expect(t('proof.progress', {valid: 2, total: 5})).toContain('2 / 5');
  });
});
