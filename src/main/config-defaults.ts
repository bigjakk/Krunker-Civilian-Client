// Canonical config types and default values.
//
// This module has NO electron-store dependency on purpose: the preload bundle is
// sandboxed and can't pull Node modules, but it can import this for the single
// source of truth on defaults. config.ts wraps DEFAULT_CONFIG in the actual Store.

// Sky dome textures are referenced by user-asset ID. This one is deliberately not a
// real asset: the preload writes it into the map config, and main redirects the
// resulting texture request to a local file, so it never reaches the network.
// Shared here because both processes need the same number.
export const SKY_SENTINEL_ID = 9900001;

// Payload of the 'resolve-social-music' IPC: a remote URL passes straight through,
// a local file comes back as raw bytes for the renderer to wrap in a Blob. Declared
// here because main and both preload consumers have to agree on it — ipcRenderer
// .invoke is typed `any`, so a mismatch is otherwise silent until runtime.
export type SocialMusicSource = { url: string } | { bytes: Uint8Array; mime: string } | null;

export interface Keybind {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
}

export interface SavedAccount {
  label: string;
  username: string;
  password: string;
  // Account avatar image URL, captured from Krunker's rendered header (.ph-avatar)
  // after logging into the account — the custom picture for premium accounts, or
  // Krunker's default avatar for non-premium ones. Public asset URL, never a credential.
  avatarUrl?: string;
}

export interface ClientTimeRecord {
  totalMs: number;
  activeMs: number;
  longestSessionMs: number;
  days: Record<string, number>;
}

export interface AppConfig {
  window: {
    width: number;
    height: number;
    x: number | undefined;
    y: number | undefined;
    maximized: boolean;
    fullscreen: boolean;
  };
  performance: {
    fpsUnlocked: boolean;
    higherMaxFps: boolean;
    frameCap: number;
    menuFrameCap: number;
    processPriority: string;
    highPerformanceGpu: boolean;
  };
  game: {
    lastServer: string;
    socialTabBehaviour: 'New Window' | 'Same Window';
    rememberTabs: boolean;
    joinAsSpectator: boolean;
    rawInput: boolean;
    betterChat: boolean;
    autoHideChat: boolean;
    chatHistorySize: number;
    showPing: boolean;
    suspectPing: boolean;
    hpEnemyCounter: boolean;
    hideBunnies: boolean;
    hideTurfBanners: boolean;
    screenshotSave: boolean;
    headshotSound: 'off' | 'kill' | 'hit';
    tradeDingSound: string;
    tradeDingVolume: number;
    tradeDingSoundFile: string;
    tradeDingInterval: number;
  };
  keystrokes: {
    enabled: boolean;
    size: number;
    auxKey1: string;
    auxKey2: string;
    showAuxKeys: boolean;
    mouseEnabled: boolean;
  };
  // Named before it counted more than nukes; renaming would orphan saved settings
  nukeCounter: {
    enabled: boolean;
    stats: string[];
    goals: Record<string, number>;
    layout: 'stacked' | 'separate';
    session: boolean;
    background: boolean;
    scale: number;
    x: number;
    y: number;
    positions: Record<string, { x: number; y: number }>;
  };
  // Overlays placed in HUD move mode, by overlay: element centre as a percent of the HUD
  hudPositions: Record<string, { x: number; y: number }>;
  // Saved configs may still carry a retired `enabled` flag — don't reuse the name
  swapper: {
    path: string;
  };
  matchmaker: {
    enabled: boolean;
    regions: string[];
    gamemodes: string[];
    maps: string[];
    minPlayers: number;
    maxPlayers: number;
    minRemainingTime: number;
    openServerBrowser: boolean;
    sortByPlayers: boolean;
    hideSearchOverlay: boolean;
    rankedMatchSound: string;
    rankedMatchVolume: number;
    rankedMatchFlash: boolean;
  };
  keybinds: {
    reload: Keybind;
    newMatch: Keybind;
    copyGameLink: Keybind;
    joinFromClipboard: Keybind;
    devTools: Keybind;
    matchmaker: Keybind;
    matchmakerCancel: Keybind;
    fullscreenToggle: Keybind;
    screenshot: Keybind;
  };
  userscripts: {
    enabled: boolean;
    path: string;
  };
  ui: {
    showExitButton: boolean;
    showClientStats: boolean;
    deathscreenAnimation: boolean;
    fixSquishedText: boolean;
    gameBrightness: number;
    colorTint: string;
    colorTintStrength: number;
    hideMenuPopups: boolean;
    menuTimer: boolean;
    watermark: boolean;
    directServerPing: boolean;
    classicSocial: boolean;
    cssTheme: string;
    socialCssTheme: string;
    skyOverride: boolean;
    skyZenith: string;
    skyHorizon: string;
    skyImage: string;
    socialMusic: string;
    socialMusicVolume: number;
    socialMusicOnSocial: boolean;
    socialMusicOnMarket: boolean;
    loadingTheme: string;
    backgroundUrl: string;
    showChangelog: boolean;
    lastSeenVersion: string;
    skippedUpdateVersion: string;
  };
  discord: {
    enabled: boolean;
    showMapMode: boolean;
    showClass: boolean;
    showTimer: boolean;
    showStatus: boolean;
  };
  translator: {
    enabled: boolean;
    targetLanguage: string;
    showLanguageTag: boolean;
    customSkipWords: string;
    textColor: string;
    textStyle: 'normal' | 'italic' | 'bold' | 'bold-italic';
  };
  advanced: {
    removeUselessFeatures: boolean;
    perfTweaks: boolean;
    angleBackend: string;
    verboseLogging: boolean;
  };
  accounts: SavedAccount[];
  tabWindow: {
    width: number;
    height: number;
    x: number | undefined;
    y: number | undefined;
    maximized: boolean;
  };
  savedTabs: string[];
  clientStats: {
    since: number;
    client: ClientTimeRecord;
    guest: ClientTimeRecord;
    accounts: Record<string, ClientTimeRecord>;
  };
}

export const DEFAULT_KEYBINDS: AppConfig['keybinds'] = {
  reload:            { key: 'F5',     ctrl: false, shift: false, alt: false },
  newMatch:          { key: 'F4',     ctrl: false, shift: false, alt: false },
  copyGameLink:      { key: 'l',      ctrl: true,  shift: false, alt: false },
  joinFromClipboard: { key: 'j',      ctrl: true,  shift: false, alt: false },
  devTools:          { key: 'F12',    ctrl: false, shift: false, alt: false },
  matchmaker:        { key: 'F6',     ctrl: false, shift: false, alt: false },
  matchmakerCancel:  { key: 'Escape', ctrl: false, shift: false, alt: false },
  fullscreenToggle:  { key: 'F11',    ctrl: false, shift: false, alt: false },
  screenshot:        { key: 'F9',     ctrl: false, shift: false, alt: false },
};

export const DEFAULT_CONFIG: AppConfig = {
  window: {
    width: 1600,
    height: 900,
    x: undefined,
    y: undefined,
    maximized: false,
    fullscreen: false,
  },
  performance: {
    fpsUnlocked: true,
    higherMaxFps: false,
    frameCap: 0,
    menuFrameCap: 0,
    processPriority: 'Normal',
    highPerformanceGpu: true,
  },
  game: {
    lastServer: '',
    socialTabBehaviour: 'New Window',
    rememberTabs: false,
    joinAsSpectator: false,
    rawInput: true,
    betterChat: true,
    autoHideChat: false,
    chatHistorySize: 200,
    showPing: true,
    suspectPing: true,
    hpEnemyCounter: true,
    hideBunnies: false,
    hideTurfBanners: false,
    screenshotSave: false,
    headshotSound: 'off',
    tradeDingSound: 'off',
    tradeDingVolume: 40,
    tradeDingSoundFile: '',
    tradeDingInterval: 15,
  },
  keystrokes: {
    enabled: false,
    size: 2.5,
    auxKey1: 'r',
    auxKey2: 'n',
    showAuxKeys: true,
    mouseEnabled: false,
  },
  nukeCounter: {
    enabled: false,
    stats: ['nukes', 'kills', 'wins'],
    goals: {},
    layout: 'stacked',
    session: false,
    background: true,
    scale: 1,
    x: 85,
    y: 50,
    positions: {},
  },
  hudPositions: {},
  swapper: {
    path: '',
  },
  matchmaker: {
    enabled: true,
    regions: [],
    gamemodes: [],
    maps: [],
    minPlayers: 1,
    maxPlayers: 6,
    minRemainingTime: 120,
    openServerBrowser: true,
    sortByPlayers: false,
    hideSearchOverlay: false,
    rankedMatchSound: '',
    rankedMatchVolume: 100,
    rankedMatchFlash: true,
  },
  keybinds: DEFAULT_KEYBINDS,
  userscripts: {
    enabled: false,
    path: '',
  },
  ui: {
    showExitButton: true,
    showClientStats: false,
    deathscreenAnimation: true,
    fixSquishedText: true,
    gameBrightness: 100,
    colorTint: '#7169fb',
    colorTintStrength: 0,
    hideMenuPopups: false,
    menuTimer: true,
    watermark: true,
    directServerPing: false,
    classicSocial: false,
    cssTheme: 'disabled',
    socialCssTheme: 'disabled',
    skyOverride: false,
    skyZenith: '#1E5AA8',
    skyHorizon: '#9FD0F0',
    skyImage: 'disabled',
    socialMusic: '',
    socialMusicVolume: 40,
    socialMusicOnSocial: true,
    socialMusicOnMarket: false,
    loadingTheme: 'disabled',
    backgroundUrl: '',
    showChangelog: true,
    lastSeenVersion: '',
    skippedUpdateVersion: '',
  },
  discord: {
    enabled: true,
    showMapMode: true,
    showClass: true,
    showTimer: true,
    showStatus: true,
  },
  translator: {
    enabled: false,
    targetLanguage: 'en',
    showLanguageTag: true,
    customSkipWords: '',
    textColor: '#88ff88',
    textStyle: 'italic',
  },
  advanced: {
    removeUselessFeatures: true,
    perfTweaks: false,
    angleBackend: 'default',
    verboseLogging: false,
  },
  accounts: [],
  tabWindow: {
    width: 1280,
    height: 720,
    x: undefined,
    y: undefined,
    maximized: true,
  },
  savedTabs: [],
  clientStats: {
    since: 0,
    client: { totalMs: 0, activeMs: 0, longestSessionMs: 0, days: {} },
    guest: { totalMs: 0, activeMs: 0, longestSessionMs: 0, days: {} },
    accounts: {},
  },
};
