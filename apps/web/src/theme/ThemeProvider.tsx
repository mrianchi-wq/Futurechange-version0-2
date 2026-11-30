import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from "react";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_DISPLAY_MODE,
  DEFAULT_THEME,
  THEME_OPTIONS,
  isValidDisplayMode,
  isValidThemeId,
  readStoredAppearance,
  resolveAppearance,
  resolveSystemAppearance,
  writeStoredAppearance,
  type DisplayMode,
  type ResolvedAppearance,
  type ThemeDefinition,
  type ThemeId
} from "./themeConfig";

type ThemeContextValue = {
  theme: ThemeId;
  mode: DisplayMode;
  resolvedAppearance: ResolvedAppearance;
  activeThemeDefinition: ThemeDefinition;
  setTheme: (theme: ThemeId) => void;
  setMode: (mode: DisplayMode) => void;
  resetAppearance: () => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

function applyDocumentTheme(theme: ThemeId, resolvedAppearance: ResolvedAppearance) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-appearance", resolvedAppearance);
  root.classList.toggle("dark", resolvedAppearance === "dark");
  root.style.colorScheme = resolvedAppearance;

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  const def = THEME_OPTIONS.find(item => item.id === theme) ?? THEME_OPTIONS[0];
  if (metaTheme) {
    metaTheme.setAttribute(
      "content",
      resolvedAppearance === "dark" ? def.swatches.canvasDark : def.swatches.canvasLight
    );
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [initial] = useState(() => readStoredAppearance());
  const [theme, setThemeState] = useState<ThemeId>(initial.theme);
  const [mode, setModeState] = useState<DisplayMode>(initial.mode);
  const [systemAppearance, setSystemAppearance] = useState<ResolvedAppearance>(() =>
    resolveSystemAppearance()
  );

  const resolvedAppearance = resolveAppearance(mode, systemAppearance);

  useEffect(() => {
    applyDocumentTheme(theme, resolvedAppearance);
  }, [theme, resolvedAppearance]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      setSystemAppearance(mediaQuery.matches ? "dark" : "light");
    };
    handleChange();
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== APPEARANCE_STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as { theme?: unknown; mode?: unknown };
        if (isValidThemeId(parsed.theme)) setThemeState(parsed.theme);
        if (isValidDisplayMode(parsed.mode)) setModeState(parsed.mode);
      } catch {
        // Ignore malformed external writes cleanly.
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const setTheme = useCallback(
    (nextTheme: ThemeId) => {
      setThemeState(nextTheme);
      writeStoredAppearance({ theme: nextTheme, mode });
    },
    [mode]
  );

  const setMode = useCallback(
    (nextMode: DisplayMode) => {
      setModeState(nextMode);
      writeStoredAppearance({ theme, mode: nextMode });
    },
    [theme]
  );

  const resetAppearance = useCallback(() => {
    setThemeState(DEFAULT_THEME);
    setModeState(DEFAULT_DISPLAY_MODE);
    writeStoredAppearance({ theme: DEFAULT_THEME, mode: DEFAULT_DISPLAY_MODE });
  }, []);

  const activeThemeDefinition = useMemo(
    () => THEME_OPTIONS.find(item => item.id === theme) ?? THEME_OPTIONS[0],
    [theme]
  );

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      mode,
      resolvedAppearance,
      activeThemeDefinition,
      setTheme,
      setMode,
      resetAppearance
    }),
    [theme, mode, resolvedAppearance, activeThemeDefinition, setTheme, setMode, resetAppearance]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used inside ThemeProvider.");
  }
  return ctx;
}
