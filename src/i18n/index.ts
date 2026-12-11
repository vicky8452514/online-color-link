import enDict from './locales/en.json';
import zhTwDict from './locales/zh-TW.json';

export type LocaleCode = 'zh-TW' | 'en';

export type TranslationNode = string | {[key: string]: TranslationNode};

const STORAGE_KEY = 'color-link-locale-v1';
const FALLBACK_LOCALE: LocaleCode = 'zh-TW';

export const LOCALES: Readonly<Record<LocaleCode, TranslationNode>> = {
  'zh-TW': zhTwDict,
  en: enDict,
};

export const SUPPORTED_LOCALES: readonly LocaleCode[] = Object.keys(LOCALES) as LocaleCode[];

type LocaleListener = (locale: LocaleCode) => void;

let currentLocale: LocaleCode = detectInitialLocale();
const listeners = new Set<LocaleListener>();

function detectInitialLocale(): LocaleCode {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_KEY) as LocaleCode | null;
      if (saved && saved in LOCALES) {
        return saved;
      }
    }
    if (typeof navigator !== 'undefined' && navigator.language) {
      if (navigator.language.toLowerCase().startsWith('zh')) {
        return 'zh-TW';
      }
      return 'en';
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
  return FALLBACK_LOCALE;
}

function resolveKey(dict: TranslationNode, key: string): string | undefined {
  const parts = key.split('.');
  let node: TranslationNode | undefined = dict;
  for (const part of parts) {
    if (!node || typeof node === 'string') {
      return undefined;
    }
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

export function getLocale(): LocaleCode {
  return currentLocale;
}

export function setLocale(locale: LocaleCode): void {
  if (!(locale in LOCALES) || locale === currentLocale) {
    return;
  }
  currentLocale = locale;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, locale);
    }
  } catch {
    // Ignore storage errors.
  }
  for (const listener of listeners) {
    listener(locale);
  }
}

export function toggleLocale(): LocaleCode {
  const next: LocaleCode = currentLocale === 'zh-TW' ? 'en' : 'zh-TW';
  setLocale(next);
  return next;
}

export function onLocaleChange(listener: LocaleListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function t(
  key: string,
  params?: Record<string, string | number>,
  locale: LocaleCode = currentLocale,
): string {
  const raw =
    resolveKey(LOCALES[locale], key) ??
    resolveKey(LOCALES[FALLBACK_LOCALE], key) ??
    key;

  if (!params) {
    return raw;
  }
  return raw.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
    token in params ? String(params[token]) : `{{${token}}}`,
  );
}
