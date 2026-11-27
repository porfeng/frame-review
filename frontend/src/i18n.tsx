import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export type Lang = 'zh' | 'en';
export type Theme = 'obsidian' | 'light' | 'sage';

type LangContextValue = {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (zh: string, en: string) => string;
  theme: Theme;
  setTheme: (theme: Theme) => void;
};

const LangContext = createContext<LangContextValue>({
  lang: 'zh',
  setLang: () => {},
  t: (zh) => zh,
  theme: 'obsidian',
  setTheme: () => {},
});

function readStorage<T extends string>(key: string, valid: readonly T[], fallback: T): T {
  try {
    const val = localStorage.getItem(key) as T | null;
    if (val && valid.includes(val)) return val;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function UIProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => readStorage('frame-lang', ['zh', 'en'] as const, 'zh'));
  const [theme, setThemeState] = useState<Theme>(() => readStorage('frame-theme', ['obsidian', 'light', 'sage'] as const, 'obsidian'));

  const setLang = (next: Lang) => {
    setLangState(next);
    try {
      localStorage.setItem('frame-lang', next);
    } catch {
      // ignore
    }
  };

  const setTheme = (next: Theme) => {
    setThemeState(next);
    try {
      localStorage.setItem('frame-theme', next);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    document.title = lang === 'en' ? 'Frame · Photo Review Workbench' : 'Frame · 图片评审工作台';
  }, [lang]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const t = (zh: string, en: string) => (lang === 'en' ? en : zh);

  return <LangContext.Provider value={{ lang, setLang, t, theme, setTheme }}>{children}</LangContext.Provider>;
}

export function useUI() {
  return useContext(LangContext);
}

export function formatModelName(modelId: string, size?: string | null, short = false): string {
  if (modelId === 'topiq_nr') return short ? 'TOPIQ' : 'TOPIQ-NR';
  if (modelId === 'aesthetic_predictor') return short ? 'AP V2.5' : 'Aesthetic Predictor V2.5';
  if (modelId === 'qrealign') {
    const tier = size ? size.charAt(0).toUpperCase() + size.slice(1) : 'Mini';
    return short ? `QR-${tier}` : `Q-ReAlign ${tier}`;
  }
  if (modelId === 'qwen') return short ? 'Qwen' : 'Qwen3.5-4B';
  if (modelId === 'qinsight') return 'Q-Insight';
  if (modelId === 'framelite') return 'FrameLite';
  return modelId;
}
