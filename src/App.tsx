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
import { Chat, ChatButton, type ChatOpening } from "@/components/chat-panel";
import { firstChannel } from "@/components/chat/storage";
import { OpenThreadInChat, ShowMessageInChat, ShowTask, ShowThread } from "@/components/chat/conversation";
import { CommandPalette, ShortcutsDialog, type PaletteCommand } from "@/components/command-palette";
import { ResizeHandle } from "@/components/resize-handle";
import { useDoriConnected } from "@/components/dori-config-panel";
import { ErrorBoundary } from "@/components/error-boundary";
import { ExitOnBack } from "@/components/exit-on-back";
import { InstallBanner } from "@/components/install-banner";
import { ServerCompatBanner } from "@/components/server-compat-banner";
import { showTaskWork } from "@/components/task-with-lane";
import { NeedsAttention } from "@/components/needs-attention";
import { usePushPromptAfterSignIn } from "@/components/notifications-panel";
import { TaskList, loadTaskGraph, type TaskDraft, type ShownTask } from "@/components/task-list";
import { EmptyState, useServerDown } from "@/components/task-common";
import { SettingsDialog, type SettingsSection } from "@/components/settings-dialog";
import { StickyNotes, StickyNotesButton } from "@/components/sticky-notes";
import { Button, IconButton } from "@/components/button";
import type { Viewing } from "@/components/machine-tree";
import { NewWorkspaceDialog, WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import { commands, type ChatMessageId, type ChatThread, type Task, type TaskId, type WorkspaceId } from "@/lib/bindings";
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
import { awaitsAnswer, laneOfThread } from "@/lib/task-chats";
import { openLanes, useSupervisorStatus } from "@/web/supervisor-status";
import type { MessageRef } from "@/lib/task-links";
import { toneChip } from "@/lib/status-styles";
import { setThemePreference } from "@/lib/theme";
import type { TimelineScale } from "@/lib/task-graph";
import type { ReviewView } from "@/components/review";
import { cn } from "@/lib/utils";
import { listenForLaneScreen } from "@/lib/lane-screen";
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
  // Without Dori the chat and the sticky notes leave, as nobody would answer them, and Add machine opens how to set
  // Dori up; a decision, a notification, or `?chat` still opens the chat.
  const doriConnected = useDoriConnected();
  // The Agents page shows Dori's agents: without Dori, an old link or a phone's first screen moves
  // to the timeline in that entry's place, so back never returns to it.
  const agentsRoute = route.page === "agents";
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
  // Opening a task from the review leaves the page, which unmounts it; keeping its period, filters, and open saved
  // review here lets it come back as the owner left it.
  const [reviewView, setReviewView] = useState<ReviewView | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<WorkspaceId, TaskDraft>>(new Map());
  const setDraft = (id: WorkspaceId, draft: TaskDraft) => setDrafts((current) => new Map(current).set(id, draft));
  const showTask = (id: TaskId) => {
    openPage({ page: "all", view: "timeline", task: id });
    setShownTask({ id });
  };
  // A clicked notification opens its task.
  useEffect(() => listenForOpenTask(showTask), []);
  // A lane from the navigation shows on the Agents page's lane screen, in its list's place, as a card there opens it,
  // whether it is open or closed and whether it works on a task or not.
  const showLane = (lane: SupervisorLane) => openPage({ page: "agents", lane: lane.key, task: null });
  // A task's details ask for its lane on the Agents page's lane screen (Open work, a Start from this app, a request to
  // show its thread): the page shows it in place of its list. The listener is registered once, so it reads the latest
  // `openPage`, whose navigation depends on the route and the window's width.
  const openPageNow = useRef(openPage);
  openPageNow.current = openPage;
  useEffect(
    () => listenForLaneScreen((request) => openPageNow.current({ page: "agents", lane: request.laneKey, task: null })),
    [],
  );
  const routeTask = "task" in route ? route.task : null;
  // What the navigation highlights: the lane the Agents page's address names, else the lane of the task whose details
  // are open.
  const viewedLane = route.page === "agents" ? route.lane : null;
  const viewing: Viewing | null = viewedLane !== null ? { lane: viewedLane } : routeTask !== null ? { task: routeTask } : null;
  // The chat opens from its button, from a clicked chat notification, from a decision under Needs
  // attention, or at an address with `?chat`; the place named is shown until the chat takes it. A thread an
  // address names opens where it is shown instead (`openChatTarget`, below), which may be a task's lane.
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
  // The chat and its button are there while Dori is connected or not yet known, and while the chat is open; the sticky
  // notes and theirs, which only Dori reads, while Dori is connected or not yet known.
  const hasChat = doriConnected !== false || chatOpen;
  const hasStickyNotes = doriConnected !== false;
  // Each button takes the focus back when its panel closes itself.
  const chatButton = useRef<HTMLButtonElement>(null);
  const stickyButton = useRef<HTMLButtonElement>(null);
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
  // Task details resolve the lane before falling back to chat. On phones the chat gives way to a lane.
  const openTaskWork = (task: TaskId, message: ChatMessageId | null) => {
    if (narrowNow.current) setChatOpen(false);
    showTask(task);
    showTaskWork(task, message);
  };
  const openThreadInChat = (thread: ChatThread, message: ChatMessageId | null) =>
    openChat({ channel: thread.channelId, thread: thread.id, message });
  // A waiting task thread opens the task's open lane directly; the status is not followed with `watch`, as the
  // navigation's does not, so it adds no stream of its own.
  const { snapshot: doriStatus } = useSupervisorStatus(true, { watch: false });
  const showThread = (thread: ChatThread, message: ChatMessageId | null = null) => {
    const lane = doriStatus === null ? undefined : laneOfThread(thread, openLanes(doriStatus));
    if (lane !== undefined) {
      if (narrowNow.current) setChatOpen(false);
      showLane(lane);
    } else if (thread.taskId !== null) openTaskWork(thread.taskId, message);
    else openThreadInChat(thread, message);
  };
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
      openTaskWork(target.task, target.message ?? null);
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
          if (thread !== undefined && thread.taskId !== null) openTaskWork(thread.taskId, target.message ?? null);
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
  const selected =
    workspaces.data?.find((workspace) => workspace.id === selectedId) ?? workspaces.data?.[0];
  const showTimeline = () => openPage({ page: "all", view: "timeline", task: null });
  const showAgents = () => openPage({ page: "agents", lane: null, task: null });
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

  // A task link in the chat or in a thread shown beside a task opens the task. A phone has no room for both, so the
  // chat gives way to the task's details.
  const showTaskFromLink = (id: TaskId) => {
    if (narrow) setChatOpen(false);
    showTask(id);
  };

  return (
    <ShowThread value={showThread}><ShowMessageInChat value={showMessage}><OpenThreadInChat value={openThreadInChat}>
    <ShowTask value={showTaskFromLink}>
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
            // The title and the foot (the account row, and from `md` up the chat and the sticky notes above it) stay
            // put and only the list between them scrolls; a short window scrolls it all.
            "flex min-h-0 w-(--sidebar-width) shrink-0 flex-col gap-4 overflow-hidden border-r md:relative bg-sidebar p-3 text-sidebar-foreground short:overflow-y-auto print:hidden",
            "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-lg",
            // A phone's drawer is up to 20rem wide, more than the sidebar's default, so a long machine name has room
            // beside its row's buttons (`machine-tree.tsx`); 4.5rem of the backdrop stays beside it to tap it closed.
            "max-md:w-[min(20rem,calc(100vw-4.5rem))]",
            // Fixed over the screen's edge, outside the root's padding, the drawer keeps clear of the status bar, the home
            // indicator and the notch itself.
            "max-md:pt-[calc(0.75rem+env(safe-area-inset-top))] max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))] max-md:pl-[calc(0.75rem+env(safe-area-inset-left))]",
            !menuOpen && "max-md:hidden",
            // The offline banner floats over the drawer's foot, above the home indicator, so the account row sits
            // above both.
            serverDown && "max-md:pb-[calc(10rem+env(safe-area-inset-bottom))]",
          )}
        >
          {/* Its range is the clamp of `--sidebar-width` in `src/index.css`, 12rem to 28rem. */}
          <ResizeHandle label={m.app.resizeSidebar} width="sidebar-width" anchor="left" min={192} max={448} />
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
          {/* From `md` up Dori's chat and the sticky notes open from the sidebar's foot, just above the account row;
              on a phone they are icons in the header instead. */}
          <div className="mt-auto flex shrink-0 flex-col gap-0.5">
            {!narrow && hasChat && (
              <ErrorBoundary label="the chat">
                <ChatButton ref={chatButton} placement="sidebar" open={chatOpen} onOpenChange={setChatOpen} />
              </ErrorBoundary>
            )}
            {!narrow && hasStickyNotes && (
              <ErrorBoundary label="the sticky notes">
                <StickyNotesButton
                  ref={stickyButton}
                  placement="sidebar"
                  open={stickyOpen}
                  onOpenChange={setStickyOpen}
                />
              </ErrorBoundary>
            )}
            <ErrorBoundary label="the account menu">
              <AccountMenu onOpenSettings={showSettings} triggerRef={settingsButton} />
            </ErrorBoundary>
          </div>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col" inert={menuOpen || settingsOpen}>
          <header className="@container flex items-center gap-2 border-b px-2 py-1.5 md:hidden print:hidden">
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
            <div className="ml-auto flex min-w-0 items-center gap-1">
              {waiting > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="min-h-11"
                  label={m.app.agents.needsAnswerButton(waiting)}
                  icon={<MessageCircleQuestion />}
                  onClick={showWaiting}
                >
                  {/* A narrow phone shows the count alone, so Dori's chat and the sticky notes fit beside it. */}
                  <span className="@max-sm:hidden">{m.app.agents.needsAnswer}</span>
                  <span
                    className={cn("ml-1.5 rounded-full px-1.5 text-xs tabular-nums @max-sm:ml-0", toneChip.attention)}
                  >
                    {waiting}
                  </span>
                </Button>
              )}
              {narrow && hasChat && (
                <ErrorBoundary label="the chat">
                  <ChatButton ref={chatButton} placement="header" open={chatOpen} onOpenChange={setChatOpen} />
                </ErrorBoundary>
              )}
              {narrow && hasStickyNotes && (
                <ErrorBoundary label="the sticky notes">
                  <StickyNotesButton
                    ref={stickyButton}
                    placement="header"
                    open={stickyOpen}
                    onOpenChange={setStickyOpen}
                  />
                </ErrorBoundary>
              )}
            </div>
          </header>
          {/* The update offer's Later passes the focus to the page itself (`tabIndex`), which shows no ring. */}
          <main
            tabIndex={-1}
            className={cn(
              "relative flex min-w-0 flex-1 flex-col outline-none print:block print:overflow-visible print:p-0",
              // The Agents page fills it edge to edge, so the lane beside its list gets the most room, and its list and
              // lane scroll inside themselves.
              agentsRoute ? "overflow-hidden" : "overflow-y-auto px-4 pt-4 pb-4 md:px-8 md:pt-6 md:pb-6",
              // The offline banner floats over the page's foot (`offline-screen.tsx`), so the page keeps the room
              // to scroll its end out from under it, at every width.
              serverDown && "pb-40 md:pb-40",
            )}
          >
            <div className="contents print:hidden">
              <ServerCompatBanner />
              <InstallBanner />
            </div>
            {/* Another lane shown on the Agents page clears what failed there, as moving to another view does. */}
            <ErrorBoundary
              label="this view"
              resetKey={route.page === "workspace" ? selected?.id : route.page === "agents" ? `agents:${route.lane}` : route.page}
            >
              {route.page === "agents" ? (
                <AgentStatus
                  laneKey={route.lane}
                  onSelectLane={(lane) => navigate({ page: "agents", lane, task: null })}
                  selectedTask={route.task}
                  onSelectTask={(task) => navigate({ ...route, task })}
                  onOpenTask={showTask}
                  onOpenChat={() => setChatOpen(true)}
                  onShowTimeline={showTimeline}
                />
              ) : reviewing ? (
                <Suspense fallback={<p className="text-sm text-muted-foreground">{m.app.loadingReview}</p>}>
                  <Review onShowTask={showTask} view={reviewView} onViewChange={setReviewView} />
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
                          className="max-md:min-h-11"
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
        {/* The drawer is a modal on a phone: the chat and the sticky notes board give way while it is open, kept
            mounted, so one a notification opens meanwhile shows once the drawer closes. */}
        <div className={menuOpen ? "hidden" : "contents"}>
          {hasChat && (
            <ErrorBoundary label="the chat">
              <Chat
                open={chatOpen}
                onOpenChange={setChatOpen}
                returnFocus={() => chatButton.current}
                target={chatTarget}
                onTargetShown={() => setChatTarget(null)}
                onShowTask={showTaskFromLink}
              />
            </ErrorBoundary>
          )}
          {hasStickyNotes && (
            <ErrorBoundary label="the sticky notes">
              <StickyNotes
                open={stickyOpen}
                onOpenChange={setStickyOpen}
                returnFocus={() => stickyButton.current}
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
    </ShowTask></OpenThreadInChat></ShowMessageInChat></ShowThread>
  );
}
