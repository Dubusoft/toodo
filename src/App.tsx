import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CalendarRange,
  ChartColumn,
  CircleDot,
  FolderGit2,
  FolderPlus,
  ChartGantt,
  Keyboard,
  Layers,
  List,
  Menu,
  MessageCircleQuestion,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  SunMoon,
  X,
} from "lucide-react";
import { AccountMenu } from "@/components/account-menu";
import { AgentStatus } from "@/components/agent-status";
import { Chat, type ChatOpening } from "@/components/chat-panel";
import { firstChannel } from "@/components/chat/storage";
import { MentionInChat, ShowMessageInChat, ShowThread } from "@/components/chat/conversation";
import { CommandPalette, ShortcutsDialog, type PaletteCommand } from "@/components/command-palette";
import { ResizeHandle } from "@/components/resize-handle";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { ExitOnBack } from "@/components/exit-on-back";
import { InstallBanner } from "@/components/install-banner";
import { laneStatus, LoneLane, showTaskThread } from "@/components/lane-view";
import { NeedsAttention } from "@/components/needs-attention";
import { usePushPromptAfterSignIn } from "@/components/notifications-panel";
import { TaskList, loadTaskGraph, type TaskDraft, type ShownTask } from "@/components/task-list";
import { EmptyState, useServerDown } from "@/components/task-common";
import { SettingsDialog, type SettingsSection } from "@/components/settings-dialog";
import { StickyNotes } from "@/components/sticky-notes";
import { Button, IconButton } from "@/components/button";
import type { Viewing } from "@/components/machine-tree";
import { NewWorkspaceDialog, WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import { WorkScreen } from "@/components/work-screen";
import { commands, type ChatChannelId, type ChatMessageId, type ChatThread, type Task, type TaskId, type WorkspaceId } from "@/lib/bindings";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { useCloseOnBack } from "@/lib/close-on-back";
import { keepFocusIn } from "@/lib/focus-trap";
import { useLocaleFromSettings, useMessages } from "@/lib/i18n";
import appIcon from "@/web/pwa/icon.svg";
import {
  CommandFailure,
  findChatMessage,
  queryKeys,
  unwrap,
  useChatThreads,
  useServerEvents,
  useTasks,
  useWorkspaces,
} from "@/lib/queries";
import { useNarrow } from "@/lib/narrow";
import { useRoute, type Route } from "@/lib/route";
import { isPaletteKey, singleKeyShortcut } from "@/lib/shortcuts";
import { awaitsAnswer } from "@/lib/task-chats";
import type { MessageRef } from "@/lib/task-links";
import { toneChip } from "@/lib/status-styles";
import { setThemePreference } from "@/lib/theme";
import type { TimelineScale } from "@/lib/task-graph";
import { cn } from "@/lib/utils";
import {
  chatTargetAt,
  listenForNativeOpen,
  listenForOpenChat,
  listenForOpenStickyNotes,
  listenForOpenTask,
  stickyNotesAt,
} from "@/web/push";

// The review screen loads only when it is first shown.
const Review = lazy(() => import("@/components/review").then((module) => ({ default: module.Review })));
// A lane with no task opens in the task details' sheet, which loads with the first one shown.
const TaskDetailsSheet = lazy(() =>
  import("@/components/task-details").then((module) => ({ default: module.TaskDetailsSheet })),
);

/** The search field of the shown task view, unless it is folded away on a phone. */
function searchField(): HTMLInputElement | null {
  const field = document.querySelector<HTMLInputElement>("[role='search'] input[type='search']");
  return field !== null && (typeof field.checkVisibility !== "function" || field.checkVisibility()) ? field : null;
}

const waitingCount = (threads: ChatThread[]) => threads.filter(awaitsAnswer).length;

export default function App() {
  const m = useMessages();
  const workspaces = useWorkspaces();
  useServerEvents();
  useLocaleFromSettings();
  usePushPromptAfterSignIn();
  // A task to select on the All workspaces timeline, until the timeline shows it.
  const [shownTask, setShownTask] = useState<ShownTask | null>(null);
  const narrow = useNarrow();
  // An address opened or returned to brings its task out on the timeline, as a shown task does.
  // A phone opened at the bare address starts on the agents page (the timeline without Dori, below).
  const [route, navigate] = useRoute(
    (entered) => {
      if (entered.page === "all" && entered.view === "timeline" && entered.task !== null) {
        setShownTask({ id: entered.task });
      }
    },
    { phone: narrow },
  );
  const reviewing = route.page === "review";
  const selectedId: WorkspaceId | null = route.page === "workspace" ? route.workspace : null;
  const openPage = (next: Route) => {
    navigate(next);
    setMenuOpen(false);
  };
  // On narrow screens the sidebar is a modal drawer over the content.
  const [menuOpen, setMenuOpen] = useState(false);
  const openMenuButton = useRef<HTMLButtonElement>(null);
  const closeMenuButton = useRef<HTMLButtonElement>(null);
  const menuWasOpen = useRef(false);
  const drawer = useRef<HTMLElement>(null);
  useCloseOnBack(menuOpen, () => setMenuOpen(false));
  // Settings take over the screen and the focus, also when opened from the drawer.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  // Opened from the drawer, which closes, they give the focus back to the menu button.
  const settingsFromDrawer = useRef(false);
  // Where they open, when something opens them for a section.
  const [settingsAt, setSettingsAt] = useState<SettingsSection | null>(null);
  const openSettings = (at: SettingsSection | null) => {
    if (!settingsOpen) settingsFromDrawer.current = menuOpen;
    setSettingsAt(at);
    setSettingsOpen(true);
    setMenuOpen(false);
  };
  const showSettings = () => openSettings(null);
  // Without Dori the chat's button opens how to set it up instead of a chat nobody answers; a
  // decision, a notification, or `?chat` still opens the chat.
  const doriConnected = useDoriConnected();
  // The Agents page and its live screens show Dori's agents: without Dori, an old link or a phone's
  // first screen moves to the timeline in that entry's place, so back never returns to them.
  const agentsRoute = route.page === "agents" || route.page === "work";
  useEffect(() => {
    if (doriConnected === false && agentsRoute) navigate({ page: "all", view: "timeline", task: null }, { replace: true });
  }, [doriConnected, agentsRoute]);
  useEffect(() => {
    if (menuOpen) closeMenuButton.current?.focus();
    else if (menuWasOpen.current && !settingsOpen) openMenuButton.current?.focus();
    menuWasOpen.current = menuOpen;
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // An inline form in the drawer handles its own Escape first.
      if (event.key === "Escape" && !event.defaultPrevented) setMenuOpen(false);
      if (event.key === "Tab") keepFocusIn(drawer.current, event);
    };
    // Past the md breakpoint (48rem) the sidebar is no drawer, so nothing may stay inert.
    const onResize = () => {
      if (window.innerWidth >= 768) setMenuOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [menuOpen]);
  // Kept here so switching workspaces or views does not reset them.
  const [timelineScale, setTimelineScale] = useState<TimelineScale>("week");
  const [drafts, setDrafts] = useState<ReadonlyMap<WorkspaceId, TaskDraft>>(new Map());
  const setDraft = (id: WorkspaceId, draft: TaskDraft) => setDrafts((current) => new Map(current).set(id, draft));
  const showTask = (id: TaskId) => {
    openPage({ page: "all", view: "timeline", task: id });
    setShownTask({ id });
  };
  // A clicked notification opens its task.
  useEffect(() => listenForOpenTask(showTask), []);
  // A lane from the navigation opens its task's details with the task's work area open on the lane, or the lane
  // alone without a task. A task clicked in the main view opens its details alone.
  const [loneLane, setLoneLane] = useState<string | null>(null);
  // Whether the lone lane was opened as closed, so it shows its closed conversation rather than a live lane.
  const [loneLaneClosed, setLoneLaneClosed] = useState(false);
  useCloseOnBack(loneLane !== null, () => setLoneLane(null));
  const showLoneLane = (key: string, closed = false) => {
    if ("task" in route && route.task !== null) navigate({ ...route, task: null });
    setLoneLane(key);
    setLoneLaneClosed(closed);
    setMenuOpen(false);
  };
  // A lane's task opens where the user is, so the page and the workspace chosen stay: on the Agents page, in the
  // workspace shown, or in the list or plan of every workspace; anywhere else on the timeline of every workspace.
  const showLaneTask = (task: TaskId) => {
    if (route.page === "agents" || route.page === "workspace" || (route.page === "all" && route.view !== "timeline")) {
      openPage({ ...route, task });
    } else {
      showTask(task);
    }
  };
  const showLane = (lane: SupervisorLane) => {
    const closed = laneStatus(lane) === "closed";
    if (lane.task === null) {
      showLoneLane(lane.key, closed);
    } else {
      setLoneLane(null);
      showTaskThread(lane.task as TaskId, null, lane.key, closed);
      showLaneTask(lane.task as TaskId);
    }
  };
  const routeTask = "task" in route ? route.task : null;
  // What the navigation highlights: the lane on screen, else the lane of the task whose details are open.
  const viewedLane = loneLane ?? (route.page === "work" ? route.lane : null);
  const viewing: Viewing | null = viewedLane !== null ? { lane: viewedLane } : routeTask !== null ? { task: routeTask } : null;
  // A task shown closes a lone lane.
  useEffect(() => {
    if (routeTask !== null) setLoneLane(null);
  }, [routeTask]);
  // The chat opens from its button, from a clicked chat notification, from a decision under Needs
  // attention, or at an address with `?chat`; the place named is shown until the chat takes it. A thread an
  // address names opens where it is shown instead (`openChatTarget`, below), which may be a task's details.
  const [initialTarget] = useState(() => chatTargetAt(location.search));
  const [chatOpen, setChatOpenState] = useState(
    () => new URLSearchParams(location.search).has("chat") && (initialTarget === null || initialTarget.thread === null),
  );
  // The sticky notes board opens over the same corner, so opening one closes the other. It also opens from a
  // tapped sticky note question notification, at an address with `?sticky`, or from the service worker's message.
  const [stickyOpen, setStickyOpenState] = useState(() => stickyNotesAt(location.search));
  const setChatOpen = (open: boolean) => {
    setChatOpenState(open);
    if (open) setStickyOpenState(false);
  };
  const setStickyOpen = (open: boolean) => {
    setStickyOpenState(open);
    if (open) setChatOpenState(false);
  };
  const serverDown = useServerDown();
  const [chatTarget, setChatTarget] = useState<ChatOpening | null>(() =>
    initialTarget !== null && initialTarget.thread === null ? initialTarget : null,
  );
  const queryClient = useQueryClient();
  // Read by the openers registered once below, which a phone's chat gives way to.
  const narrowNow = useRef(narrow);
  narrowNow.current = narrow;
  const openChat = (target: ChatOpening) => {
    setChatTarget(target);
    setChatOpen(true);
  };
  // A task's thread opens in the task's details, on its reports and decisions; a phone has no room for the chat too.
  const openTaskThread = (task: TaskId, message: ChatMessageId | null) => {
    if (narrowNow.current) setChatOpen(false);
    showTask(task);
    showTaskThread(task, message);
  };
  // A sticky note's thread opens in the chat, over whatever is shown, and a task's thread in the task's details.
  const showThread = (thread: ChatThread, message: ChatMessageId | null = null) => {
    if (thread.taskId !== null) openTaskThread(thread.taskId, message);
    else openChat({ channel: thread.channelId, thread: thread.id, message });
  };
  // A finished task's reports are read only: what follows it up is asked in a channel, with the task mentioned.
  const mentionInChat = (task: TaskId, channel: ChatChannelId) => openChat({ mention: task, channel });
  // A place a notification, an address, or a link names opens where it is shown: a thread that names its task (a
  // notification or an address does) opens in the task's details at once; any other is looked up in the threads
  // listed, loaded first when they are not and anew when it is not among them, to tell a task's thread. One that
  // cannot be looked up opens in the chat, which shows any thread.
  const openChatTarget = (target: ChatOpening & { task?: TaskId | null }) => {
    if (!("thread" in target) || target.thread === null) {
      openChat(target);
      return;
    }
    if (target.task != null) {
      openTaskThread(target.task, target.message ?? null);
      return;
    }
    const id = target.thread;
    const listed = { queryKey: queryKeys.chatThreads({}), queryFn: () => unwrap(commands.listChatThreads({})) };
    const find = (threads: ChatThread[]) => threads.find((thread) => thread.id === id);
    queryClient
      .ensureQueryData(listed)
      .then(async (threads) => find(threads) ?? find(await queryClient.fetchQuery(listed)))
      .then(
        (thread) => {
          if (thread !== undefined && thread.taskId !== null) openTaskThread(thread.taskId, target.message ?? null);
          else openChat(target);
        },
        (error: unknown) => {
          console.warn(`toodo: chat thread ${id} could not be looked up`, error);
          openChat(target);
        },
      );
  };
  useEffect(() => {
    if (initialTarget !== null && initialTarget.thread !== null) openChatTarget(initialTarget);
  }, []);
  // The phone header's Needs answer opens the one thread waiting on an answer where it is shown, or else the menu, whose
  // Needs attention lists them all.
  const { data: waiting = 0 } = useChatThreads({}, waitingCount);
  const showWaiting = () => {
    const threads = queryClient.getQueryData<ChatThread[]>(queryKeys.chatThreads({}))?.filter(awaitsAnswer);
    if (threads?.length === 1) showThread(threads[0]);
    else setMenuOpen(true);
  };
  // A reference to a chat message in any text opens the chat at it: an address names the message's place, a
  // `msg:` token's is looked up, and one that cannot be found opens the chat with a note saying so. It stays the
  // same function, so the Markdown that reads it is not drawn again with each render of the app.
  const showMessage = useCallback((reference: MessageRef) => {
    if (reference.place !== null) {
      openChatTarget({ ...reference.place, message: reference.message });
      return;
    }
    findChatMessage(reference.message).then(
      (found) => openChatTarget({ channel: found.channelId, thread: found.threadId, message: found.id }),
      (error: unknown) => {
        if (!(error instanceof CommandFailure && error.code === "chatMessageNotFound")) {
          console.warn(`toodo: chat message ${reference.message} could not be looked up`, error);
        }
        openChat({ missingMessage: reference.message });
      },
    );
  }, []);
  useEffect(
    () =>
      listenForOpenChat((target) => {
        if (target !== null) openChatTarget(target);
        else setChatOpen(true);
      }),
    [],
  );
  useEffect(() => listenForOpenStickyNotes(() => setStickyOpen(true)), []);
  // A tapped notification of the mobile app opens its chat place, sticky notes board, or task, also the one that
  // launched the app.
  useEffect(
    () =>
      listenForNativeOpen({
        openChat: (target) => {
          if (target !== null) openChatTarget(target);
          else setChatOpen(true);
        },
        openStickyNotes: () => setStickyOpen(true),
        openTask: showTask,
      }),
    [],
  );
  // The first workspace can be added from the empty main view too, on the server itself.
  const [addingFirst, setAddingFirst] = useState(false);
  const addFirstButton = useRef<HTMLButtonElement>(null);
  const showingAll = route.page === "all";
  const showingWork = route.page === "work";
  const selected =
    workspaces.data?.find((workspace) => workspace.id === selectedId) ?? workspaces.data?.[0];
  const showTimeline = () => openPage({ page: "all", view: "timeline", task: null });
  const showAgents = () => openPage({ page: "agents", task: null });
  // The timeline's chunk loads alongside the first requests, not after them: TaskList mounts only once they return.
  const timelineRoute = route.page === "all" && route.view === "timeline";
  useEffect(() => {
    if (timelineRoute) {
      // A failure here is ignored: `lazy` retries the import and the ErrorBoundary reports it.
      loadTaskGraph().catch(() => {});
    }
  }, [timelineRoute]);

  const tasks = useTasks();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // The palette opens from anywhere but the settings, which own the keyboard while open.
      if (isPaletteKey(event)) {
        if (settingsOpen) return;
        event.preventDefault();
        setMenuOpen(false);
        setShortcutsOpen(false);
        setPaletteOpen((open) => !open);
      } else if (event.key === "?" && singleKeyShortcut(event)) {
        event.preventDefault();
        setShortcutsOpen(true);
      } else if (event.key === "/" && singleKeyShortcut(event) && searchField() !== null) {
        event.preventDefault();
        searchField()?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [settingsOpen]);
  // A task opens where the user is: in the list or on the timeline of every workspace, else in its workspace.
  const openTask = (task: Task) => {
    if (route.page === "all" && route.view === "timeline") showTask(task.id);
    else if (route.page === "all" || route.page === "agents") openPage({ ...route, task: task.id });
    else openPage({ page: "workspace", workspace: task.workspaceId, task: task.id });
  };
  const paletteCommands = (): PaletteCommand[] => {
    const workspaceName = new Map(workspaces.data?.map((workspace) => [workspace.id, workspace.name]));
    const search = searchField();
    const newTask = document.querySelector<HTMLInputElement>("form[data-collapsible-form] input");
    const actions: (PaletteCommand | false)[] = [
      !!workspaces.data?.length && {
        id: "timeline",
        label: m.app.palette.timeline,
        icon: <ChartGantt />,
        run: () => openPage({ page: "all", view: "timeline", task: null }),
      },
      !!workspaces.data?.length && {
        id: "list",
        label: m.app.palette.list,
        icon: <List />,
        run: () => openPage({ page: "all", view: "list", task: null }),
      },
      !!workspaces.data?.length && {
        id: "plan",
        label: m.app.palette.plan,
        icon: <CalendarRange />,
        run: () => openPage({ page: "all", view: "plan", task: null }),
      },
      doriConnected === true && { id: "agents", label: m.app.palette.agents, icon: <Bot />, run: showAgents },
      { id: "review", label: m.app.palette.review, icon: <ChartColumn />, run: () => openPage({ page: "review" }) },
      newTask !== null && {
        id: "new-task",
        label: m.app.palette.newTask,
        icon: <Plus />,
        run: () => newTask.focus(),
      },
      search !== null && { id: "search", label: m.app.searchTasks, hint: "/", icon: <Search />, run: () => search.focus() },
      { id: "settings", label: m.app.palette.settings, icon: <Settings />, run: showSettings },
      {
        id: "shortcuts",
        label: m.app.palette.shortcuts,
        hint: "?",
        icon: <Keyboard />,
        run: () => setShortcutsOpen(true),
      },
      { id: "light", label: m.app.palette.light, icon: <Sun />, run: () => setThemePreference("light") },
      { id: "dark", label: m.app.palette.dark, icon: <Moon />, run: () => setThemePreference("dark") },
      { id: "system", label: m.app.palette.system, icon: <SunMoon />, run: () => setThemePreference("system") },
      ...(workspaces.data ?? []).map(
        (workspace): PaletteCommand => ({
          id: `workspace-${workspace.id}`,
          label: m.app.palette.openWorkspace(workspace.name),
          icon: <FolderGit2 />,
          run: () => openPage({ page: "workspace", workspace: workspace.id, task: null }),
        }),
      ),
    ];
    // Open tasks come first, newest first, then finished ones.
    const ordered = [...(tasks.data ?? [])].sort(
      (a, b) => Number(a.status === "done") - Number(b.status === "done") || b.id - a.id,
    );
    const taskCommands = ordered.map(
      (task): PaletteCommand => ({
        id: `task-${task.id}`,
        kind: "task",
        label: `#${task.id} ${task.title}`,
        keywords: workspaceName.get(task.workspaceId),
        hint: workspaceName.get(task.workspaceId),
        icon: <CircleDot />,
        run: () => openTask(task),
      }),
    );
    return [...actions.filter((action) => action !== false), ...taskCommands];
  };

  return (
    <ShowThread value={showThread}><ShowMessageInChat value={showMessage}><MentionInChat value={mentionInChat}>
      {/* The page reaches under the status bar, the home indicator and, held sideways, the notch (`viewport-fit=cover` in
          index.html); the padding keeps the app clear of them. Surfaces fixed over the screen's edges keep clear themselves. */}
      <div className="flex h-dvh bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] text-foreground print:block print:h-auto">
        {menuOpen && (
          <div aria-hidden className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setMenuOpen(false)} />
        )}
        <aside
          ref={drawer}
          inert={settingsOpen}
          role={menuOpen ? "dialog" : undefined}
          aria-modal={menuOpen || undefined}
          aria-label={menuOpen ? m.app.menu : undefined}
          className={cn(
            // The title and the account row stay put and only the list between them scrolls; a short window scrolls it all.
            "flex min-h-0 w-(--sidebar-width) shrink-0 flex-col gap-4 overflow-hidden border-r md:relative bg-sidebar p-3 text-sidebar-foreground short:overflow-y-auto print:hidden",
            "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-lg",
            // Fixed over the screen's edge, outside the root's padding, the drawer keeps clear of the status bar, the home
            // indicator and the notch itself.
            "max-md:pt-[calc(0.75rem+env(safe-area-inset-top))] max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))] max-md:pl-[calc(0.75rem+env(safe-area-inset-left))]",
            !menuOpen && "max-md:hidden",
            // The offline banner floats over the drawer's foot, so the account row sits above it.
            serverDown && "max-md:pb-40",
          )}
        >
          <ResizeHandle label={m.app.resizeSidebar} width="sidebar-width" anchor="left" />
          <div className="flex items-center gap-2">
            <h1 className="flex items-center gap-2 px-1 text-lg font-semibold tracking-tight">
              <img src={appIcon} alt="" className="size-6" />
              Toodo
            </h1>
            <IconButton
              variant="ghost"
              size="sm"
              className="ml-auto min-h-11 min-w-11 md:hidden"
              label={m.app.closeMenu}
              icon={<X />}
              ref={closeMenuButton}
              onClick={() => setMenuOpen(false)}
            />
          </div>
          {/* The padding, taken back by the negative margins, leaves the focus rings (5px past a button) room at the
              scroll edges; the scroll padding keeps that room when the focus scrolls a row into view. */}
          <div className="-mx-3 -my-1.5 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain scroll-py-2 px-3 py-1.5 short:flex-none short:overflow-visible">
            <ErrorBoundary label="the tasks that need attention">
              <NeedsAttention
                onShow={showTask}
                onOpenThread={(thread) => {
                  setMenuOpen(false);
                  showThread(thread);
                }}
                onOpenStickyNotes={
                  doriConnected === false
                    ? undefined
                    : () => {
                        setMenuOpen(false);
                        setStickyOpen(true);
                      }
                }
              />
            </ErrorBoundary>
            <nav className="flex flex-col gap-0.5">
              {doriConnected === true && (
                <Button
                  variant={agentsRoute ? "secondary" : "ghost"}
                  className="justify-start max-md:min-h-11"
                  label={m.app.agents.title}
                  icon={<Bot />}
                  aria-pressed={agentsRoute}
                  onClick={showAgents}
                />
              )}
              <Button
                variant={reviewing ? "secondary" : "ghost"}
                className="justify-start max-md:min-h-11"
                label={m.app.review}
                icon={<ChartColumn />}
                aria-pressed={reviewing}
                onClick={() => openPage({ page: "review" })}
              />
              <Button
                variant={showingAll ? "secondary" : "ghost"}
                className="justify-start max-md:min-h-11"
                label={m.app.allWorkspaces}
                icon={<Layers />}
                aria-pressed={showingAll}
                isDisabled={!workspaces.data?.length}
                onClick={showTimeline}
              />
            </nav>
            <ErrorBoundary label="the workspace list">
              <WorkspaceList
                selectedId={selectedId === null ? null : (selected?.id ?? null)}
                onSelect={(id) => openPage({ page: "workspace", workspace: id, task: null })}
                viewing={viewing}
                onShowLane={showLane}
                onSetUpDori={doriConnected === false ? () => openSettings("advanced") : undefined}
              />
            </ErrorBoundary>
          </div>
          <ErrorBoundary label="the account menu">
            <AccountMenu onOpenSettings={showSettings} triggerRef={settingsButton} />
          </ErrorBoundary>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col" inert={menuOpen || settingsOpen}>
          <header className="flex items-center gap-2 border-b px-2 py-1.5 md:hidden print:hidden">
            <IconButton
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11"
              label={m.app.openMenu}
              icon={<Menu />}
              ref={openMenuButton}
              onClick={() => setMenuOpen(true)}
            />
            <span className="font-semibold tracking-tight">Toodo</span>
            {waiting > 0 && (
              <Button
                size="sm"
                variant="secondary"
                className="ml-auto min-h-11"
                label={m.app.agents.needsAnswerButton(waiting)}
                icon={<MessageCircleQuestion />}
                onClick={showWaiting}
              >
                {m.app.agents.needsAnswer}
                <span className={cn("ml-1.5 rounded-full px-1.5 text-xs tabular-nums", toneChip.attention)}>{waiting}</span>
              </Button>
            )}
          </header>
          <main
            className={cn(
              "relative flex min-w-0 flex-1 flex-col print:block print:overflow-visible print:p-0",
              // The work page fills it edge to edge, so its terminal gets the most room, and scrolls inside itself.
              showingWork ? "overflow-hidden" : "overflow-y-auto px-4 pt-4 pb-20 md:px-8 md:pt-6",
            )}
          >
            <div className="contents print:hidden">
              <InstallBanner />
            </div>
            <ErrorBoundary label="this view" resetKey={route.page === "workspace" ? selected?.id : route.page}>
              {route.page === "agents" ? (
                <AgentStatus
                  selectedTask={route.task}
                  onSelectTask={(task) => navigate({ page: "agents", task })}
                  onOpenLane={showLane}
                  onOpenChat={() => setChatOpen(true)}
                  onShowTimeline={showTimeline}
                  onShowLiveScreens={() => openPage({ page: "work", lane: null })}
                />
              ) : route.page === "work" ? (
                <WorkScreen
                  laneKey={route.lane}
                  onSelectLane={(lane) => navigate({ page: "work", lane })}
                  onOpenTask={showTask}
                  onShowAgents={showAgents}
                />
              ) : reviewing ? (
                <Suspense fallback={<p className="text-sm text-muted-foreground">{m.app.loadingReview}</p>}>
                  <Review onShowTask={showTask} />
                </Suspense>
              ) : route.page === "all" && workspaces.data?.length ? (
                <TaskList
                  key="all"
                  workspace={null}
                  view={route.view}
                  onViewChange={(view) => navigate({ page: "all", view, task: null })}
                  selectedTask={route.task}
                  onSelectTask={(task) => navigate({ ...route, task })}
                  timelineScale={timelineScale}
                  onTimelineScaleChange={setTimelineScale}
                  shownTask={shownTask}
                  onTaskShown={() => setShownTask(null)}
                />
              ) : selected ? (
                <TaskList
                  key={selected.id}
                  workspace={selected}
                  selectedTask={route.page === "workspace" ? route.task : null}
                  onSelectTask={(task) => navigate({ page: "workspace", workspace: selected.id, task })}
                  timelineScale={timelineScale}
                  onTimelineScaleChange={setTimelineScale}
                  draft={drafts.get(selected.id)}
                  onDraftChange={(draft) => setDraft(selected.id, draft)}
                />
              ) : (
                <>
                  {workspaces.isPending && !serverDown && (
                    <p role="status" className="text-sm text-muted-foreground">
                      {m.app.workspace.loading}
                    </p>
                  )}
                  {/* A failed load, or a first one the server does not answer, is explained with a retry in the sidebar's
                      workspace list and in the main view too, so the main view is never left blank (a phone's sidebar is a
                      closed drawer); it stays mounted while the workspaces load: mounted after a failure, its query would
                      load them again, in a loop. */}
                  <WorkspaceLoadError />
                  {workspaces.isSuccess && (
                    <EmptyState
                      icon={<FolderPlus />}
                      title={m.app.workspace.firstTitle}
                      hint={m.app.workspace.firstHint}
                      action={
                        <Button
                          ref={addFirstButton}
                          variant="primary"
                          label={m.app.workspace.add}
                          icon={<Plus />}
                          aria-haspopup="dialog"
                          onClick={() => setAddingFirst(true)}
                        />
                      }
                    />
                  )}
                </>
              )}
            </ErrorBoundary>
            {loneLane !== null && (
              <Suspense fallback={null}>
                <TaskDetailsSheet title={m.details.sheet.laneTitle} full onClose={() => setLoneLane(null)}>
                  <LoneLane key={loneLane} laneKey={loneLane} closed={loneLaneClosed} />
                </TaskDetailsSheet>
              </Suspense>
            )}
          </main>
        </div>
        <SettingsDialog
          open={settingsOpen}
          openAt={settingsAt}
          onClose={() => setSettingsOpen(false)}
          onOpenChat={() => {
            // Dori reads the owner's messages in the default room.
            setSettingsOpen(false);
            setChatTarget({ channel: firstChannel, thread: null });
            setChatOpen(true);
          }}
          returnFocus={() => (settingsFromDrawer.current ? openMenuButton.current : settingsButton.current)}
        />
        {addingFirst && (
          <NewWorkspaceDialog
            onCreated={(workspace) => {
              setAddingFirst(false);
              openPage({ page: "workspace", workspace: workspace.id, task: null });
            }}
            onClose={() => {
              setAddingFirst(false);
              addFirstButton.current?.focus();
            }}
          />
        )}
        {/* The chat stays open in its place behind Settings' backdrop, and is there as it was once they close. */}
        {/* The drawer is a modal on a phone: its floating chat and sticky-note buttons give way while it is open, kept mounted. */}
        <div className={menuOpen ? "hidden" : "contents"}>
          {(doriConnected !== false || chatOpen) && (
            <ErrorBoundary label="the chat">
              <Chat
                open={chatOpen}
                onOpenChange={setChatOpen}
                target={chatTarget}
                onTargetShown={() => setChatTarget(null)}
                onShowTask={(id) => {
                  // A phone has no room for both, so the chat gives way to the task's details.
                  if (narrow) setChatOpen(false);
                  showTask(id);
                }}
              />
            </ErrorBoundary>
          )}
          {doriConnected !== false && (
            <ErrorBoundary label="the sticky notes">
              <StickyNotes
                open={stickyOpen}
                onOpenChange={setStickyOpen}
                chatOpen={chatOpen}
                onShowThread={showThread}
                onShowTask={(id) => {
                  if (narrow) setStickyOpen(false);
                  showTask(id);
                }}
              />
            </ErrorBoundary>
          )}
        </div>
        {paletteOpen && <CommandPalette commands={paletteCommands()} onClose={() => setPaletteOpen(false)} />}
        {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
        <ExitOnBack />
      </div>
    </MentionInChat></ShowMessageInChat></ShowThread>
  );
}
