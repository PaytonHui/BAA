import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { GrokPet } from "./components/GrokPet";
import { pushPhoneReminder } from "./lib/phoneLink";
import { publishScheduleToCompanion } from "./lib/macSync";
import { usePetLife } from "./hooks/usePetLife";
import { useOrbitHover } from "./hooks/useOrbitHover";
import { usePetClickThrough } from "./hooks/usePetClickThrough";
import {
  loadLightColorMode,
  saveLightColorMode,
  type LightColorMode,
} from "./lib/lightColors";
import {
  birthdayCareLines,
  getNewJeansBirthdayToday,
  type NewJeansBirthdayToday,
} from "./lib/defaultCalendar";
import {
  getUserBirthdayToday,
  userBirthdayCareLines,
  type UserBirthdayToday,
} from "./lib/userProfile";

import {
  ANIM_DURATION_MS,
  nextCue,
  NO_CUE,
  type AnimCue,
  type AnimKind,
} from "./lib/animCues";
import {
  flushScheduleToDisk,
  forgetScheduleIds,
  careScheduleTitles,
  getDueReminders,
  hydrateReminded,
  hydrateSchedule,
  loadSchedule,
  markReminded,
  reloadScheduleFromDisk,
  saveSchedule,
  saveScheduleAsync,
  todayKey,
  type ScheduleEvent,
} from "./lib/schedule";
import {
  CARE_PANEL_W,
  petSizeAt,
  pickBubbleSide,
  resizePetScale,
  type BubbleSide,
  type PanelDock,
} from "./lib/windowLayout";
import {
  hideChatWindow,
  repositionChatWindow,
  showChatWindow,
} from "./lib/chatWindow";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  hideAllPanelWindows,
  hidePanelWindow,
  nudgeOpenPanelWindows,
  pickSideOppositePanel,
  repositionPanelWindow,
  resizePanelWindow,
  showPanelWindow,
  type PanelKind,
} from "./lib/panelWindow";
// login panel uses showPanelWindow("login")
import {
  loadHomeScale,
  loadPetScale,
  savePetScale,
  scaleFromWheel,
} from "./lib/petScale";
import {
  CARE_BUBBLE_MS,
  HOROSCOPE_BUBBLE_MS,
  WEATHER_FX_MS,
  careBusyRetryMs,
  markCareNeedShown,
  nextCareDelayMs,
  pickCareLine,
  weatherCareLines,
  type CareKind,
} from "./lib/careMessages";
import type { FortuneScores } from "./lib/zodiac";
import {
  fetchWeather,
  loadCachedWeather,
  markWeatherFxShown,
  weatherFxDue,
  weatherFxSignature,
  weatherNeedsUmbrella,
  type WeatherSnapshot,
} from "./lib/weather";
import { handleMuteChanged, playNotice, playReminder } from "./lib/sounds";
import type {
  AppConfig,
  PetExpression,
} from "./types";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";

/** Shared zoom RAF — dock-home and Settings size picker. */
let scaleHomeRaf = 0;

function animatePetScaleTo(
  scaleRef: MutableRefObject<number>,
  setScale: Dispatch<SetStateAction<number>>,
  to: number,
  opts?: {
    /** Grow/shrink the OS window with the 3D stick (Settings). Off for dock float. */
    resizeWindow?: boolean;
    onDone?: () => void;
  }
) {
  if (scaleHomeRaf) {
    cancelAnimationFrame(scaleHomeRaf);
    scaleHomeRaf = 0;
  }
  const from = scaleRef.current;
  if (Math.abs(from - to) < 0.002) {
    scaleRef.current = to;
    setScale(to);
    savePetScale(to);
    if (opts?.resizeWindow) void resizePetScale(to);
    opts?.onDone?.();
    return;
  }
  // Similar duration to a finger pinch across the Small↔Large range
  const durationMs = Math.min(680, Math.max(400, Math.abs(to - from) * 920));
  const t0 = performance.now();
  let lastResize = 0;
  const tick = (now: number) => {
    const u = Math.min(1, (now - t0) / durationMs);
    // ease-out cubic — same curve as dock landing / pinch settle
    const e = 1 - (1 - u) ** 3;
    const next = from + (to - from) * e;
    scaleRef.current = next;
    setScale(next);
    if (opts?.resizeWindow && now - lastResize >= 16) {
      lastResize = now;
      void resizePetScale(next);
    }
    if (u < 1) {
      scaleHomeRaf = requestAnimationFrame(tick);
    } else {
      scaleHomeRaf = 0;
      scaleRef.current = to;
      setScale(to);
      savePetScale(to);
      if (opts?.resizeWindow) {
        void resizePetScale(to).then(() => opts.onDone?.());
      } else {
        opts?.onDone?.();
      }
    }
  };
  scaleHomeRaf = requestAnimationFrame(tick);
}

/** Ease zoom back to default while the native window floats home (~0.5s). */
function animatePetScaleHome(
  scaleRef: MutableRefObject<number>,
  setScale: Dispatch<SetStateAction<number>>,
  onDone?: () => void
) {
  animatePetScaleTo(scaleRef, setScale, loadHomeScale(), { onDone });
}

export default function App() {
  const [expression, setExpression] = useState<PetExpression>("idle");
  const [chatOpen, setChatOpen] = useState(false);

  /**
   * Window/layout shell (main WebGL window only):
   * - compact: pet only
   * - menu: side panel beside lightstick
   * Chat / calendar / color / settings / link use separate windows
   * so this shell never resizes for them (no open/close flash).
   */
  const [shell, setShell] = useState<"compact" | "menu">("compact");
  /** Dock used only for care-bubble side strip collapse */
  const [panelDock, setPanelDock] = useState<PanelDock>("top");
  const panelDockRef = useRef<PanelDock>("top");
  panelDockRef.current = panelDock;
  const [loading, setLoading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuOpenRef = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [colorPickerOpen, setColorPickerOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const calendarOpenRef = useRef(false);
  const [calendarLarge, setCalendarLarge] = useState(false);
  const calendarLargeRef = useRef(false);
  const [chatLarge, setChatLarge] = useState(false);
  const chatLargeRef = useRef(false);
  const colorPickerOpenRef = useRef(false);
  const settingsOpenRef = useRef(false);
  const linkOpenRef = useRef(false);
  const loginOpenRef = useRef(false);
  /** Hover-zoom size of the lightstick (wheel / pinch while cursor on pet) */
  const [petScale, setPetScale] = useState(() =>
    typeof window !== "undefined" ? loadPetScale() : 1
  );
  const petScaleRef = useRef(petScale);
  petScaleRef.current = petScale;
  const [schedule, setSchedule] = useState<ScheduleEvent[]>(() =>
    typeof window !== "undefined" ? loadSchedule() : []
  );

  // Load schedule from disk so plans survive quit/relaunch
  useEffect(() => {
    void (async () => {
      const events = await hydrateSchedule();
      setSchedule(events);
      await hydrateReminded();
      void publishScheduleToCompanion(events);
    })();
  }, []);

  // Flush plans to disk on quit — only if we have plans in memory
  useEffect(() => {
    const flush = () => {
      const list = loadSchedule();
      if (!list.length) return;
      void flushScheduleToDisk().catch(() => undefined);
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, []);
  const [lightColor, setLightColor] = useState<LightColorMode>(() =>
    typeof window !== "undefined" ? loadLightColorMode() : "cycle"
  );
  /** NewJeans member birthday — locks LED color all day */
  const [birthdayToday, setBirthdayToday] =
    useState<NewJeansBirthdayToday | null>(() =>
      typeof window !== "undefined" ? getNewJeansBirthdayToday() : null
    );
  const birthdayTodayRef = useRef(birthdayToday);
  birthdayTodayRef.current = birthdayToday;
  /** User birthday — bunny party, fav color tint, color pick stays free */
  const [userBirthdayToday, setUserBirthdayToday] =
    useState<UserBirthdayToday | null>(() =>
      typeof window !== "undefined" ? getUserBirthdayToday() : null
    );
  const userBirthdayTodayRef = useRef(userBirthdayToday);
  userBirthdayTodayRef.current = userBirthdayToday;
  /**
   * Stick color: member birthday locks to member color.
   * User birthday may soft-tint to fave color (not locked — user can still change).
   */
  const effectiveLightColor: LightColorMode = birthdayToday
    ? birthdayToday.color
    : lightColor;
  /** Hearts / bunnies for celebration FX */
  const celebrationEmoji =
    birthdayToday?.heart ?? userBirthdayToday?.emoji ?? null;
  /** Live weather for care tips + sun/rain FX on the stick */
  const [weather, setWeather] = useState<WeatherSnapshot | null>(() =>
    typeof window !== "undefined" ? loadCachedWeather() : null
  );
  const weatherRef = useRef(weather);
  weatherRef.current = weather;
  const [, setConfig] = useState<AppConfig | null>(null);
  const [animCue, setAnimCue] = useState<AnimCue>(NO_CUE);
  /** Until this timestamp, other one-shot motions are blocked */
  const motionBusyUntilRef = useRef(0);
  /** Weather FX / weather care bubble currently owning the stick */
  const weatherMotionActiveRef = useRef(false);
  /** Idle daily-care speech bubble (old-school WA) beside the pet */
  const [careBubble, setCareBubble] = useState<{
    text: string;
    kind: CareKind;
    emoji: string;
    title?: string;
    scores?: FortuneScores;
    side: BubbleSide;
    visible: boolean;
  } | null>(null);
  const careLastTextRef = useRef("");
  const careFirstRef = useRef(true);
  /** Care strip open; side is chosen like panels (into free space) */
  const careOpenRef = useRef(false);
  const careSideRef = useRef<BubbleSide>("right");
  const careRescheduleRef = useRef<() => void>(() => undefined);
  const showCareNowRef = useRef<() => void>(() => undefined);
  /** Forced line (calendar horoscope) — shows even if a panel is open */
  const showForcedCareRef = useRef<
    (line: {
      text: string;
      kind: CareKind;
      emoji: string;
      title?: string;
      scores?: FortuneScores;
    }) => void
  >(() => undefined);
  /** Force a weather care bubble (Mac wake / chat weather ask) */
  const forceWeatherCareRef = useRef<
    (w: WeatherSnapshot, duringChat?: boolean) => void | Promise<void>
  >(() => undefined);
  /**
   * Weather clip. A typed weather question also opens the care bubble
   * beside the pet, on the side opposite the chat window.
   */
  const [weatherFxForced, setWeatherFxForced] = useState(false);
  const weatherFxForceTimerRef = useRef(0);
  const weatherFxForcedRef = useRef(false);
  /**
   * Weather was requested, but the stick is still finishing a turn or gesture.
   * Motion stops accepting new cues now. The rain/sun clip starts after.
   */
  const [weatherHold, setWeatherHold] = useState(false);
  /** True once the current move has finished and the face is toward the camera. */
  const [bodyReady, setBodyReady] = useState(true);
  const pendingWeatherStartRef = useRef<(() => void) | null>(null);
  const weatherHoldFallbackRef = useRef(0);
  /** True from the moment a clip is requested until it actually starts. */
  const weatherMomentBusyRef = useRef(false);
  const [pointerNorm, setPointerNorm] = useState<{
    x: number;
    y: number;
  } | null>(null);
  /** Smoothed drag velocity (screen px/s) for move effects */
  const [dragMotion, setDragMotion] = useState({
    vx: 0,
    vy: 0,
    speed: 0,
    dragging: false,
  });
  /**
   * Two-finger free-look: rotate 3D model; freezes all pet motion while active.
   * Trackpad pixel scroll / two-finger touch → rotate; pinch (ctrl+wheel) → zoom.
   */
  const freeLookRef = useRef({
    active: false,
    yaw: 0,
    pitch: 0,
    idleUntil: 0,
  });
  const [freeLook, setFreeLook] = useState({
    active: false,
    yaw: 0,
    pitch: 0,
  });
  const freeLookTouchRef = useRef<{
    idA: number;
    idB: number;
    lastX: number;
    lastY: number;
  } | null>(null);
  const dragVelRef = useRef({
    vx: 0,
    vy: 0,
    lastT: 0,
    lastX: 0,
    lastY: 0,
  });
  /** Cursor grab in physical pixels so a long drag cannot fall behind the pointer. */
  const dragFollowRef = useRef({
    factor: 1,
    grabX: 0,
    grabY: 0,
    ready: false,
    lastX: 0,
    lastY: 0,
    pendingX: 0,
    pendingY: 0,
    hasPending: false,
    flying: false,
  });

  /** Birthday motion end time — weather waits for this when it's a member day */
  const birthdayPlayingUntilRef = useRef(0);

  /** Stop forced weather FX so birthday can take the stage */
  const clearWeatherFxForce = useCallback(() => {
    window.clearTimeout(weatherFxForceTimerRef.current);
    window.clearTimeout(weatherHoldFallbackRef.current);
    pendingWeatherStartRef.current = null;
    setWeatherHold(false);
    setWeatherFxForced(false);
    weatherFxForcedRef.current = false;
    if (careBubbleRef.current?.kind !== "weather") {
      weatherMotionActiveRef.current = false;
    }
  }, []);

  /** Pet finished the move it was in. Start a queued weather clip, if any. */
  const onBodyReady = useCallback((ready: boolean) => {
    setBodyReady(ready);
    if (!ready) return;
    const start = pendingWeatherStartRef.current;
    if (!start) return;
    pendingWeatherStartRef.current = null;
    window.clearTimeout(weatherHoldFallbackRef.current);
    start();
  }, []);

  /**
   * Fire a one-shot stick motion.
   * Birthday is always #1 priority — can interrupt weather / other cues.
   * Other kinds refuse if weather is up or another motion is still playing.
   */
  const fireAnim = useCallback(
    (kind: AnimKind) => {
      if (kind === "none") return false;
      const now = Date.now();
      const ms = ANIM_DURATION_MS[kind] ?? 800;

      if (kind === "birthday") {
        // Highest priority: clear weather lock/FX and own the stick
        clearWeatherFxForce();
        if (careBubbleRef.current?.kind === "weather") {
          setCareBubble(null);
          careOpenRef.current = false;
          void hidePanelWindow("care");
        }
        weatherMotionActiveRef.current = false;
        motionBusyUntilRef.current = now + ms;
        birthdayPlayingUntilRef.current = now + ms;
        setAnimCue((prev) => nextCue(prev, kind));
        return true;
      }

      if (weatherMotionActiveRef.current) return false;
      if (now < birthdayPlayingUntilRef.current) return false;
      // Horoscope click should always sparkle, even if another bob is playing
      if (kind !== "horoscope" && now < motionBusyUntilRef.current) return false;
      motionBusyUntilRef.current = now + ms;
      setAnimCue((prev) => nextCue(prev, kind));
      return true;
    },
    [clearWeatherFxForce]
  );

  /** True if member or user birthday should celebrate today */
  const isAnyBirthdayToday = useCallback(() => {
    return !!(getNewJeansBirthdayToday() || getUserBirthdayToday());
  }, []);

  /**
   * Play (or finish) birthday celebration, then resolve.
   * Member days first; else user birthday. Weather waits after this.
   */
  const ensureBirthdayThen = useCallback(async () => {
    const member = getNewJeansBirthdayToday();
    const user = getUserBirthdayToday();
    if (!member && !user) {
      const wait = Math.max(0, motionBusyUntilRef.current - Date.now());
      if (wait > 0) {
        await new Promise<void>((r) => window.setTimeout(r, wait + 40));
      }
      return;
    }

    const now = Date.now();
    if (now >= birthdayPlayingUntilRef.current) {
      // Soft-tint to fave color on user birthday (not locked, not persisted)
      if (!member && user?.color) {
        setLightColor(user.color);
      }
      fireAnim("birthday");
      setExpression("happy");
      window.setTimeout(() => setExpression("idle"), 2800);
    }
    const wait = Math.max(0, birthdayPlayingUntilRef.current - Date.now());
    if (wait > 0) {
      await new Promise<void>((r) => window.setTimeout(r, wait + 80));
    }
  }, [fireAnim]);

  // Birthday day: member lock / user bunny party (weather will wait)
  useEffect(() => {
    const refresh = () => {
      setBirthdayToday(getNewJeansBirthdayToday());
      setUserBirthdayToday(getUserBirthdayToday());
    };
    refresh();
    const anyBday = isAnyBirthdayToday();
    let celebrateT: number | undefined;
    let pulseT: number | undefined;
    if (anyBday) {
      celebrateT = window.setTimeout(() => {
        void ensureBirthdayThen();
      }, 900);
      pulseT = window.setInterval(() => {
        if (!isAnyBirthdayToday()) return;
        void ensureBirthdayThen();
      }, 50 * 60_000);
    }
    const dayPoll = window.setInterval(() => {
      refresh();
    }, 60_000);
    // Settings saved fav/birthday — refresh celebration state
    let unProfile: (() => void) | undefined;
    void listen("user-profile-changed", () => {
      refresh();
    }).then((u) => {
      unProfile = u;
    });
    return () => {
      if (celebrateT) window.clearTimeout(celebrateT);
      if (pulseT) window.clearInterval(pulseT);
      window.clearInterval(dayPoll);
      unProfile?.();
    };
  }, [ensureBirthdayThen, isAnyBirthdayToday]);

  // Keep companion schedule fresh for phone Wi‑Fi sync (publish often)
  useEffect(() => {
    void publishScheduleToCompanion(schedule);
    // First paint sometimes races companion boot — republish shortly after
    const t0 = window.setTimeout(
      () => void publishScheduleToCompanion(loadSchedule()),
      800
    );
    const t1 = window.setTimeout(
      () => void publishScheduleToCompanion(loadSchedule()),
      2500
    );
    const t = window.setInterval(() => {
      void publishScheduleToCompanion(loadSchedule());
    }, 15_000);
    return () => {
      window.clearTimeout(t0);
      window.clearTimeout(t1);
      window.clearInterval(t);
    };
  }, [schedule]);

  const { lifeState, facing, setPaused, setHomeHere, poke } = usePetLife();

  const orbit = useOrbitHover({
    onOrbitStart: () => {
      setPaused(true);
      setExpression("happy");
    },
    onOrbitEnd: () => {
      setExpression("idle");
      setHomeHere();
      if (!chatOpenRef.current) setPaused(false);
    },
  });

  const dragRef = useRef<{
    lastX: number;
    lastY: number;
    moved: boolean;
    dragging: boolean;
  } | null>(null);
  const chatOpenRef = useRef(false);
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const busyForCareRef = useRef(false);
  /** Bumps on each open/close to ignore stale async layout ops */
  const layoutGenRef = useRef(0);
  const layoutBusyRef = useRef(false);
  chatOpenRef.current = chatOpen;
  chatLargeRef.current = chatLarge;
  calendarOpenRef.current = calendarOpen;
  calendarLargeRef.current = calendarLarge;
  colorPickerOpenRef.current = colorPickerOpen;
  settingsOpenRef.current = settingsOpen;
  linkOpenRef.current = linkOpen;
  loginOpenRef.current = loginOpen;
  menuOpenRef.current = menuOpen;
  const careBubbleRef = useRef(careBubble);
  careBubbleRef.current = careBubble;

  /** Labels of currently open overlay panels (for drag-follow). */
  const openPanelKinds = useCallback((): PanelKind[] => {
    const kinds: PanelKind[] = [];
    if (chatOpenRef.current) kinds.push("chat");
    if (calendarOpenRef.current) kinds.push("calendar");
    if (colorPickerOpenRef.current) kinds.push("color");
    if (settingsOpenRef.current) kinds.push("settings");
    if (linkOpenRef.current) kinds.push("link");
    if (loginOpenRef.current) kinds.push("login");
    if (menuOpenRef.current) kinds.push("menu");
    if (careOpenRef.current || careBubbleRef.current) kinds.push("care");
    return kinds;
  }, []);

  /** App paused from Dock / tray — hide pet & stop care bubbles */
  const [appPaused, setAppPaused] = useState(false);
  const appPausedRef = useRef(false);
  appPausedRef.current = appPaused;

  // Don't spawn NEW care bubbles while busy / paused
  busyForCareRef.current =
    appPaused ||
    chatOpen ||
    colorPickerOpen ||
    calendarOpen ||
    menuOpen ||
    settingsOpen ||
    linkOpen ||
    loginOpen ||
    loading ||
    layoutBusyRef.current ||
    !!careBubble; // one at a time

  useEffect(() => {
    // Orbit pause is handled in onOrbitStart/End
    if (orbit.isOrbiting()) return;
    setPaused(
      chatOpen ||
        settingsOpen ||
        linkOpen ||
        loginOpen ||
        colorPickerOpen ||
        calendarOpen ||
        menuOpen ||
        loading
    );
  }, [
    chatOpen,
    settingsOpen,
    linkOpen,
    loginOpen,
    colorPickerOpen,
    calendarOpen,
    menuOpen,
    loading,
    setPaused,
    orbit,
  ]);

  // Keep open* stable for tray / menu-window listeners via refs
  const openChatRef = useRef<() => void>(() => undefined);
  const openColorRef = useRef<() => void>(() => undefined);
  const openCalendarRef = useRef<() => void>(() => undefined);
  const openSettingsRef = useRef<() => void>(() => undefined);
  const openLoginRef = useRef<() => void>(() => undefined);
  const syncCalendarRef = useRef<() => void>(() => undefined);
  const hideRef = useRef<() => void>(() => undefined);
  const quitRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<string>("pet-tray", (ev) => {
      const action = ev.payload;
      if (action === "pause") {
        setAppPaused(true);
        setCareBubble(null);
        careOpenRef.current = false;
        setChatOpen(false);
        chatOpenRef.current = false;
        setMenuOpen(false);
        menuOpenRef.current = false;
        setCalendarOpen(false);
        setColorPickerOpen(false);
        setSettingsOpen(false);
        setLinkOpen(false);
        setLoginOpen(false);
        setShell("compact");
        void hideAllPanelWindows();
        return;
      }
      // Dock click / tray Start — float home + ease zoom back to default
      if (
        action === "resume" ||
        action === "show" ||
        action === "dock-center"
      ) {
        setAppPaused(false);
        setCareBubble(null);
        careOpenRef.current = false;
        setChatOpen(false);
        chatOpenRef.current = false;
        setMenuOpen(false);
        menuOpenRef.current = false;
        setCalendarOpen(false);
        setColorPickerOpen(false);
        setSettingsOpen(false);
        setLinkOpen(false);
        setLoginOpen(false);
        setShell("compact");
        setPanelDock("top");
        void hideAllPanelWindows();
        fireAnim("wake");
        // Rust starts a float to the unscaled 220×324. Retarget it to the
        // saved size so the stage and the window stay the same rectangle.
        // A mismatch parks the head in a corner and clicks pass through it.
        const home = loadHomeScale();
        const { w, h } = petSizeAt(home);
        void invoke("float_to_center_sized", { width: w, height: h }).catch(
          () => undefined
        );
        animatePetScaleHome(petScaleRef, setPetScale, () => setHomeHere());
        return;
      }
      if (action === "dock-center-done") {
        // Native float finished — lock scale and window to the chosen size
        const home = loadHomeScale();
        petScaleRef.current = home;
        setPetScale(home);
        savePetScale(home);
        void resizePetScale(home);
        setHomeHere();
        return;
      }
      // Any feature from tray also resumes
      setAppPaused(false);
      if (action === "chat") openChatRef.current();
      if (action === "color") openColorRef.current();
      if (action === "calendar") openCalendarRef.current();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [fireAnim]);

  // Separate chat window → pet expressions + schedule refresh
  useEffect(() => {
    const unsubs: Array<() => void> = [];
    void listen<{ expression?: PetExpression; anim?: string }>(
      "chat-to-pet",
      (ev) => {
        const expr = ev.payload?.expression;
        if (expr) {
          setExpression(expr);
          window.setTimeout(() => setExpression("idle"), 1600);
        }
        if (ev.payload?.anim) fireAnim(ev.payload.anim as AnimCue["kind"]);
      }
    ).then((u) => unsubs.push(u));
    void listen("chat-closed", () => {
      setChatOpen(false);
      chatOpenRef.current = false;
      setChatLarge(false);
    }).then((u) => unsubs.push(u));
    void listen("calendar-closed", () => {
      setCalendarOpen(false);
      calendarOpenRef.current = false;
      setCalendarLarge(false);
      calendarLargeRef.current = false;
    }).then((u) => unsubs.push(u));
    void listen("color-closed", () => {
      setColorPickerOpen(false);
    }).then((u) => unsubs.push(u));
    void listen("settings-closed", () => {
      setSettingsOpen(false);
    }).then((u) => unsubs.push(u));
    void listen("link-closed", () => {
      setLinkOpen(false);
    }).then((u) => unsubs.push(u));
    void listen("login-closed", () => {
      setLoginOpen(false);
    }).then((u) => unsubs.push(u));
    void listen("menu-closed", () => {
      setMenuOpen(false);
      menuOpenRef.current = false;
    }).then((u) => unsubs.push(u));
    void listen<{ action?: string }>("menu-action", (ev) => {
      const action = ev.payload?.action;
      if (!action) return;
      setMenuOpen(false);
      menuOpenRef.current = false;
      switch (action) {
        case "chat":
          void openChatRef.current();
          break;
        case "calendar":
          void openCalendarRef.current?.();
          break;
        case "color":
          void openColorRef.current();
          break;
        case "settings":
          void openSettingsRef.current?.();
          break;
        case "login":
          void openLoginRef.current?.();
          break;
        case "sync":
          void syncCalendarRef.current?.();
          break;
        case "hide":
          void hideRef.current?.();
          break;
        case "quit":
          void quitRef.current?.();
          break;
        default:
          break;
      }
    }).then((u) => unsubs.push(u));
    void listen("grok-logged-in", () => {
      setLoginOpen(false);
      void hidePanelWindow("login");
    }).then((u) => unsubs.push(u));
    void listen<{ mode?: LightColorMode }>("color-changed", (ev) => {
      // Member birthday only: stick color locked — user birthday stays free
      if (birthdayTodayRef.current || getNewJeansBirthdayToday()) return;
      const mode = ev.payload?.mode;
      if (!mode) return;
      setLightColor(mode);
      saveLightColorMode(mode);
      fireAnim("color");
    }).then((u) => unsubs.push(u));
    void listen<{ cfg?: AppConfig }>("settings-saved", (ev) => {
      if (ev.payload?.cfg) setConfig(ev.payload.cfg);
    }).then((u) => unsubs.push(u));
    void listen<{ scale?: number }>("pet-scale-preset-changed", (ev) => {
      const next =
        typeof ev.payload?.scale === "number"
          ? ev.payload.scale
          : loadHomeScale();
      animatePetScaleTo(petScaleRef, setPetScale, next, {
        resizeWindow: true,
        onDone: () => {
          const kinds = openPanelKinds();
          kinds.forEach((k) => {
            void repositionPanelWindow(k);
          });
        },
      });
    }).then((u) => unsubs.push(u));
    void listen<{ muted?: boolean }>("mute-changed", (ev) => {
      handleMuteChanged(ev.payload);
    }).then((u) => unsubs.push(u));
    void listen<{ large?: boolean }>("calendar-toggle-size", (ev) => {
      const next = !!ev.payload?.large;
      setCalendarLarge(next);
      void resizePanelWindow("calendar", next);
    }).then((u) => unsubs.push(u));
    void listen<{ large?: boolean }>("chat-toggle-size", (ev) => {
      const next = !!ev.payload?.large;
      setChatLarge(next);
      chatLargeRef.current = next;
      void resizePanelWindow("chat", next);
    }).then((u) => unsubs.push(u));
    void listen<{ removed?: string[] }>("schedule-updated", (ev) => {
      const removed = ev.payload?.removed?.filter(Boolean);
      if (removed?.length) forgetScheduleIds(removed);
      void reloadScheduleFromDisk().then((events) => {
        setSchedule(events);
        void publishScheduleToCompanion(events);
      });
    }).then((u) => unsubs.push(u));
    return () => unsubs.forEach((u) => u());
  }, [fireAnim]);

  const collapseCareLayout = useCallback(async () => {
    if (!careOpenRef.current) return;
    careOpenRef.current = false;
    await hidePanelWindow("care");
  }, []);

  /** Pick a side for the floating care window (pet size never changes). */
  const ensureCareStrip = useCallback(async (): Promise<BubbleSide> => {
    const side = await pickBubbleSide();
    careSideRef.current = side;
    return side;
  }, []);

  const presentCareWindow = useCallback(
    async (payload: {
      text: string;
      kind: CareKind;
      emoji: string;
      title?: string;
      scores?: FortuneScores;
      side: BubbleSide;
    }) => {
      careOpenRef.current = true;
      careSideRef.current = payload.side;
      await showPanelWindow("care", false, payload);
    },
    []
  );

  /**
   * Drop care bubble immediately (opening another panel / menu).
   */
  const clearCareBubbleNow = useCallback(async () => {
    careOpenRef.current = false;
    await hidePanelWindow("care");
    setCareBubble(null);
  }, []);

  /**
   * Size the main pet window. Care is a separate window — never grow the pet.
   */
  const sizeMainForPet = useCallback(async () => {
    const { w, h } = petSizeAt(petScaleRef.current);
    // resize_bottom_center no-ops when already correct (native skip) — safe always
    await invoke("resize_bottom_center", { width: w, height: h }).catch(
      () => undefined
    );
  }, []);

  /**
   * Dismiss care bubble (timer / tap).
   * Hides the floating care window — pet size never changes.
   */
  const dismissCareBubble = useCallback(() => {
    setCareBubble((prev) => {
      if (!prev) return null;
      void emit("care-window-data", { ...prev, visible: false }).catch(
        () => undefined
      );
      return { ...prev, visible: false };
    });
    window.setTimeout(() => {
      void collapseCareLayout().then(() => {
        setCareBubble(null);
        careRescheduleRef.current();
      });
    }, 220);
  }, [collapseCareLayout]);

  /**
   * Show weather FX (+ care tip when free) for Mac wake / chat weather ask.
   * Wake path always tries to show anime even if network is slow (uses cache).
   *
   * Important: do NOT resume_pet / float-home on wake — that animates
   * size+position while the care strip expands and causes jitter/afterimage.
   * Native already showed the window; we only unpause + one expand + FX.
   */
  const playWeatherMoment = useCallback(
    async (source: "wake" | "chat" | "hour") => {
      if (weatherMomentBusyRef.current) return;
      if (source === "hour" && appPausedRef.current) return;
      weatherMomentBusyRef.current = true;
      let held = false;
      console.log("[weather-fx] moment", source);
      try {
        if (source === "wake") {
          setAppPaused(false);
        }

        // Member birthday always first — weather waits until celebration ends
        await ensureBirthdayThen();

        // Prefer fresh weather (native Rust fetch → real local °C; never fake 22°)
        let w: WeatherSnapshot | null = null;
        try {
          w = await fetchWeather(true);
        } catch {
          w = null;
        }
        if (!w) w = loadCachedWeather();
        // Retry once on wake (network can be slow after lid open)
        if (!w) {
          try {
            w = await fetchWeather(true);
          } catch {
            w = null;
          }
        }
        if (w) {
          setWeather(w);
        } else {
          console.warn(
            "[weather-fx] no live weather — skip fake temp; FX may still run"
          );
        }

        // If birthday started again somehow, wait once more before weather
        const bdayLeft = Math.max(
          0,
          birthdayPlayingUntilRef.current - Date.now()
        );
        if (bdayLeft > 0) {
          await new Promise<void>((r) => window.setTimeout(r, bdayLeft + 40));
        }

        // Hourly clip, or sooner when the conditions change. Chat skips the hour gate.
        if (source !== "chat" && !weatherFxDue(w)) {
          console.log("[weather-fx] skip, not due");
          return;
        }

        // Hold the stick still-after-this-move, but do not show weather yet.
        // The 8s clip starts when the pet reports it is facing forward again.
        weatherMotionActiveRef.current = true;
        setWeatherHold(true);
        const beginWeatherShow = () => {
          setWeatherHold(false);
          setWeatherFxForced(true);
          weatherFxForcedRef.current = true;
          weatherMotionActiveRef.current = true;
          motionBusyUntilRef.current = Date.now() + WEATHER_FX_MS;
          setAnimCue(NO_CUE);
          window.clearTimeout(weatherFxForceTimerRef.current);
          weatherFxForceTimerRef.current = window.setTimeout(() => {
            setWeatherFxForced(false);
            weatherFxForcedRef.current = false;
            if (careBubbleRef.current?.kind !== "weather") {
              weatherMotionActiveRef.current = false;
            }
          }, WEATHER_FX_MS);
          markWeatherFxShown(w ? weatherFxSignature(w) : "");
          weatherMomentBusyRef.current = false;
          if (w) {
            void forceWeatherCareRef.current(w, source === "chat");
          }
        };
        held = true;
        pendingWeatherStartRef.current = beginWeatherShow;
        window.clearTimeout(weatherHoldFallbackRef.current);
        // The clip starts from onBodyReady, after the current turn faces forward.
        // This only releases a hold if that report never arrives.
        weatherHoldFallbackRef.current = window.setTimeout(() => {
          const start = pendingWeatherStartRef.current;
          if (!start) return;
          pendingWeatherStartRef.current = null;
          start();
        }, 12000);
      } catch (e) {
        console.error("[weather-fx] moment failed", e);
      } finally {
        if (!held) weatherMomentBusyRef.current = false;
      }
    },
    [ensureBirthdayThen]
  );

  // Mac wake plays the clip only when it is due (hourly, or the weather changed).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let lastWake = 0;
    void listen("system-wake", () => {
      const now = Date.now();
      // Extra front-end debounce (native also debounces)
      if (now - lastWake < 2000) return;
      lastWake = now;
      void playWeatherMoment("wake");
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [playWeatherMoment]);

  // Chat asked about weather → weather moment on the pet
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen("show-weather-fx", () => {
      void playWeatherMoment("chat");
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [playWeatherMoment]);

  /**
   * Care bubbles (right of Binky) + schedule reminders + realtime weather tips.
   * Events: 9pm the night before + 1 hour before start.
   * Quiet from a plan’s start until its end, and no 9:00 guess for untimed plans.
   */
  useEffect(() => {
    let cancelled = false;
    let showTimer: number | undefined;
    let hideTimer: number | undefined;
    let waitTimer: number | undefined;
    let remindPoll: number | undefined;
    const showBubble = async (
      line: {
        text: string;
        kind: CareKind;
        emoji: string;
        title?: string;
        scores?: FortuneScores;
      },
      sound: "notice" | "reminder",
      opts?: { forceWeather?: boolean; force?: boolean; duringChat?: boolean }
    ) => {
      // Forced weather moments can replace an idle care bubble, but not while
      // menu/settings panels own the pet. A weather question typed in chat
      // still gets the bubble, on the side opposite the chat window.
      if (cancelled || appPausedRef.current) return false;
      if (opts?.force) {
        window.clearTimeout(waitTimer);
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
        if (careBubbleRef.current) {
          setCareBubble(null);
        }
      } else if (opts?.forceWeather) {
        if (
          (!opts.duringChat && chatOpenRef.current) ||
          colorPickerOpenRef.current ||
          calendarOpenRef.current ||
          settingsOpenRef.current ||
          linkOpenRef.current ||
          loginOpenRef.current ||
          shellRef.current !== "compact"
        ) {
          return false;
        }
        // Clear existing bubble timers so we can replace — keep careOpenRef
        // if strip already expanded (wake pre-expand) to avoid a re-resize flash
        window.clearTimeout(waitTimer);
        window.clearTimeout(showTimer);
        window.clearTimeout(hideTimer);
        if (careBubbleRef.current) {
          setCareBubble(null);
        }
      } else if (busyForCareRef.current) {
        return false;
      }

      try {
        if (opts?.duringChat && chatOpenRef.current) {
          careSideRef.current = await pickSideOppositePanel("chat");
        } else if (opts?.force && calendarOpenRef.current) {
          careSideRef.current = await pickSideOppositePanel("calendar");
        } else if (!careOpenRef.current) {
          await ensureCareStrip();
        }
      } catch (e) {
        console.error(e);
        return false;
      }
      // busyForCareRef lags setState; force / forceWeather already filtered above
      if (
        cancelled ||
        appPausedRef.current ||
        (!opts?.force && !opts?.forceWeather && busyForCareRef.current)
      ) {
        await collapseCareLayout();
        return false;
      }

      careLastTextRef.current = line.text;
      if (cancelled) return false;
      const side = careSideRef.current;
      setCareBubble({
        text: line.text,
        kind: line.kind,
        emoji: line.emoji,
        title: line.title,
        scores: line.scores,
        side,
        visible: true,
      });
      try {
        await presentCareWindow({
          text: line.text,
          kind: line.kind,
          emoji: line.emoji,
          title: line.title,
          scores: line.scores,
          side,
        });
      } catch (e) {
        console.error(e);
        careOpenRef.current = false;
        setCareBubble(null);
        return false;
      }
      // Track physio interval so water / eyes / move fire on schedule
      const need =
        line.kind === "hydrate" ||
        line.kind === "eyes" ||
        line.kind === "move" ||
        line.kind === "posture" ||
        line.kind === "meal" ||
        line.kind === "breath" ||
        line.kind === "sleep"
          ? line.kind
          : undefined;
      if (need) markCareNeedShown(need);
      if (line.kind === "weather") markWeatherFxShown();

      if (sound === "reminder") playReminder();
      else playNotice();
      // iPhone: schedule + weather gear reminders (umbrella, etc.)
      if (
        sound === "reminder" ||
        line.kind === "weather" ||
        line.kind === "schedule"
      ) {
        void pushPhoneReminder({
          text: line.text,
          emoji: line.emoji,
          kind: "reminder",
          category:
            line.kind === "schedule"
              ? "schedule"
              : line.kind === "weather"
                ? "weather"
                : "",
          title: line.kind,
        });
      }
      // Birthday care bubble: soft 3D cue only (full arena party runs on its own timer)
      // Weather care: no stick motion cue (weather FX owns the stage)
      if (line.kind !== "weather") {
        const played = fireAnim(
          line.kind === "birthday"
            ? "birthday"
            : line.kind === "horoscope"
              ? "horoscope"
              : sound === "reminder"
                ? "color"
                : "happy"
        );
        if (played) {
          setExpression("happy");
          window.setTimeout(
            () => setExpression("idle"),
            line.kind === "birthday" ? 2800 : 1800
          );
        }
      }

      // Weather care: match FX duration (8s); else CARE_BUBBLE_MS
      const visibleMs =
        line.kind === "weather"
          ? WEATHER_FX_MS
          : line.kind === "birthday"
            ? Math.max(CARE_BUBBLE_MS, 4500)
            : line.kind === "horoscope"
              ? HOROSCOPE_BUBBLE_MS
              : CARE_BUBBLE_MS;
      hideTimer = window.setTimeout(() => {
        if (cancelled) return;
        dismissCareBubble();
      }, visibleMs);
      return true;
    };

    const scheduleNext = (asFirst = false) => {
      if (cancelled) return;
      const delay = nextCareDelayMs(asFirst || careFirstRef.current);
      careFirstRef.current = false;
      waitTimer = window.setTimeout(() => void tryShow(), delay);
    };

    /** Priority: due schedule reminders, else idle care line */
    const tryShow = async () => {
      if (cancelled) return;
      if (busyForCareRef.current || document.hidden) {
        waitTimer = window.setTimeout(() => void tryShow(), careBusyRetryMs());
        return;
      }

      // 1) Schedule reminders first (9pm night before / 1h before)
      const due = getDueReminders(loadSchedule());
      if (due.length) {
        const r = due[0];
        markReminded(r.reminderId ?? r.event.id);
        const ok = await showBubble(
          {
            text: r.message,
            kind: "schedule",
            emoji: r.emoji,
          },
          "reminder"
        );
        if (!ok) scheduleNext();
        return;
      }

      // 1b) Birthday celebration bubble (member first, else user bunny)
      const memberBday =
        birthdayTodayRef.current ?? getNewJeansBirthdayToday();
      const userBday =
        userBirthdayTodayRef.current ?? getUserBirthdayToday();
      const bdayKey = memberBday
        ? memberBday.key
        : userBday
          ? `user-${userBday.month}-${userBday.day}`
          : null;
      if (bdayKey && (memberBday || userBday)) {
        const stampKey = `baa-bday-bubble:${bdayKey}:${todayKey()}`;
        let last = 0;
        try {
          last = Number(sessionStorage.getItem(stampKey) || "0");
        } catch {
          /* ignore */
        }
        const now = Date.now();
        const dueBubble = !last || now - last > 55 * 60_000;
        if (dueBubble) {
          try {
            sessionStorage.setItem(stampKey, String(now));
          } catch {
            /* ignore */
          }
          const lines = memberBday
            ? birthdayCareLines(memberBday)
            : userBirthdayCareLines(userBday!);
          const pick = lines[Math.floor(Math.random() * lines.length)];
          const ok = await showBubble(
            {
              text: pick.text,
              kind: "birthday",
              emoji: pick.emoji,
            },
            "notice"
          );
          if (!ok) scheduleNext();
          return;
        }
      }

      // 2) Normal care / cheer line
      const titles = careScheduleTitles(loadSchedule());

      // Use shared weather state (ref keeps latest without re-running effect)
      let w = weatherRef.current;
      if (!w) {
        w = await fetchWeather();
        if (w && !cancelled) setWeather(w);
      }

      const line = pickCareLine({
        avoidText: careLastTextRef.current,
        scheduleTitles: titles,
        weather: w,
      });

      // Nothing due yet — wait for the next physio interval (no spam)
      if (!line) {
        scheduleNext();
        return;
      }

      const ok = await showBubble(
        line,
        line.kind === "weather" && w && weatherNeedsUmbrella(w)
          ? "reminder"
          : "notice"
      );
      if (!ok) scheduleNext();
    };

    /** Poll often so we don't miss the 9pm / 1h window */
    const pollReminders = async () => {
      if (cancelled) return;
      const due = getDueReminders(loadSchedule());
      if (!due.length) return;

      // Mac busy: still push to phone so you don't miss work/schedule
      if (busyForCareRef.current || document.hidden || careBubbleRef.current) {
        for (const r of due) {
          markReminded(r.reminderId ?? r.event.id);
          void pushPhoneReminder({
            text: r.message,
            emoji: r.emoji,
            kind: "reminder",
            category: r.event.category ?? "event",
            title: r.event.title,
          });
        }
        return;
      }
      // Interrupt idle timer and show on Mac (showBubble also pushes phone)
      window.clearTimeout(waitTimer);
      window.clearTimeout(showTimer);
      window.clearTimeout(hideTimer);
      await tryShow();
    };

    careRescheduleRef.current = () => scheduleNext(false);
    showCareNowRef.current = () => {
      const titles = careScheduleTitles(loadSchedule());
      const line =
        pickCareLine({
          scheduleTitles: titles,
          weather: weatherRef.current,
        }) ?? {
          text: "Water break! A small sip keeps you glowing.",
          kind: "hydrate" as CareKind,
          emoji: "💧",
        };
      void showBubble(line, "notice", { forceWeather: true });
    };

    showForcedCareRef.current = (line) => {
      void showBubble(line, "notice", { force: true });
    };

    forceWeatherCareRef.current = async (w: WeatherSnapshot, duringChat = false) => {
      if (cancelled || appPausedRef.current) return;
      const lines = weatherCareLines(w);
      if (!lines.length) return;
      const line = lines[Math.floor(Math.random() * lines.length)];
      const ok = await showBubble(
        line,
        weatherNeedsUmbrella(w) ? "reminder" : "notice",
        { forceWeather: true, duringChat }
      );
      if (!ok) {
        // FX still forced by playWeatherMoment even without bubble
        console.log("[weather-fx] care bubble skipped (busy UI)");
      }
    };

    careFirstRef.current = true;
    scheduleNext(true);
    remindPoll = window.setInterval(() => void pollReminders(), 30_000);

    return () => {
      cancelled = true;
      careRescheduleRef.current = () => undefined;
      showCareNowRef.current = () => undefined;
      showForcedCareRef.current = () => undefined;
      forceWeatherCareRef.current = () => undefined;
      window.clearTimeout(waitTimer);
      window.clearTimeout(showTimer);
      window.clearTimeout(hideTimer);
      if (remindPoll) window.clearInterval(remindPoll);
      if (careOpenRef.current) {
        careOpenRef.current = false;
        void hidePanelWindow("care");
      }
    };
  }, [fireAnim, collapseCareLayout, ensureCareStrip, presentCareWindow, dismissCareBubble]);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    void listen("show-care-bubble", () => {
      showCareNowRef.current();
    }).then((fn) => unsubs.push(fn));
    void listen<{
      text?: string;
      kind?: CareKind;
      emoji?: string;
      title?: string;
      scores?: FortuneScores;
    }>(
      "show-horoscope-care",
      (ev) => {
        const text = ev.payload?.text?.trim();
        if (!text) return;
        showForcedCareRef.current({
          text,
          kind: "horoscope",
          emoji: ev.payload?.emoji || "✨",
          title: ev.payload?.title,
          scores: ev.payload?.scores,
        });
      }
    ).then((fn) => unsubs.push(fn));
    return () => unsubs.forEach((u) => u());
  }, []);

  useEffect(() => {
    let un: (() => void) | undefined;
    void listen("care-dismissed", () => {
      careOpenRef.current = false;
      setCareBubble(null);
      careRescheduleRef.current();
    }).then((fn) => {
      un = fn;
    });
    return () => un?.();
  }, []);

  // Hourly weather clip, plus an extra play when the conditions change.
  // The check is local; the clip itself fetches a fresh snapshot.
  useEffect(() => {
    const tick = () => {
      if (!weatherFxDue(weatherRef.current)) return;
      void playWeatherMoment("hour");
    };
    const id = window.setInterval(tick, 60 * 1000);
    return () => window.clearInterval(id);
  }, [playWeatherMoment]);

  // Shared weather fetch for care tips. A new snapshot can start the clip
  // when the hour is up or the weather signature changed.
  useEffect(() => {
    let cancelled = false;
    const apply = (w: WeatherSnapshot | null) => {
      if (cancelled || !w) return;
      setWeather(w);
      console.log("[weather]", w.kind, w.tempC, w.place);
      if (weatherFxDue(w)) void playWeatherMoment("hour");
    };
    void fetchWeather().then(apply);
    const id = window.setInterval(() => {
      void fetchWeather(true).then(apply);
    }, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [playWeatherMoment]);

  // Opening a panel dismisses an idle care bubble. Do NOT also run when a
  // bubble appears while a panel is already open — calendar horoscope is
  // requested with the calendar up, and the floating care window can coexist.
  useEffect(() => {
    if (
      colorPickerOpen ||
      calendarOpen ||
      menuOpen ||
      settingsOpen ||
      linkOpen ||
      loginOpen
    ) {
      const kind = careBubbleRef.current?.kind;
      if (kind === "horoscope") return;
      if (careOpenRef.current || careBubbleRef.current?.visible) {
        void clearCareBubbleNow().then(() => careRescheduleRef.current());
      }
    }
  }, [
    colorPickerOpen,
    calendarOpen,
    menuOpen,
    settingsOpen,
    linkOpen,
    loginOpen,
    clearCareBubbleNow,
  ]);

  useEffect(() => {
    const pin = () => {
      invoke("pin_to_all_spaces_cmd").catch(console.error);
      getCurrentWindow()
        .setVisibleOnAllWorkspaces(true)
        .catch(() => undefined);
      getCurrentWindow()
        .setAlwaysOnTop(true)
        .catch(() => undefined);
    };

    // Rust setup already floats toward the unscaled 220×324. That leaves a
    // Large or Small stage hanging out of the window, so the head sits in a
    // corner and the face is not clickable. Retarget that float to the saved
    // size. The window and the stage are then the same rectangle.
    const home = loadHomeScale();
    petScaleRef.current = home;
    setPetScale(home);
    savePetScale(home);
    const { w, h } = petSizeAt(home);
    void invoke("float_to_center_sized", { width: w, height: h })
      .catch(() => resizePetScale(home))
      .finally(() => pin());

    pin();
    const t1 = window.setTimeout(pin, 300);
    const t2 = window.setTimeout(pin, 1200);
    const onFocus = () => pin();
    const onVis = () => {
      if (document.visibilityState === "visible") pin();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);

    invoke<AppConfig>("get_config").then(setConfig).catch(console.error);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  /**
   * All feature panels open as SEPARATE windows.
   * Main window keeps care-bubble strip when the bubble is still showing.
   */
  const openChat = useCallback(async () => {
    if (layoutBusyRef.current || chatOpenRef.current) return;
    orbit.stop();
    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;

    setMenuOpen(false);
    menuOpenRef.current = false;
    setColorPickerOpen(false);
    setCalendarOpen(false);
    setSettingsOpen(false);
    setLinkOpen(false);
    setLoginOpen(false);

    try {
      await hidePanelWindow("menu");
      await hidePanelWindow("calendar");
      await hidePanelWindow("color");
      await hidePanelWindow("settings");
      await hidePanelWindow("link");
      await hidePanelWindow("login");

      // Pet stays put — only ensure compact size (no-op if already correct)
      await sizeMainForPet();

      await showChatWindow(chatLarge);
      if (gen !== layoutGenRef.current) return;

      setShell("compact");
      setChatOpen(true);
      chatOpenRef.current = true;
      fireAnim("chatOpen");
    } catch (e) {
      console.error(e);
      setChatOpen(false);
      chatOpenRef.current = false;
    } finally {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }
  }, [orbit, fireAnim, chatLarge, sizeMainForPet]);
  openChatRef.current = () => {
    void openChat();
  };

  const closeChat = useCallback(async () => {
    if (!chatOpenRef.current) return;
    orbit.stop();
    layoutBusyRef.current = true;

    setChatOpen(false);
    chatOpenRef.current = false;
    setChatLarge(false);
    setExpression("idle");
    setLoading(false);

    try {
      await hideChatWindow();
      setShell("compact");
      // Restore care strip if bubble still showing
      await sizeMainForPet();
    } catch (e) {
      console.error(e);
    } finally {
      layoutBusyRef.current = false;
    }
  }, [orbit, sizeMainForPet]);

  const openColorPicker = useCallback(async () => {
    if (layoutBusyRef.current || colorPickerOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;
    setMenuOpen(false);
    menuOpenRef.current = false;

    try {
      await clearCareBubbleNow();

      chatOpenRef.current = false;
      setChatOpen(false);
      setCalendarOpen(false);
      setSettingsOpen(false);
      setLinkOpen(false);
      setLoginOpen(false);
      await hideChatWindow();
      await hidePanelWindow("menu");
      await hidePanelWindow("calendar");
      await hidePanelWindow("settings");
      await hidePanelWindow("link");
      await hidePanelWindow("login");

      // Do NOT resize pet for floating panels (chat/calendar pattern)
      await showPanelWindow("color");
      if (gen !== layoutGenRef.current) return;

      setShell("compact");
      setColorPickerOpen(true);
    } catch (e) {
      console.error(e);
      setColorPickerOpen(false);
    } finally {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }
  }, [orbit, colorPickerOpen, clearCareBubbleNow]);
  openColorRef.current = () => {
    void openColorPicker();
  };

  const closeColorPicker = useCallback(async () => {
    if (!colorPickerOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;

    setColorPickerOpen(false);

    try {
      await hidePanelWindow("color");
      setShell("compact");
    } catch (e) {
      console.error(e);
    } finally {
      layoutBusyRef.current = false;
    }
  }, [colorPickerOpen, orbit]);

  /** Clicks while layout is mid-flight — run after busy clears */
  const pendingCalendarActionRef = useRef<"open" | "close" | null>(null);

  const closeCalendarHard = useCallback(async () => {
    try {
      await hidePanelWindow("calendar");
    } catch {
      /* ignore */
    }
    calendarOpenRef.current = false;
    setCalendarOpen(false);
    setCalendarLarge(false);
    calendarLargeRef.current = false;
  }, []);

  const openCalendar = useCallback(async () => {
    if (layoutBusyRef.current) {
      pendingCalendarActionRef.current = "open";
      return;
    }

    // Stale flag only — don't block open with extra visibility IPC
    if (calendarOpenRef.current) {
      calendarOpenRef.current = false;
      setCalendarOpen(false);
    }

    orbit.stop();
    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;
    const busyFailsafe = window.setTimeout(() => {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }, 4000);
    setMenuOpen(false);
    menuOpenRef.current = false;

    try {
      chatOpenRef.current = false;
      setChatOpen(false);
      setColorPickerOpen(false);
      setSettingsOpen(false);
      setLinkOpen(false);
      setLoginOpen(false);

      // Close other panels + care in parallel (don’t wait on calendar hide)
      await Promise.all([
        clearCareBubbleNow(),
        hideChatWindow(),
        hidePanelWindow("menu"),
        hidePanelWindow("color"),
        hidePanelWindow("settings"),
        hidePanelWindow("link"),
        hidePanelWindow("login"),
      ]);

      if (gen !== layoutGenRef.current) return;

      // Fast path: place + show (no pre-hide thrash when already closed)
      await showPanelWindow("calendar", calendarLarge);
      if (gen !== layoutGenRef.current) {
        await hidePanelWindow("calendar").catch(() => undefined);
        return;
      }

      setShell("compact");
      setCalendarOpen(true);
      calendarOpenRef.current = true;
    } catch (e) {
      console.error(e);
      setCalendarOpen(false);
      calendarOpenRef.current = false;
    } finally {
      window.clearTimeout(busyFailsafe);
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
      const pending = pendingCalendarActionRef.current;
      pendingCalendarActionRef.current = null;
      if (pending === "close") {
        void (async () => {
          await emit("calendar-lightstick-tap", {}).catch(() => undefined);
          window.setTimeout(() => {
            void closeCalendarHard();
          }, 120);
        })();
      } else if (pending === "open" && !calendarOpenRef.current) {
        void openCalendarRef.current();
      }
    }
  }, [orbit, calendarLarge, clearCareBubbleNow, closeCalendarHard]);
  openCalendarRef.current = () => {
    void openCalendar();
  };

  const openSettings = useCallback(async () => {
    if (layoutBusyRef.current || settingsOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;
    setMenuOpen(false);
    menuOpenRef.current = false;

    try {
      await clearCareBubbleNow();

      chatOpenRef.current = false;
      setChatOpen(false);
      setColorPickerOpen(false);
      setCalendarOpen(false);
      setLinkOpen(false);
      setLoginOpen(false);
      await hideChatWindow();
      await hidePanelWindow("menu");
      await hidePanelWindow("calendar");
      await hidePanelWindow("color");
      await hidePanelWindow("link");
      await hidePanelWindow("login");

      await showPanelWindow("settings");
      if (gen !== layoutGenRef.current) return;

      setShell("compact");
      setSettingsOpen(true);
    } catch (e) {
      console.error(e);
      setSettingsOpen(false);
    } finally {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }
  }, [orbit, settingsOpen, clearCareBubbleNow]);
  openSettingsRef.current = () => {
    void openSettings();
  };

  const closeSettings = useCallback(async () => {
    if (!settingsOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;

    setSettingsOpen(false);

    try {
      await hidePanelWindow("settings");
      setShell("compact");
    } catch (e) {
      console.error(e);
    } finally {
      layoutBusyRef.current = false;
    }
  }, [settingsOpen, orbit]);

  const openGrokLogin = useCallback(async () => {
    if (layoutBusyRef.current || loginOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;
    setMenuOpen(false);
    menuOpenRef.current = false;

    try {
      await clearCareBubbleNow();

      chatOpenRef.current = false;
      setChatOpen(false);
      setColorPickerOpen(false);
      setCalendarOpen(false);
      setSettingsOpen(false);
      setLinkOpen(false);
      await hideChatWindow();
      await hidePanelWindow("menu");
      await hidePanelWindow("calendar");
      await hidePanelWindow("color");
      await hidePanelWindow("settings");
      await hidePanelWindow("link");

      await showPanelWindow("login");
      if (gen !== layoutGenRef.current) return;

      setShell("compact");
      setLoginOpen(true);
    } catch (e) {
      console.error(e);
      setLoginOpen(false);
    } finally {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }
  }, [orbit, loginOpen, clearCareBubbleNow]);
  openLoginRef.current = () => {
    void openGrokLogin();
  };

  const closeGrokLogin = useCallback(async () => {
    if (!loginOpen) return;
    orbit.stop();
    layoutBusyRef.current = true;
    setLoginOpen(false);
    try {
      await hidePanelWindow("login");
      setShell("compact");
    } catch (e) {
      console.error(e);
    } finally {
      layoutBusyRef.current = false;
    }
  }, [loginOpen, orbit]);

  /** Hide floating function menu if open. */
  const collapseMenuIfOpen = useCallback(async () => {
    setMenuOpen(false);
    menuOpenRef.current = false;
    setLinkOpen(false);
    void hidePanelWindow("menu");
    void hidePanelWindow("link");
    setShell("compact");
  }, []);

  /**
   * Sync lightstick schedule into Apple Calendar named “BAA”.
   * Same Apple ID → iPhone sees events under BAA (not Family).
   */
  const mapEventsForCal = (events: ScheduleEvent[]) =>
    events
      // Skip decorative defaults (holidays / NJ days) — only user plans
      .filter((e) => !String(e.id).startsWith("baa-default:"))
      .map((e) => ({
        id: e.id,
        date: e.date,
        title: e.title,
        time: e.time ?? null,
        endTime: e.endTime ?? null,
        note: e.note ?? null,
        category: e.category ?? null,
        endDate: e.endDate ?? null,
        repeat: e.repeat ?? null,
      }));

  /**
   * Sync / status messages beside Binky.
   * Must expand the care strip first — otherwise the native window stays pet-only
   * and long text is clipped (looks like “bubble can’t fully show”).
   */
  const flashStatusBubble = useCallback((text: string, ok: boolean) => {
    // Prefer short, multi-line-friendly copy for the strip width
    const short =
      text.length > 110 ? `${text.slice(0, 107).trimEnd()}…` : text;
    void (async () => {
      try {
        if (!careOpenRef.current) {
          await ensureCareStrip();
        }
      } catch {
        /* still try to show bubble */
      }
      const side = careSideRef.current;
      setCareBubble({
        text: short,
        kind: "schedule",
        emoji: ok ? "📅" : "⚠️",
        side,
        visible: true,
      });
      void presentCareWindow({
        text: short,
        kind: "schedule",
        emoji: ok ? "📅" : "⚠️",
        side,
      });
      if (ok) playNotice();
      else playReminder();
    })();
    window.setTimeout(() => {
      setCareBubble((prev) =>
        prev && prev.text === short ? { ...prev, visible: false } : prev
      );
      window.setTimeout(() => {
        void collapseCareLayout().then(() => {
          setCareBubble((prev) =>
            prev && prev.text === short ? null : prev
          );
        });
      }, 280);
    }, ok ? 5200 : 6400);
  }, [collapseCareLayout, ensureCareStrip, presentCareWindow]);

  // Status from Sync (menu → main)
  useEffect(() => {
    let un: (() => void) | undefined;
    void listen<{
      kind?: string;
      n?: string;
      ok?: boolean;
      message?: string;
    }>("calendar-share-status", (ev) => {
      const p = ev.payload;
      if (!p) return;
      if (p.ok === false) {
        flashStatusBubble(
          (p.message || "Sync failed").split("\n")[0]?.slice(0, 140) ||
            "Sync failed",
          false
        );
        return;
      }
      if (p.kind === "sync") {
        flashStatusBubble(
          (p.message || `Synced ${p.n || ""} events to Calendar “BAA”`).slice(
            0,
            160
          ),
          true
        );
      }
    }).then((fn) => {
      un = fn;
    });
    return () => un?.();
  }, [flashStatusBubble]);

  const syncToAppleCalendar = useCallback(async () => {
    await collapseMenuIfOpen();

    // 1) Ask calendar/chat windows to flush in-memory plans (includes just-added)
    type FlushReply = { events?: ScheduleEvent[]; source?: string };
    const replies: ScheduleEvent[][] = [];
    const flushed = await new Promise<ScheduleEvent[] | null>((resolve) => {
      let done = false;
      let unlisten: (() => void) | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          unlisten?.();
        } catch {
          /* ignore */
        }
        // Prefer the richest reply (most events = calendar window with new plans)
        if (!replies.length) {
          resolve(null);
          return;
        }
        replies.sort((a, b) => b.length - a.length);
        resolve(replies[0] ?? null);
      };
      void listen<FlushReply>("schedule-flush-reply", (ev) => {
        const raw = ev.payload?.events;
        if (Array.isArray(raw) && raw.length) {
          replies.push(raw as ScheduleEvent[]);
        }
      }).then((fn) => {
        unlisten = fn;
        void emit("schedule-flush-request", {}).catch(() => undefined);
      });
      void flushScheduleToDisk().catch(() => undefined);
      // Give calendar window time to write disk + reply
      window.setTimeout(() => finish(), 1800);
    });

    // 2) Union: flushed (richest) ∪ disk ∪ main memory
    const disk = await reloadScheduleFromDisk().catch(() => loadSchedule());
    const local = loadSchedule();
    const byId = new Map<string, ScheduleEvent>();
    for (const e of disk) byId.set(e.id, e);
    for (const e of local) byId.set(e.id, e);
    if (flushed) {
      for (const e of flushed) {
        if (e?.id) byId.set(e.id, e);
      }
    }
    const events = Array.from(byId.values()).filter(
      (e) => e.id && e.date && e.title
    );

    // 3) Force-write merged list so disk cannot lag behind Apple sync
    try {
      await saveScheduleAsync(events);
    } catch {
      saveSchedule(events);
      await new Promise<void>((r) => window.setTimeout(r, 250));
    }

    const payload = mapEventsForCal(events);
    if (payload.length === 0) {
      fireAnim("wake");
      setExpression("thinking");
      flashStatusBubble("No plans yet — add some in Calendar first", false);
      window.setTimeout(() => setExpression("idle"), 1600);
      console.warn("[calendar] no events to sync");
      return;
    }

    flashStatusBubble(`Syncing ${payload.length} plans to Calendar “BAA”…`, true);
    try {
      const msg = await invoke<string>("sync_apple_calendar", {
        events: payload,
      });
      console.log("[calendar] sync", msg, "payload", payload.length);
      fireAnim("color");
      setExpression("happy");
      const first = (msg.split("\n")[0] || msg).trim();
      const short =
        first.length > 100
          ? first.slice(0, 97) + "…"
          : first || `Synced ${payload.length} plans to “BAA”`;
      flashStatusBubble(short, true);
      window.setTimeout(() => setExpression("idle"), 1400);
    } catch (e) {
      console.error("[calendar] sync failed", e);
      const raw =
        typeof e === "string"
          ? e
          : e instanceof Error
            ? e.message
            : String(e);
      setExpression("sad");
      const tip = /not authorized|not allowed|1002|(-1743)|privilege|permission/i.test(
        raw
      )
        ? "Allow BAA in System Settings → Privacy → Automation + Calendars"
        : raw.split("\n")[0]?.slice(0, 100) ||
          "Sync failed — check Calendar permissions";
      flashStatusBubble(tip, false);
      window.setTimeout(() => setExpression("idle"), 1600);
    }
  }, [collapseMenuIfOpen, fireAnim, flashStatusBubble]);

  syncCalendarRef.current = () => {
    void syncToAppleCalendar();
  };

  const closeLinkPhone = useCallback(async () => {
    // Legacy link panel (if any) — just hide
    setLinkOpen(false);
    try {
      await hidePanelWindow("link");
    } catch {
      /* ignore */
    }
  }, []);

  /**
   * Function list = floating panel (like chat). Pet never resizes → no flash/jiggle.
   */
  const openContextMenu = useCallback(async () => {
    if (layoutBusyRef.current || menuOpenRef.current) return;
    orbit.stop();

    layoutBusyRef.current = true;
    const gen = ++layoutGenRef.current;
    try {
      if (careOpenRef.current || careBubbleRef.current?.visible) {
        await clearCareBubbleNow();
        if (gen !== layoutGenRef.current) return;
      }
      // Pet stays put — only show the menu window nearby
      await showPanelWindow("menu");
      if (gen !== layoutGenRef.current) return;
      setShell("compact");
      setMenuOpen(true);
      menuOpenRef.current = true;
    } catch (e) {
      console.error(e);
      setMenuOpen(false);
      menuOpenRef.current = false;
    } finally {
      if (gen === layoutGenRef.current) layoutBusyRef.current = false;
    }
  }, [orbit, clearCareBubbleNow]);

  const closeContextMenu = useCallback(async () => {
    setMenuOpen(false);
    menuOpenRef.current = false;
    try {
      await hidePanelWindow("menu");
    } catch {
      /* ignore */
    }
    setShell("compact");
  }, []);

  const onPointerEnter = (e: React.PointerEvent) => {
    // Rest cursor on the pet ≥ 3.5s (no click) → spin in place
    orbit.onPointerEnter(
      e,
      shellRef.current === "compact" && !chatOpenRef.current
    );
  };

  const onPointerLeave = () => {
    // Cursor left. A spin already going keeps turning until the next click.
    orbit.onPointerLeave();
    setPointerNorm(null);
  };

  /** Apply two-finger / trackpad free-look deltas (radians-ish via pixel deltas). */
  const applyFreeLookDelta = useCallback((dx: number, dy: number) => {
    const fl = freeLookRef.current;
    fl.active = true;
    fl.yaw += dx * 0.0048;
    fl.pitch = Math.max(-1.05, Math.min(1.05, fl.pitch + dy * 0.0038));
    fl.idleUntil = performance.now() + 2_800;
    setFreeLook({ active: true, yaw: fl.yaw, pitch: fl.pitch });
    // Don't fight free-look with hover-orbit
    if (orbit.isOrbiting()) {
      orbit.stop();
      setHomeHere();
    }
  }, [orbit, setHomeHere]);

  // End free-look after idle → ease animations resume (model eases face-front)
  useEffect(() => {
    if (!freeLook.active) return;
    const id = window.setInterval(() => {
      const fl = freeLookRef.current;
      if (!fl.active) return;
      if (performance.now() < fl.idleUntil) return;
      fl.active = false;
      // Keep last yaw/pitch so 3D can ease back smoothly toward 0
      setFreeLook({ active: false, yaw: fl.yaw, pitch: fl.pitch });
      // Reset stored angles so next inspect starts from face-front after ease
      window.setTimeout(() => {
        if (!freeLookRef.current.active) {
          freeLookRef.current.yaw = 0;
          freeLookRef.current.pitch = 0;
          setFreeLook({ active: false, yaw: 0, pitch: 0 });
        }
      }, 900);
    }, 120);
    return () => window.clearInterval(id);
  }, [freeLook.active]);

  /**
   * Wheel on pet:
   * - Trackpad two-finger swipe (pixel deltas) → free-look rotate (no motion/anime)
   * - Pinch (ctrl+wheel) or mouse wheel (line mode) → zoom
   */
  const onPetWheel = useCallback(
    (e: React.WheelEvent) => {
      if (
        shellRef.current !== "compact" &&
        shellRef.current !== "menu"
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();

      // Pinch-to-zoom on Mac: ctrlKey + wheel. Mouse wheel: often deltaMode LINES.
      const isPinchZoom = e.ctrlKey;
      const isMouseWheel =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE ||
        e.deltaMode === WheelEvent.DOM_DELTA_PAGE;
      const isTrackpadTwoFinger =
        !isPinchZoom &&
        !isMouseWheel &&
        (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ||
          Math.abs(e.deltaX) > 0.5);

      if (isTrackpadTwoFinger) {
        applyFreeLookDelta(e.deltaX, e.deltaY);
        return;
      }

      // Zoom path
      const next = scaleFromWheel(petScaleRef.current, e.deltaY);
      if (Math.abs(next - petScaleRef.current) < 0.001) return;

      petScaleRef.current = next;
      setPetScale(next);
      savePetScale(next);

      const afterResize = () => {
        if (chatOpenRef.current) {
          void repositionChatWindow(chatLarge);
        }
        if (loginOpen) {
          void repositionPanelWindow("login");
        }
        if (careOpenRef.current) {
          void repositionPanelWindow("care");
        }
      };

      void resizePetScale(next).then(afterResize);
      // Reposition floating function menu if open
      if (menuOpenRef.current) {
        void repositionPanelWindow("menu");
      }
    },
    [applyFreeLookDelta, chatLarge, loginOpen]
  );

  /** Two-finger touch free-look (trackpad multi-touch / touchscreens) */
  const onPetTouchStart = useCallback((e: React.TouchEvent) => {
    if (e.touches.length !== 2) {
      freeLookTouchRef.current = null;
      return;
    }
    const a = e.touches[0];
    const b = e.touches[1];
    freeLookTouchRef.current = {
      idA: a.identifier,
      idB: b.identifier,
      lastX: (a.clientX + b.clientX) / 2,
      lastY: (a.clientY + b.clientY) / 2,
    };
    e.preventDefault();
  }, []);

  const onPetTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const st = freeLookTouchRef.current;
      if (!st || e.touches.length < 2) return;
      const a = Array.from(e.touches).find((t) => t.identifier === st.idA);
      const b = Array.from(e.touches).find((t) => t.identifier === st.idB);
      if (!a || !b) return;
      e.preventDefault();
      const mx = (a.clientX + b.clientX) / 2;
      const my = (a.clientY + b.clientY) / 2;
      const dx = mx - st.lastX;
      const dy = my - st.lastY;
      st.lastX = mx;
      st.lastY = my;
      applyFreeLookDelta(dx * 1.6, dy * 1.6);
    },
    [applyFreeLookDelta]
  );

  const onPetTouchEnd = useCallback((e: React.TouchEvent) => {
    if (e.touches.length < 2) freeLookTouchRef.current = null;
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // End free-look inspect on click
    if (freeLookRef.current.active) {
      freeLookRef.current.active = false;
      freeLookRef.current.idleUntil = 0;
      setFreeLook({
        active: false,
        yaw: freeLookRef.current.yaw,
        pitch: freeLookRef.current.pitch,
      });
    }
    // Click/drag stops hover-orbit (document listener also stops orbit)
    if (orbit.isOrbiting()) {
      orbit.stop();
      setHomeHere();
    } else {
      orbit.stop();
    }
    setPaused(true);
    fireAnim("tap");
    setExpression("click");
    window.setTimeout(() => setExpression("idle"), 380);
    dragRef.current = {
      lastX: e.screenX,
      lastY: e.screenY,
      moved: false,
      dragging: true,
    };
    dragVelRef.current = {
      vx: 0,
      vy: 0,
      lastT: performance.now(),
      lastX: e.screenX,
      lastY: e.screenY,
    };
    const follow = dragFollowRef.current;
    follow.ready = false;
    follow.hasPending = false;
    const downX = e.screenX;
    const downY = e.screenY;
    void (async () => {
      try {
        const win = getCurrentWindow();
        const factor = await win.scaleFactor();
        const pos = await win.outerPosition();
        if (!dragRef.current?.dragging) return;
        follow.factor = factor;
        follow.grabX = downX * factor - pos.x;
        follow.grabY = downY * factor - pos.y;
        follow.lastX = pos.x;
        follow.lastY = pos.y;
        follow.ready = true;
        if (follow.hasPending) void pumpDrag();
      } catch (err) {
        console.error("drag grab failed", err);
      }
    })();
    setDragMotion({ vx: 0, vy: 0, speed: 0, dragging: true });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const pumpDrag = async () => {
    const follow = dragFollowRef.current;
    if (follow.flying) return;
    follow.flying = true;
    try {
      const win = getCurrentWindow();
      while (follow.hasPending && dragRef.current?.dragging) {
        const sx = follow.pendingX;
        const sy = follow.pendingY;
        follow.hasPending = false;
        const x = Math.round(sx * follow.factor - follow.grabX);
        const y = Math.round(sy * follow.factor - follow.grabY);
        const dx = x - follow.lastX;
        const dy = y - follow.lastY;
        if (!dx && !dy) continue;
        follow.lastX = x;
        follow.lastY = y;
        await win.setPosition(new PhysicalPosition(x, y));
        const kinds = openPanelKinds();
        if (kinds.length) await nudgeOpenPanelWindows(kinds, dx, dy);
      }
    } catch (err) {
      console.error("drag move failed", err);
    } finally {
      follow.flying = false;
      if (follow.hasPending && dragRef.current?.dragging) void pumpDrag();
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    orbit.onPointerMove(e);

    // Look-at: map pointer into pet local -1..1
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      setPointerNorm({
        x: Math.max(-1, Math.min(1, nx)),
        y: Math.max(-1, Math.min(1, ny)),
      });
    }

    // While orbiting from hover, don't free-drag with button unless pressed
    if (orbit.isOrbiting() && !dragRef.current?.dragging) return;

    const d = dragRef.current;
    if (!d?.dragging) return;

    const dx = e.screenX - d.lastX;
    const dy = e.screenY - d.lastY;
    // Slightly loose so tiny hand jitter still counts as a click (toggle calendar)
    if (!d.moved && Math.abs(dx) < 8 && Math.abs(dy) < 8) return;

    d.moved = true;
    d.lastX = e.screenX;
    d.lastY = e.screenY;

    // Velocity for move FX (smoothed px/s)
    const now = performance.now();
    const dv = dragVelRef.current;
    const dt = Math.max(0.008, (now - dv.lastT) / 1000);
    const instVx = (e.screenX - dv.lastX) / dt;
    const instVy = (e.screenY - dv.lastY) / dt;
    dv.vx = dv.vx * 0.55 + instVx * 0.45;
    dv.vy = dv.vy * 0.55 + instVy * 0.45;
    dv.lastT = now;
    dv.lastX = e.screenX;
    dv.lastY = e.screenY;
    const speed = Math.hypot(dv.vx, dv.vy);
    setDragMotion({
      vx: dv.vx,
      vy: dv.vy,
      speed,
      dragging: true,
    });

    // Place the window from the grab point. Queued moves keep the latest
    // cursor position, so a long drag does not leave the pet behind.
    const follow = dragFollowRef.current;
    follow.pendingX = e.screenX;
    follow.pendingY = e.screenY;
    follow.hasPending = true;
    if (follow.ready) void pumpDrag();
  };

  const onPointerUp = async (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const wasDrag = d.moved;
    dragRef.current = null;
    dragFollowRef.current.hasPending = false;
    dragFollowRef.current.ready = false;
    dragVelRef.current.vx = 0;
    dragVelRef.current.vy = 0;
    setDragMotion({ vx: 0, vy: 0, speed: 0, dragging: false });
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    if (wasDrag) {
      if (!chatOpenRef.current) setPaused(false);
      setHomeHere();
      poke();
      // Already nudged during drag — final snap next to pet (smart dock)
      if (chatOpenRef.current) {
        void repositionChatWindow(chatLargeRef.current);
      }
      if (calendarOpenRef.current) {
        void repositionPanelWindow("calendar", calendarLargeRef.current);
      }
      if (colorPickerOpenRef.current) {
        void repositionPanelWindow("color");
      }
      if (settingsOpenRef.current) {
        void repositionPanelWindow("settings");
      }
      if (linkOpenRef.current) {
        void repositionPanelWindow("link");
      }
      if (loginOpenRef.current) {
        void repositionPanelWindow("login");
      }
      if (menuOpenRef.current) {
        void repositionPanelWindow("menu");
      }
      if (careOpenRef.current) {
        void repositionPanelWindow("care");
      }
      return;
    }
    // Tap body: dismiss open panel / menu, else toggle primary panel.
    // Left-click opens calendar (preset). Chat is second — from the menu.
    // Do NOT open a panel while closing another.
    if (e.button === 0) {
      if (loginOpenRef.current) {
        await closeGrokLogin();
        return;
      }
      // Calendar: use ref + real visibility (React state alone races with hide)
      {
        let vis = false;
        try {
          const win = await WebviewWindow.getByLabel("calendar");
          vis = !!(win && (await win.isVisible().catch(() => false)));
        } catch {
          /* ignore */
        }
        if (vis || calendarOpenRef.current) {
          if (!vis) {
            // State says open but window gone — recover and open
            calendarOpenRef.current = false;
            setCalendarOpen(false);
          } else {
            if (layoutBusyRef.current) {
              pendingCalendarActionRef.current = "close";
              return;
            }
            // Polite close (cancels Add/Edit if open). Calendar ACKs so we can
            // force-hide if the webview is dead / stuck and never closes.
            let result: "form-cancelled" | "closing" | null = null;
            let unAck: (() => void) | undefined;
            try {
              unAck = await listen<{ action?: string }>(
                "calendar-lightstick-result",
                (ev) => {
                  const a = ev.payload?.action;
                  if (a === "form-cancelled" || a === "closing") result = a;
                }
              );
            } catch {
              /* ignore */
            }
            await emit("calendar-lightstick-tap", {}).catch(() => undefined);
            // Wait briefly for ACK (form cancel vs close)
            for (let i = 0; i < 12 && !result; i++) {
              await new Promise<void>((r) => window.setTimeout(r, 16));
            }
            try {
              unAck?.();
            } catch {
              /* ignore */
            }
            if (result === "form-cancelled") return;
            // closing or no ACK — wait for exit anim, then ensure closed
            if (result === "closing") {
              await new Promise<void>((r) => window.setTimeout(r, 220));
            }
            try {
              const win = await WebviewWindow.getByLabel("calendar");
              const still =
                win && (await win.isVisible().catch(() => false));
              if (still || calendarOpenRef.current) {
                await closeCalendarHard();
              }
            } catch {
              await closeCalendarHard();
            }
            return;
          }
        }
      }
      if (colorPickerOpenRef.current) {
        await closeColorPicker();
        return;
      }
      if (settingsOpenRef.current) {
        await closeSettings();
        return;
      }
      if (linkOpenRef.current) {
        await closeLinkPhone();
        return;
      }
      if (menuOpenRef.current) {
        await closeContextMenu();
        return;
      }
      if (chatOpenRef.current) {
        await closeChat();
        return;
      }
      await openCalendarRef.current?.();
    }
  };

  const hide = async () => {
    try {
      setAppPaused(true);
      await hidePanelWindow("menu");
      await invoke("pause_pet");
    } catch (e) {
      try {
        await invoke("hide_window");
      } catch (e2) {
        console.error(e2);
      }
    }
  };
  hideRef.current = () => {
    void hide();
  };

  const quit = async () => {
    try {
      await invoke("quit_app");
    } catch (e) {
      console.error(e);
      window.close();
    }
  };
  quitRef.current = () => {
    void quit();
  };

  const { w: petW, h: petH } = petSizeAt(petScale);
  /**
   * Weather wants the stage (hold while a turn finishes, forced clip, or care).
   * The visible clip stays off until the pet says the current move is done.
   */
  const weatherBusy =
    weatherHold ||
    weatherFxForced ||
    careBubble?.kind === "weather";
  const [weatherBusyAck, setWeatherBusyAck] = useState(false);
  if (weatherBusyAck !== weatherBusy) {
    setWeatherBusyAck(weatherBusy);
    setBodyReady(!weatherBusy);
  }
  const weatherLive =
    weatherBusy && weatherBusyAck && bodyReady ? weather : null;
  weatherMotionActiveRef.current = weatherBusy;
  weatherFxForcedRef.current = weatherFxForced;

  // Transparent glass around the stick must not block other apps/windows
  usePetClickThrough({
    petW,
    petH,
    petScale,
    careStripOpen: false,
    carePanelW: CARE_PANEL_W,
    careSide: "right",
    dragging: dragMotion.dragging || freeLook.active,
  });

  return (
    <div className="w-full h-full bg-transparent overflow-hidden relative">
      {/* Pet only — care bubble is a separate floating window so the stick never moves */}
      <div
        className="absolute z-20 bottom-0 left-0 flex items-end justify-start"
        style={{ width: petW, height: petH }}
      >
        <div
          className="relative shrink-0 flex items-end flex-row justify-start"
          style={{
            width: petW,
            height: petH,
            transform: "translateZ(0)",
          }}
        >
          <div
            className="relative shrink-0 flex flex-col items-center justify-end"
            style={{
              width: petW,
              height: petH,
              contain: "layout style",
            }}
          >
          {/* pointer-events none on frame — only stick hit target receives input */}
          <div
            className="relative pointer-events-none"
            style={{ width: petW, height: petH }}
          >
            <GrokPet
              expression={expression}
              lifeState={lifeState}
              facing={facing}
              lightColor={effectiveLightColor}
              birthdayHeart={celebrationEmoji}
              selfSpin={
                !weatherBusy && orbit.isOrbitingState && !freeLook.active
              }
              selfSpinFast={
                !weatherBusy && orbit.isOrbitingState && !freeLook.active
              }
              hovering={
                !weatherBusy &&
                (orbit.isHovering || orbit.isOrbitingState) &&
                !freeLook.active
              }
              chatOpen={chatOpen}
              loading={loading}
              animCue={
                freeLook.active || weatherBusy ? undefined : animCue
              }
              motionQuiet={weatherBusy}
              onBodyReady={onBodyReady}
              pointerNorm={freeLook.active ? null : pointerNorm}
              dragMotion={
                freeLook.active || weatherBusy
                  ? { vx: 0, vy: 0, speed: 0, dragging: false }
                  : dragMotion
              }
              scale={petScale}
              weather={weatherLive}
              freeLook={weatherBusy ? null : freeLook}
              onContextMenu={(e) => {
                e.preventDefault();
                void openContextMenu();
              }}
              onPointerEnter={onPointerEnter}
              onPointerLeave={onPointerLeave}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onWheel={onPetWheel}
              onTouchStart={onPetTouchStart}
              onTouchMove={onPetTouchMove}
              onTouchEnd={onPetTouchEnd}
              onTouchCancel={onPetTouchEnd}
            />
          </div>
          </div>
        </div>
      </div>

      {/* Function list is a separate floating window (MenuWindowApp) — not in this tree */}
    </div>
  );
}
