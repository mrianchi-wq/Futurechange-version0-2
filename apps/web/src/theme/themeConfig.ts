export type ThemeId =
  | "royal-purple"
  | "midnight-blue"
  | "emerald-green"
  | "crimson-red"
  | "black-gold"
  | "neon-magenta";

export type DisplayMode = "light" | "dark" | "system";
export type ResolvedAppearance = "light" | "dark";

export type ThemeDefinition = {
  id: ThemeId;
  name: string;
  subtitle: string;
  swatches: {
    canvasLight: string;
    canvasDark: string;
    primary: string;
    secondary: string;
    glow: string;
  };
};

export const DEFAULT_THEME: ThemeId = "royal-purple";
export const DEFAULT_DISPLAY_MODE: DisplayMode = "light";
export const APPEARANCE_STORAGE_KEY = "futurechange.appearance.v1";

export const THEME_OPTIONS: readonly ThemeDefinition[] = [
  {
    id: "royal-purple",
    name: "Royal Purple",
    subtitle: "Signature deep violet aurora and luminous amethyst highlights",
    swatches: {
      canvasLight: "#ebe4fc",
      canvasDark: "#120826",
      primary: "#6d28d9",
      secondary: "#9333ea",
      glow: "#c084fc"
    }
  },
  {
    id: "midnight-blue",
    name: "Midnight Blue",
    subtitle: "Executive sapphire depths with crisp electric-azure lighting",
    swatches: {
      canvasLight: "#e3ecfc",
      canvasDark: "#061128",
      primary: "#1d4ed8",
      secondary: "#0284c7",
      glow: "#60a5fa"
    }
  },
  {
    id: "emerald-green",
    name: "Emerald Green",
    subtitle: "Refined forest glass with balanced jade and teal accents",
    swatches: {
      canvasLight: "#dff5ed",
      canvasDark: "#041812",
      primary: "#047857",
      secondary: "#0d9488",
      glow: "#34d399"
    }
  },
  {
    id: "crimson-red",
    name: "Crimson Red",
    subtitle: "Architectural ruby depth with focused carmine action cues",
    swatches: {
      canvasLight: "#fae5ea",
      canvasDark: "#1a060c",
      primary: "#be123c",
      secondary: "#dc2626",
      glow: "#fb7185"
    }
  },
  {
    id: "black-gold",
    name: "Black & Gold",
    subtitle: "Obsidian neutral surfaces paired with burnished champagne gold",
    swatches: {
      canvasLight: "#f1ede4",
      canvasDark: "#0b0b0e",
      primary: "#8a5a12",
      secondary: "#c99a3b",
      glow: "#e5c685"
    }
  },
  {
    id: "neon-magenta",
    name: "Neon Magenta",
    subtitle: "Vivid plum luminescence with high-contrast fuchsia focus states",
    swatches: {
      canvasLight: "#f6e4f9",
      canvasDark: "#17061c",
      primary: "#a21caf",
      secondary: "#db2777",
      glow: "#e879f9"
    }
  }
] as const;

export const DISPLAY_MODE_OPTIONS: ReadonlyArray<{
  id: DisplayMode;
  label: string;
  description: string;
}> = [
  {
    id: "light",
    label: "Light",
    description: "Bright translucent glass surfaces over the tinted cinematic aura"
  },
  {
    id: "dark",
    label: "Dark",
    description: "Deep obsidian atmospheric surfaces tuned for low-light focus"
  },
  {
    id: "system",
    label: "System",
    description: "Automatically follows your device operating system appearance"
  }
];

export type StoredAppearance = {
  theme: ThemeId;
  mode: DisplayMode;
};

const VALID_THEMES = new Set<string>(THEME_OPTIONS.map(t => t.id));
const VALID_MODES = new Set<string>(["light", "dark", "system"]);

export function isValidThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && VALID_THEMES.has(value);
}

export function isValidDisplayMode(value: unknown): value is DisplayMode {
  return typeof value === "string" && VALID_MODES.has(value);
}

export function readStoredAppearance(): StoredAppearance {
  if (typeof window === "undefined") {
    return { theme: DEFAULT_THEME, mode: DEFAULT_DISPLAY_MODE };
  }
  try {
    const raw = window.localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) {
      return { theme: DEFAULT_THEME, mode: DEFAULT_DISPLAY_MODE };
    }
    const parsed = JSON.parse(raw) as Partial<StoredAppearance> | null;
    return {
      theme: isValidThemeId(parsed?.theme) ? parsed.theme : DEFAULT_THEME,
      mode: isValidDisplayMode(parsed?.mode) ? parsed.mode : DEFAULT_DISPLAY_MODE
    };
  } catch {
    return { theme: DEFAULT_THEME, mode: DEFAULT_DISPLAY_MODE };
  }
}

export function writeStoredAppearance(next: StoredAppearance): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ theme: next.theme, mode: next.mode })
    );
  } catch {
    // Ignore storage quota or private-mode restriction errors cleanly.
  }
}

export function resolveSystemAppearance(): ResolvedAppearance {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function resolveAppearance(mode: DisplayMode, systemAppearance: ResolvedAppearance): ResolvedAppearance {
  return mode === "system" ? systemAppearance : mode;
}
