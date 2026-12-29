/**
 * Standalone chat window (no WebGL pet).
 * Lives in a separate Tauri window so opening chat never resizes the pet window.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ChatPanel } from "./components/ChatPanel";
import { resizeChatWindow } from "./lib/chatWindow";
import {
  MacWindowShell,
  useMacWindowClose,
} from "./components/MacWindowShell";
import {
  applyScheduleCancels,
  applyScheduleUpserts,
  extractScheduleFromReply,
  stripScheduleMachineText,
  flushScheduleToDisk,
  formatCancelledSummary,
  formatMarkedSummary,
  formatNextDaysSchedule,
  formatUpdatedSummary,
  hydrateSchedule,
  loadSchedule,
  fallbackEventsFromUserRequest,
  forgetScheduleIds,
  looksLikeCalendarAsk,
  reloadScheduleFromDisk,
  resolveScheduleEventsFromChat,
  saveSchedule,
  saveScheduleAsync,
  todayKey,
  type ScheduleEvent,
} from "./lib/schedule";
import {
  fetchWeather,
  loadCachedWeather,
  takeChatWeatherReminder,
  weatherHintForChat,
  weatherSummary,
} from "./lib/weather";
// applyScheduleUpserts used for optimistic local mark before disk sync
import type {
  AiStatus,
  ChatAttachment,
  ChatMessage,
  ChatResponse,
  PetExpression,
} from "./types";

function id() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Detect weather questions so the pet can play weather FX */
function looksLikeWeatherAsk(text: string): boolean {
  const t = text.toLowerCase().trim();
  if (!t) return false;
  if (
    /\b(weather|forecast|temperature|umbrella|rainy|raining|snowy|snowing|sunny|humid|humidity|celsius|fahrenheit)\b/.test(
      t
    )
  ) {
    return true;
  }
  if (
    /\b(how('s| is|s)|what('s| is|s)|will it)\b.*\b(outside|out there|cold|hot|warm|rain|snow|storm)\b/.test(
      t
    )
  ) {
    return true;
  }
  // Common CJK weather asks
  if (/天气|天氣|気温|氣溫|下雨|下雪|多少度/.test(text)) return true;
  return false;
}

/** Wipe the transcript. Not a plan and not a question for the model. */
function looksLikeClearChat(text: string): boolean {
  const raw = text.trim();
  const t = raw.toLowerCase().replace(/[.!?…]+$/g, "").trim();
  if (!t) return false;
  if (
    /^(please\s+|pls\s+)?(clear|reset|delete|wipe)(\s+(the\s+)?)?(chat|history|messages|conversation)$/.test(
      t
    )
  ) {
    return true;
  }
  return /^(清空|清除|刪除|删除)(對話|对话|聊天|紀錄|记录)?$/.test(raw);
}

const WELCOME: ChatMessage = {
  id: "welcome",
  role: "assistant",
  content:
    "Hey Bunnies 🐰 I'm Binky. I run on-device with Apple Intelligence — tell me your plans (e.g. “meeting tomorrow 3pm”) and I'll mark them on my calendar!",
  at: Date.now(),
};

const MSG_KEY = "binky-chat-messages-v1";

function loadMessages(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(MSG_KEY);
    if (!raw) return [WELCOME];
    const parsed = JSON.parse(raw) as ChatMessage[];
    return Array.isArray(parsed) && parsed.length ? parsed : [WELCOME];
  } catch {
    return [WELCOME];
  }
}

function saveMessages(msgs: ChatMessage[]) {
  try {
    // Drop huge base64 attachments when persisting
    const slim = msgs.map((m) => ({
      ...m,
      attachments: m.attachments?.map((a) =>
        a.kind === "image"
          ? { ...a, dataUrl: a.dataUrl ? "[image]" : undefined }
          : a
      ),
    }));
    localStorage.setItem(MSG_KEY, JSON.stringify(slim.slice(-80)));
  } catch {
    /* quota */
  }
}

export default function ChatWindowApp() {
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [large, setLarge] = useState(false);
  const [auth, setAuth] = useState<AiStatus | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const loadingRef = useRef(false);

  const refreshAuth = useCallback(async () => {
    try {
      const s = await invoke<AiStatus>("ai_status");
      setAuth(s);
    } catch {
      setAuth({
        available: false,
        loggedIn: true,
        model: "apple-intelligence",
        reason: "Could not check Apple Intelligence.",
      });
    } finally {
      setAuthReady(true);
    }
  }, []);

  useEffect(() => {
    saveMessages(messages);
  }, [messages]);

  useEffect(() => {
    // Pin this overlay window to all Spaces like the pet
    invoke("pin_to_all_spaces_cmd").catch(() => undefined);
    getCurrentWindow()
      .setVisibleOnAllWorkspaces(true)
      .catch(() => undefined);
    getCurrentWindow()
      .setAlwaysOnTop(true)
      .catch(() => undefined);
    void refreshAuth();
    // Shared disk schedule (same as main / calendar)
    void hydrateSchedule();
  }, [refreshAuth]);

  useEffect(() => {
    let u1: (() => void) | undefined;
    let u2: (() => void) | undefined;
    let u3: (() => void) | undefined;
    let u4: (() => void) | undefined;
    void listen<{ large?: boolean }>("chat-window-shown", () => {
      void refreshAuth();
    }).then((fn) => {
      u1 = fn;
    });
    void listen("ai-status-changed", () => {
      void refreshAuth();
    }).then((fn) => {
      u3 = fn;
    });
    void listen<{ large: boolean }>("chat-window-size", (ev) => {
      setLarge(!!ev.payload?.large);
    }).then((fn) => {
      u2 = fn;
    });
    void listen<{ removed?: string[] }>("schedule-updated", (ev) => {
      const removed = ev.payload?.removed?.filter(Boolean);
      if (removed?.length) forgetScheduleIds(removed);
    }).then((fn) => {
      u4 = fn;
    });
    return () => {
      u1?.();
      u2?.();
      u3?.();
      u4?.();
    };
  }, [refreshAuth]);

  // Flush memory → disk when main window Syncs to Apple Calendar
  useEffect(() => {
    let un: (() => void) | undefined;
    void listen("schedule-flush-request", () => {
      void (async () => {
        try {
          const list = await flushScheduleToDisk();
          await emit("schedule-flush-reply", {
            events: list,
            source: "chat",
          }).catch(() => undefined);
        } catch {
          await emit("schedule-flush-reply", {
            events: loadSchedule(),
            source: "chat",
          }).catch(() => undefined);
        }
      })();
    }).then((fn) => {
      un = fn;
    });
    return () => un?.();
  }, []);

  const notifyPet = useCallback(
    async (expression: PetExpression, anim?: string) => {
      await emit("chat-to-pet", { expression, anim }).catch(() => undefined);
    },
    []
  );

  const aiReady = auth?.available !== false;

  const close = useMacWindowClose(async () => {
    await emit("chat-closed", {}).catch(() => undefined);
  });

  /**
   * Add new plans or update matching ones (e.g. change category work ↔ other).
   * Awaits disk save so calendar reload sees data immediately.
   */
  const upsertScheduleEvents = useCallback(
    async (
      incoming: Omit<ScheduleEvent, "id" | "createdAt">[]
    ): Promise<{ added: ScheduleEvent[]; updated: ScheduleEvent[] }> => {
      if (!incoming.length) return { added: [], updated: [] };
      // Prefer disk, but never hang the chat UI if IPC is slow
      let prev: ScheduleEvent[];
      try {
        prev = await reloadScheduleFromDisk();
      } catch {
        prev = loadSchedule();
      }
      const { next, added, updated } = applyScheduleUpserts(prev, incoming);
      if (!added.length && !updated.length) {
        return { added: [], updated: [] };
      }
      // Write memory + localStorage immediately so UI sees the mark
      try {
        await saveScheduleAsync(next);
      } catch {
        // Still keep local write from saveScheduleAsync's first lines
        saveSchedule(next);
      }
      void emit("schedule-updated", {
        dates: added.map((e) => e.date),
        added,
      }).catch(() => undefined);
      return { added, updated };
    },
    []
  );

  /** Apply cancels from chat; returns events actually removed */
  const cancelScheduleEvents = useCallback(
    async (
      cancels: Omit<ScheduleEvent, "id" | "createdAt">[]
    ): Promise<ScheduleEvent[]> => {
      if (!cancels.length) return [];
      let prev: ScheduleEvent[];
      try {
        prev = await reloadScheduleFromDisk();
      } catch {
        prev = loadSchedule();
      }
      const { remaining, removed } = applyScheduleCancels(prev, cancels);
      if (!removed.length) return [];
      try {
        await saveScheduleAsync(remaining, "replace");
      } catch {
        saveSchedule(remaining, "replace");
      }
      void emit("schedule-updated", {}).catch(() => undefined);
      return removed;
    },
    []
  );

  const errText = (e: unknown): string => {
    if (typeof e === "string") return e;
    if (e instanceof Error) return e.message;
    if (e && typeof e === "object") {
      const o = e as { message?: unknown; error?: unknown };
      if (typeof o.message === "string" && o.message.trim()) return o.message;
      if (typeof o.error === "string" && o.error.trim()) return o.error;
      try {
        return JSON.stringify(e);
      } catch {
        /* fall through */
      }
    }
    return "Request failed";
  };

  const pickReplyText = (res: unknown): string => {
    if (res == null) return "";
    if (typeof res === "string") return res;
    if (typeof res !== "object") return String(res);
    const o = res as Record<string, unknown>;
    if (typeof o.message === "string") return o.message;
    if (typeof o.Message === "string") return o.Message;
    if (o.data != null) return pickReplyText(o.data);
    return "";
  };

  const withTimeout = <T,>(p: Promise<T>, ms: number, label: string) =>
    new Promise<T>((resolve, reject) => {
      const t = window.setTimeout(
        () => reject(new Error(`${label} timed out after ${ms / 1000}s`)),
        ms
      );
      p.then(
        (v) => {
          window.clearTimeout(t);
          resolve(v);
        },
        (e) => {
          window.clearTimeout(t);
          reject(e);
        }
      );
    });

  const sendMessage = async (
    text: string,
    attachments: ChatAttachment[] = [],
    calendarMode = false
  ) => {
    if (loadingRef.current) return;
    if (!calendarMode && looksLikeClearChat(text)) {
      setMessages([{ ...WELCOME, at: Date.now() }]);
      setError(null);
      return;
    }
    if (!calendarMode && auth && auth.available === false) {
      setError(
        auth.reason ||
          "Turn on Apple Intelligence in System Settings to chat with Binky."
      );
      void refreshAuth();
      return;
    }
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    void notifyPet("thinking");

    // Pet shows weather FX whenever user asks about the weather
    if (looksLikeWeatherAsk(text)) {
      void emit("show-weather-fx", { source: "chat" }).catch(() => undefined);
    }

    const userMsg: ChatMessage = {
      id: id(),
      role: "user",
      content: text,
      at: Date.now(),
      kind: "text",
      attachments: attachments.length ? attachments : undefined,
    };
    // Short history — huge flyer threads made chat hang after a reply
    const history = [...messages, userMsg]
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-8)
      .map((m) => ({
        ...m,
        // never re-send giant base64 images from older turns
        attachments:
          m.id === userMsg.id
            ? m.attachments
            : m.attachments?.map((a) =>
                a.kind === "image" ? { ...a, dataUrl: undefined } : a
              ),
      }));
    setMessages((prev) => [...prev, userMsg]);

    const finishLoading = () => {
      loadingRef.current = false;
      setLoading(false);
    };

    try {
      const wantSchedule = calendarMode;
      const wantCalendar = !calendarMode && looksLikeCalendarAsk(text);
      const scheduleReply = wantSchedule || wantCalendar;
      let calendarHint = "";
      let weatherHint = "";
      let weatherReminder: string | null = null;
      if (looksLikeWeatherAsk(text) || scheduleReply) {
        try {
          const w = (await fetchWeather(false)) || loadCachedWeather();
          if (w) {
            weatherReminder = takeChatWeatherReminder(w);
            if (looksLikeWeatherAsk(text) && scheduleReply) {
              weatherReminder = weatherReminder || weatherSummary(w);
            } else if (looksLikeWeatherAsk(text)) {
              weatherHint = weatherHintForChat(w);
            }
          } else if (looksLikeWeatherAsk(text) && !scheduleReply) {
            weatherHint =
              "\n\n[Live weather unavailable right now. Say you'll check again in a moment. Do NOT say you cannot fetch weather or have no internet.]";
          }
        } catch {
          if (looksLikeWeatherAsk(text) && !scheduleReply) {
            weatherHint =
              "\n\n[Live weather unavailable right now. Say you'll check again in a moment. Do NOT say you cannot fetch weather or have no internet.]";
          }
        }
      }
      if (wantSchedule || wantCalendar) {
        const schedule = loadSchedule();
        const upcoming = formatNextDaysSchedule(schedule, todayKey(), 5);

        if (wantSchedule) {
          calendarHint =
            `\n\n[For Binky calendar — REQUIRED machine lines, do not quote this block] Today=${todayKey()}. ` +
            `Categories: work|school|event|sport|family|friends. ` +
            `Reminders: 9pm the night before and 1 hour before start. No notice while a plan is between its start and end. Plans with no clock time only get the night-before notice. ` +
            `CRITICAL: Any time I ask to mark / add / schedule / remember / put something on the calendar, ` +
            `OR I paste an event flyer (Event Date / 賽事日期 / race / run with dates), ` +
            `you MUST end your reply with this EXACT line (no markdown code fence):\n` +
            `SCHEDULE_JSON:[{"date":"YYYY-MM-DD","title":"...","time":"HH:mm start or omit","endTime":"HH:mm end or omit","endDate":"YYYY-MM-DD if multi-day","category":"work|school|event|sport|family|friends","repeat":"yearly if every year, weekly if every week, else omit"}]\n` +
            `For date RANGES set date=start and endDate=end. For time ranges set time=start and endTime=end. ` +
            `If I say every year / annually / 每年, set repeat to "yearly". ` +
            `If I say every week / weekly / 每週, set repeat to "weekly". ` +
            `If I asked to CANCEL/REMOVE/DELETE, end with CANCEL_SCHEDULE_JSON:[{"date":"YYYY-MM-DD","title":"..."}]. ` +
            `The chat sentence must mention only the plan in this message. Do not mention older plans or other people. ` +
            `Do not copy saved plans into SCHEDULE_JSON.\n` +
            `Next 5 days (context only, do not repeat unless asked):\n${upcoming}`;
        }
      } else if (!calendarMode) {
        calendarHint =
          `\n\n[Assistant mode — do not quote] Do NOT emit SCHEDULE_JSON or CANCEL_SCHEDULE_JSON. Do not add or cancel calendar plans. Just chat. ` +
          `You cannot see earlier messages. Do not mention any plan, person, dinner, or old schedule. ` +
          `If they want something marked, they will switch on Calendar mode.`;
      }

      if (wantCalendar || (wantSchedule && looksLikeCalendarAsk(text))) {
        const content = [formatNextDaysSchedule(loadSchedule(), todayKey(), 5), weatherReminder]
          .filter((s) => s && s.trim())
          .join("\n\n");
        setMessages((prev) => [
          ...prev,
          { id: id(), role: "assistant", content, at: Date.now(), kind: "text" },
        ]);
        finishLoading();
        return;
      }

      // Only this message. Earlier replies were repeating old plans.
      const historyForModel = history.filter((_, i) => i === history.length - 1);
      const messagesForApi = historyForModel.map((m, i) => {
        const isLastUser = i === historyForModel.length - 1 && m.role === "user";
        let content = m.content;
        // Cap each prior message so old flyer pastes cannot blow up the request
        if (!isLastUser && content.length > 800) {
          content = content.slice(0, 800) + "…";
        }
        if (isLastUser && calendarHint) content = content + calendarHint;
        if (isLastUser && weatherHint) content = content + weatherHint;
        const atts = isLastUser ? attachments : undefined;
        if (!atts?.length) return { role: m.role, content };
        return {
          role: m.role,
          content,
          attachments: atts.map((a) => ({
            name: a.name,
            mime: a.mime,
            kind: a.kind,
            dataUrl: a.dataUrl,
            textContent: a.textContent,
          })),
        };
      });

      const res = await withTimeout(
        invoke<ChatResponse>("chat_with_apple_intelligence", {
          req: {
            messages: messagesForApi,
            today: todayKey(),
          },
        }),
        45000,
        "Binky chat"
      );

      const rawReply = pickReplyText(res).trim();
      if (!rawReply) {
        throw new Error(
          `Binky returned an empty reply (${JSON.stringify(res).slice(0, 120)}). Try again.`
        );
      }

      // Parse schedule offline (sync) — never block chat on disk IPC
      let display = rawReply;
      let newEv: Omit<ScheduleEvent, "id" | "createdAt">[] = [];
      let cancels: Omit<ScheduleEvent, "id" | "createdAt">[] = [];
      try {
        const extracted = extractScheduleFromReply(rawReply);
        display =
          stripScheduleMachineText(extracted.message || "") ||
          (calendarMode ? "Got it." : "Okay.");
        cancels = extracted.cancels;
        newEv = !cancels.length
          ? resolveScheduleEventsFromChat(text, extracted.events, todayKey())
          : extracted.events;
        // Assistant mode never writes the calendar
        if (!calendarMode || looksLikeCalendarAsk(text)) {
          newEv = [];
          cancels = [];
        } else if (!cancels.length && !newEv.length) {
          newEv = fallbackEventsFromUserRequest(text, todayKey());
        }
      } catch {
        display =
          stripScheduleMachineText(rawReply) ||
          (calendarMode ? "Got it." : rawReply);
        if (wantSchedule && calendarMode) {
          newEv = fallbackEventsFromUserRequest(text, todayKey());
        }
      }

      // Optimistic local mark (memory + localStorage) so calendar UI can refresh
      let quickNote = "";
      try {
        if (newEv.length) {
          const prev = loadSchedule();
          const { next, added, updated } = applyScheduleUpserts(prev, newEv);
          if (added.length || updated.length) {
            saveSchedule(next);
            void emit("schedule-updated", {
              dates: added.map((e) => e.date),
              added,
            }).catch(() => undefined);
            if (added.length) quickNote = formatMarkedSummary(added);
            else if (updated.length) quickNote = formatUpdatedSummary(updated);
          } else {
            quickNote =
              "ℹ️ That plan is already on the calendar with the same details.";
          }
        } else if (wantSchedule && !looksLikeCalendarAsk(text)) {
          quickNote =
            "⚠️ Couldn’t parse a plan from that. Try: “聽日3點開會” or “dinner tomorrow 8pm”.";
        }
      } catch {
        /* ignore optimistic mark errors */
      }

      if (wantSchedule) {
        display = [
          quickNote,
          formatNextDaysSchedule(loadSchedule(), todayKey(), 5),
          weatherReminder,
        ]
          .filter((s) => s && s.trim())
          .join("\n\n");
      } else if (quickNote) {
        display = `${display}\n\n${quickNote}`;
      }

      const assistantId = id();
      setMessages((prev) => [
        ...prev,
        {
          id: assistantId,
          role: "assistant",
          content: display,
          at: Date.now(),
          kind: "text",
        },
      ]);
      // Stop “typing…” immediately — disk sync continues in background
      finishLoading();

      const expr =
        (typeof res === "object" &&
        res &&
        "expression" in res &&
        typeof (res as ChatResponse).expression === "string"
          ? ((res as ChatResponse).expression as PetExpression)
          : "happy") || "happy";
      void notifyPet(expr === "thinking" ? "happy" : expr, "color");

      // Background: ensure disk + cancels (with timeouts inside helpers)
      void (async () => {
        try {
          if (newEv.length) await upsertScheduleEvents(newEv);
          if (cancels.length) {
            const removed = await cancelScheduleEvents(cancels);
            if (removed.length) {
              const note = formatCancelledSummary(removed);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId
                    ? { ...m, content: `${m.content}\n\n${note}` }
                    : m
                )
              );
            }
          }
        } catch (calErr) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    content: `${m.content}\n\n⚠️ Calendar disk sync: ${errText(calErr)}`,
                  }
                : m
            )
          );
        }
      })();
      return;
    } catch (e) {
      const msg = errText(e);
      if (
        /apple intelligence/i.test(msg) ||
        /not available/i.test(msg) ||
        /not enabled/i.test(msg)
      ) {
        void refreshAuth();
      }
      // Even if on-device AI fails, still try offline calendar mark from user text
      let offlineNote = "";
      try {
        if (calendarMode) {
          const offline = fallbackEventsFromUserRequest(text, todayKey());
          if (offline.length) {
            const prev = loadSchedule();
            const { next, added, updated } = applyScheduleUpserts(prev, offline);
            if (added.length || updated.length) {
              saveSchedule(next);
              void emit("schedule-updated", {
                dates: added.map((e) => e.date),
                added,
              }).catch(() => undefined);
              void upsertScheduleEvents(offline).catch(() => undefined);
              offlineNote = added.length
                ? `\n\n${formatMarkedSummary(added)}`
                : `\n\n${formatUpdatedSummary(updated)}`;
            }
          }
        }
      } catch {
        /* ignore */
      }
      setError(msg);
      setMessages((prev) => [
        ...prev,
        {
          id: id(),
          role: "assistant",
          content: `⚠️ ${msg}${offlineNote}`,
          at: Date.now(),
          kind: "text",
        },
      ]);
      void notifyPet("sad");
    } finally {
      finishLoading();
    }
  };

  const toggleSize = async () => {
    const next = !large;
    setLarge(next);
    try {
      await resizeChatWindow(next);
    } catch {
      /* main window also resizes via chat-toggle-size */
    }
    await emit("chat-toggle-size", { large: next }).catch(() => undefined);
  };

  return (
    <MacWindowShell
      shownEvent="chat-window-shown"
      forceInteractive
      className="p-[18px] overflow-hidden"
    >
      {!authReady ? (
        <div className="w-full h-full bg-transparent" />
      ) : (
      <div className="w-full h-full flex flex-col items-stretch justify-center gap-1 min-h-0">
        <p className="text-[9px] text-slate-500 text-center shrink-0 px-1">
          {aiReady ? (
            "On-device Apple Intelligence"
          ) : (
            <>
              {auth?.reason ||
                "Turn on Apple Intelligence in System Settings to chat."}{" "}
              <button
                type="button"
                className="text-[#007AFF] underline"
                onClick={() => {
                  void invoke("open_apple_intelligence_settings").catch(
                    () => undefined
                  );
                }}
              >
                Open Settings
              </button>
            </>
          )}
        </p>
        <ChatPanel
          open
          messages={messages}
          loading={loading}
          error={error}
          large={large}
          onToggleSize={() => void toggleSize()}
          onSend={sendMessage}
          onClose={() => void close()}
        />
      </div>
      )}
    </MacWindowShell>
  );
}
