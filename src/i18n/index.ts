import enDict from './locales/en.json';
import zhTwDict from './locales/zh-TW.json';

export type LocaleCode = 'zh-TW' | 'en';

export type TranslationNode = string | {[key: string]: TranslationNode};

const STORAGE_KEY = 'color-link-locale-v1';
/** Used until the player picks a language, whatever the browser is set to. */
const DEFAULT_LOCALE: LocaleCode = 'en';

export const LOCALES: Readonly<Record<LocaleCode, TranslationNode>> = {
  'zh-TW': zhTwDict,
  en: enDict,
};

export const SUPPORTED_LOCALES: readonly LocaleCode[] = Object.keys(LOCALES) as LocaleCode[];

type LocaleListener = (locale: LocaleCode) => void;

let currentLocale: LocaleCode = detectInitialLocale();
const listeners = new Set<LocaleListener>();
applyDocumentLanguage();

/** Keeps the page language right, which also picks the correct Chinese glyphs. */
function applyDocumentLanguage(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = currentLocale;
  }
}

function detectInitialLocale(): LocaleCode {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_KEY) as LocaleCode | null;
      if (saved && saved in LOCALES) {
        return saved;
      }
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
  return DEFAULT_LOCALE;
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
  applyDocumentLanguage();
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
    resolveKey(LOCALES[DEFAULT_LOCALE], key) ??
    key;

  if (!params) {
    return raw;
  }
  return raw.replace(/\{\{(\w+)\}\}/g, (_, token: string) =>
    token in params ? String(params[token]) : `{{${token}}}`,
  );
}
