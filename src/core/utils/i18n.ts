import { LanguageCore } from "@xxanderwp/translate-module";
import en from "../i18n/en";
import uk from "../i18n/uk";
import ru from "../i18n/ru";

type Lang = "en" | "uk" | "ru";

// Picks uk/ru/en from the system locale (env first, then ICU/OS default); anything else falls back to English.
function detectLanguage(): Lang {
  const candidates = [
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG,
    process.env.LANGUAGE,
    Intl.DateTimeFormat().resolvedOptions().locale,
  ];

  for (const value of candidates) {
    if (!value || value === "C" || value === "POSIX" || value.startsWith("C.")) {
      continue;
    }
    const code = value.toLowerCase().slice(0, 2);
    return code === "uk" || code === "ru" ? code : "en";
  }

  return "en";
}

const language = new LanguageCore({ en, uk, ru }, detectLanguage());

type TranslationKey = keyof typeof en;

function t(key: TranslationKey, ...args: (string | number)[]) {
  return language.translate(key, ...args);
}

export { t, language, detectLanguage };
export type { TranslationKey };
