"use client";

import { Suspense, useState, useCallback, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  normalizeConversation,
} from "@/lib/inbox/conversations";
import type { Conversation, Message, Contact, ConversationStatus } from "@/types";
import { useAuth } from "@/hooks/use-auth";
import { useRealtime } from "@/hooks/use-realtime";
import { ConversationList } from "@/components/inbox/conversation-list";
import { parseInboxFilter } from "@/lib/inbox/inbox-filters";
import { MessageThread } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { toast } from "sonner";
import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  applyMessageUpdate,
  applyRealtimeInsert,
  mergeFetchedPage,
  prependOlderMessages,
} from "@/lib/inbox/optimistic-messages";

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = "wacrm:inbox:contact-panel-open";

// The width at which the contact panel fits beside the thread, matching the
// `lg:` prefix on its wrapper below (Tailwind's `lg` is 64rem). Kept next to
// the wrapper's breakpoint so the two can't quietly drift apart.
const CONTACT_PANEL_MEDIA_QUERY = "(min-width: 64rem)";

// Background fallback resync interval (ms) while the inbox tab is
// visible. Keeps the conversation list and active thread in sync even
// if Supabase Realtime misses an event or the socket isn't connected.
const RESYNC_INTERVAL_CONNECTED_MS = 6_000;
const RESYNC_INTERVAL_DISCONNECTED_MS = 3_000;

function conversationTimestampMs(c: Conversation): number {
  const raw = c.last_message_at || c.updated_at || c.created_at;
  const ms = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function sortConversationsByRecent(list: Conversation[]): Conversation[] {
  return [...list].sort(
    (a, b) => conversationTimestampMs(b) - conversationTimestampMs(a),
  );
}

// `useSearchParams` (the `?c=<id>` deep link below) requires a Suspense
// boundary or the production build bails to CSR and errors out. Thin
// wrapper supplies it; the inner component holds all the inbox state.
export default function InboxPage() {
  return (
    <Suspense fallback={null}>
      <InboxPageInner />
    </Suspense>
  );
}

function InboxPageInner() {
  const t = useTranslations("Inbox.page");
  const router = useRouter();
  const searchParams = useSearchParams();
  const { accountId } = useAuth();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get("c");

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  /**
   * Bumped whenever we want children (ConversationList, MessageThread)
   * to refetch from the DB — used as a safety net against missed
   * realtime events. Bumped on WS reconnect and on tab visibility →
   * visible. The initial mount fetches don't depend on this; they fire
   * once on conversationId-change as usual.
   */
  const [resyncToken, setResyncToken] = useState(0);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `true` (the historical behaviour) and is restored from
   * localStorage after mount. We deliberately do NOT read localStorage in
   * the initializer: the server renders with `true`, so reading a stored
   * `false` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(true);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === "true");
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  /**
   * Whether the viewport is wide enough to show the panel at all. The
   * wrapper's `hidden lg:block` only hides it: below `lg` the sidebar still
   * mounted and ran its deals / notes / tags fetches on every phone, for a
   * panel nobody can see. Starts `true` to match the server render and
   * reconciles after mount, for the same hydration reason as the flag above.
   */
  const [panelFits, setPanelFits] = useState(true);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia(CONTACT_PANEL_MEDIA_QUERY);
    const apply = () => setPanelFits(mq.matches);
    apply();
    mq.addEventListener?.("change", apply);
    return () => mq.removeEventListener?.("change", apply);
  }, []);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT and the first-message-INSERT events both call into
  // hydrateConversation; the dedupe here keeps it at one refetch per
  // new conversation even when both events arrive within milliseconds.
  const hydratingConvIdsRef = useRef<Set<string>>(new Set());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  const conversationsRef = useRef<Conversation[]>([]);
  const activeConversationRef = useRef<Conversation | null>(null);
  const hasLoadedConversationsRef = useRef(false);
  const lastSeenAtByConvRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
    conversationsRef.current = conversations;
  }, [conversations]);
  useEffect(() => {
    activeConversationRef.current = activeConversation;
  }, [activeConversation]);

  const openConversationOnScreen = useCallback(
    (conv: Conversation) => {
      if (activeConversationRef.current?.id === conv.id) return;
      activeConversationRef.current = conv;
      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      setMessages([]);
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id && c.unread_count > 0
            ? { ...c, unread_count: 0 }
            : c,
        ),
      );
      autoSelectedForDeepLinkRef.current = conv.id;
      router.replace(`/inbox?c=${conv.id}`, { scroll: false });
    },
    [router],
  );

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(
    async (convId: string, options?: { autoSelectIfNone?: boolean }) => {
      if (hydratingConvIdsRef.current.has(convId)) return;
      hydratingConvIdsRef.current.add(convId);
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from("conversations")
          .select(CONVERSATION_SELECT)
          .eq("id", convId)
          .maybeSingle();
        if (error) {
          // Supabase errors have non-enumerable properties — log fields
          // explicitly so the console message isn't just `{}`.
          console.error("Failed to hydrate conversation:", {
            message: error.message,
            details: error.details,
            hint: error.hint,
            code: error.code,
          });
          return;
        }
        if (!data) return;
        const fetched = normalizeConversation(data);
        setConversations((prev) => {
          const existing = prev.find((c) => c.id === fetched.id);
          if (existing) {
            // Already in state — keep its fields (a realtime UPDATE may
            // have landed while the fetch was in flight and patched
            // last_message_text / unread_count to fresher values than
            // the row we just read). Only backfill `contact`, which the
            // realtime payloads never carry.
            return sortConversationsByRecent(
              prev.map((c) =>
                c.id === fetched.id
                  ? { ...c, contact: c.contact ?? fetched.contact }
                  : c,
              ),
            );
          }
          return sortConversationsByRecent([fetched, ...prev]);
        });
        if (options?.autoSelectIfNone && !activeConversationRef.current) {
          openConversationOnScreen(fetched);
        } else if (
          activeConversationRef.current?.id === fetched.id &&
          fetched.contact
        ) {
          setActiveContact((prev) => prev ?? fetched.contact ?? null);
        }
      } finally {
        hydratingConvIdsRef.current.delete(convId);
      }
    },
    [openConversationOnScreen],
  );

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from("profiles")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      const { data } = await supabase
        .from("whatsapp_config")
        .select("status")
        .eq("account_id", accountId)
        .maybeSingle();

      setWhatsappConnected(data?.status === "connected");
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const newMsg = event.new;
      const currentActive = activeConversationRef.current;

      if (event.eventType === "INSERT") {
        // Add to messages if it belongs to active conversation
        if (currentActive && newMsg.conversation_id === currentActive.id) {
          setMessages((prev) => applyRealtimeInsert(prev, newMsg));
        }

        // Update conversation list preview and bubble the thread to the top.
        if (knownConvIdsRef.current.has(newMsg.conversation_id)) {
          let updatedConv: Conversation | null = null;
          setConversations((prev) =>
            sortConversationsByRecent(
              prev.map((c) => {
                if (c.id !== newMsg.conversation_id) return c;
                updatedConv = {
                  ...c,
                  last_message_text: newMsg.content_text ?? "",
                  last_message_at: newMsg.created_at,
                  unread_count:
                    currentActive?.id === newMsg.conversation_id
                      ? 0
                      : c.unread_count + 1,
                };
                return updatedConv;
              }),
            ),
          );
          if (!currentActive && newMsg.sender_type === "customer") {
            const target =
              updatedConv ??
              conversationsRef.current.find(
                (c) => c.id === newMsg.conversation_id,
              );
            if (target) openConversationOnScreen(target);
          }
        } else {
          // First time we're seeing this conv: the conv-INSERT event
          // hasn't landed yet, or was missed. Hydrate from the DB so
          // the row surfaces with its `contact` joined.
          void hydrateConversation(newMsg.conversation_id, {
            autoSelectIfNone:
              !currentActive && newMsg.sender_type === "customer",
          });
        }
      }

      if (event.eventType === "UPDATE") {
        // Update message status
        setMessages((prev) =>
          prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m))
        );
      }
    },
    [hydrateConversation, openConversationOnScreen]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;
      const currentActive = activeConversationRef.current;

      if (event.eventType === "INSERT") {
        // Prepend immediately for snappy UX so the new conv shows in the
        // list right away, then hydrate to fill in the `contact` join
        // (realtime payloads never include joins).
        if (!knownConvIdsRef.current.has(conv.id)) {
          setConversations((prev) => {
            if (prev.some((c) => c.id === conv.id)) return prev;
            return sortConversationsByRecent([conv, ...prev]);
          });
          void hydrateConversation(conv.id, {
            autoSelectIfNone: !currentActive,
          });
        }
      }

      if (event.eventType === "UPDATE") {
        if (knownConvIdsRef.current.has(conv.id)) {
          const isActive = currentActive?.id === conv.id;
          setConversations((prev) =>
            sortConversationsByRecent(
              prev.map((c) =>
                c.id === conv.id
                  ? {
                      ...c,
                      ...conv,
                      unread_count: isActive ? 0 : conv.unread_count,
                    }
                  : c,
              ),
            ),
          );
        } else {
          void hydrateConversation(conv.id, {
            autoSelectIfNone: !currentActive,
          });
        }

        // Update active conversation if it changed
        if (currentActive && conv.id === currentActive.id) {
          setActiveConversation((prev) =>
            prev ? { ...prev, ...conv } : prev
          );
        }
      }
    },
    [hydrateConversation]
  );

  // Subscribe to realtime once the user's account session is established.
  const { isConnected } = useRealtime({
    channelName: accountId ? `inbox-realtime:${accountId}` : "inbox-realtime",
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: !!accountId,
  });

  // Periodic background resync while the inbox tab is visible so new
  // inbound messages always surface on screen even if Realtime is delayed
  // or not emitting events.
  useEffect(() => {
    if (!accountId) return;
    const intervalMs = isConnected
      ? RESYNC_INTERVAL_CONNECTED_MS
      : RESYNC_INTERVAL_DISCONNECTED_MS;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [accountId, isConnected]);

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        setResyncToken((n) => n + 1);
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected]);

  /**
   * Refetch when the tab regains focus. Background tabs may have their
   * WS throttled by the browser even without a full disconnect, so a
   * visibilitychange → visible is a reliable signal that we may have
   * missed events. Cheap to fire; the children dedupe on their own.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        setResyncToken((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  /**
   * Manual refresh trigger for the thread-header refresh button.
   * Bumps the same resyncToken the reconnect / visibility paths use,
   * so it goes through the existing dedupe & refetch plumbing — no
   * separate code path to keep in sync.
   */
  const handleManualRefresh = useCallback(() => {
    setResyncToken((n) => n + 1);
  }, []);

  const handleConversationsLoaded = useCallback(
    (loaded: Conversation[]) => {
      const sorted = sortConversationsByRecent(loaded);
      const currentActive = activeConversationRef.current;

      setConversations(
        currentActive
          ? sorted.map((c) =>
              c.id === currentActive.id ? { ...c, unread_count: 0 } : c,
            )
          : sorted,
      );

      if (currentActive) {
        const updatedActive = sorted.find((c) => c.id === currentActive.id);
        if (updatedActive) {
          setActiveConversation((prev) =>
            prev && prev.id === updatedActive.id ? updatedActive : prev,
          );
          if (updatedActive.contact) {
            setActiveContact(updatedActive.contact);
          }
        }
      }

      // Resolve a pending deep-link here rather than in an effect — this
      // is an event handler, so the setState calls below are allowed by
      // react-hooks/set-state-in-effect. Runs once per ?c=<id> URL value
      // via the ref, so realtime refreshes of the list can't snap the
      // user back to the deep-linked thread after they've navigated.
      let autoOpenedDeepLink = false;
      if (
        deepLinkConvId &&
        autoSelectedForDeepLinkRef.current !== deepLinkConvId &&
        sorted.length > 0
      ) {
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
        if (currentActive?.id === deepLinkConvId) {
          autoOpenedDeepLink = true;
        } else {
          const match = sorted.find((c) => c.id === deepLinkConvId);
          if (match) {
            autoOpenedDeepLink = true;
            openConversationOnScreen(match);
          }
        }
      }

      // On subsequent resyncs, if no chat is currently open on screen
      // and a new conversation or newer message arrived, open it so the
      // incoming chat is immediately visible.
      if (
        hasLoadedConversationsRef.current &&
        !autoOpenedDeepLink &&
        !activeConversationRef.current &&
        sorted.length > 0
      ) {
        const freshlyActive = sorted.find((c) => {
          const prevTs = lastSeenAtByConvRef.current.get(c.id);
          const nextTs = conversationTimestampMs(c);
          return prevTs === undefined || nextTs > prevTs;
        });
        if (freshlyActive) {
          openConversationOnScreen(freshlyActive);
        }
      }

      hasLoadedConversationsRef.current = true;
      const nextSeen = new Map<string, number>();
      for (const c of sorted) {
        nextSeen.set(c.id, conversationTimestampMs(c));
      }
      lastSeenAtByConvRef.current = nextSeen;
    },
    [deepLinkConvId, openConversationOnScreen]
  );

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      openConversationOnScreen(conv);
    },
    [openConversationOnScreen]
  );

  // Mobile "back" — deselect the conversation so the list pane comes
  // back. Also clears the ?c= param so a refresh lands on the list
  // instead of re-opening the thread the user just backed out of.
  const handleCloseConversation = useCallback(() => {
    setActiveConversation(null);
    setActiveContact(null);
    setMessages([]);
    // Clearing the ref lets the deep-link auto-selector fire again if
    // the user later visits /inbox?c=<same-id> — desirable UX.
    autoSelectedForDeepLinkRef.current = null;
    router.replace("/inbox", { scroll: false });
  }, [router]);


  const handleMessagesLoaded = useCallback(
    (loaded: Message[], conversationId: string) => {
      setMessages((prev) => mergeFetchedPage(prev, loaded, conversationId));
    },
    [],
  );

  const handleOlderMessagesLoaded = useCallback((older: Message[]) => {
    setMessages((prev) => prependOlderMessages(prev, older));
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) => applyMessageUpdate(prev, id, updates));
    },
    []
  );

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) => (prev ? { ...prev, status } : prev));
      }
    },
    [activeConversation]
  );

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) =>
          prev
            ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
            : prev
        );
      }
    },
    [activeConversation]
  );

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;

  return (
    <div className="-m-4 flex h-[calc(100vh-3.5rem)] flex-col overflow-hidden sm:-m-6">
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappConnected === false && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2">
          <WifiOff className="h-4 w-4 text-amber-400" />
          <p className="text-xs text-amber-400">
            {t("whatsappNotConnected")}
          </p>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex",
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
            initialFilter={parseInboxFilter(searchParams.get("filter"))}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            `min-w-0` is load-bearing: without it, a single wide piece
            of content inside the thread (long quote preview, very
            long URL in a message body) forces the flex child past
            its share and pushes the contact-sidebar panel off-screen
            on the right. Issue #165. */}
        <div
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex",
            hasActiveConv ? "flex" : "hidden lg:flex",
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onOlderMessagesLoaded={handleOlderMessagesLoaded}
            onNewMessage={handleNewMessage}
            onUpdateMessage={handleUpdateMessage}
            onStatusChange={handleStatusChange}
            onAssignChange={handleAssignChange}
            onBack={handleCloseConversation}
            resyncToken={resyncToken}
            onRefresh={handleManualRefresh}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
          />
        </div>

        {/* Right panel: Contact sidebar — desktop only, and only when the
            agent hasn't collapsed it via the thread-header toggle (#258).
            Below `lg` it isn't rendered at all (`panelFits`), so the
            toggle — which is itself desktop-only — never affects it. */}
        {contactPanelOpen && panelFits && (
          <div className="hidden lg:block">
            <ContactSidebar contact={activeContact} />
          </div>
        )}
      </div>
    </div>
  );
}
