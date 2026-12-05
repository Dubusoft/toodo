import { lazy, Suspense, useEffect, useRef, useState } from "react";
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
  SquareTerminal,
  Sun,
  SunMoon,
  X,
} from "lucide-react";
import { AccountMenu } from "@/components/account-menu";
import { AgentStatus } from "@/components/agent-status";
import { Chat, type ChatOpening } from "@/components/chat-panel";
import { MentionInChannel } from "@/components/chat/conversation";
import { CommandPalette, ShortcutsDialog, type PaletteCommand } from "@/components/command-palette";
import { ResizeHandle } from "@/components/resize-handle";
import { useDoriConnected } from "@/components/dori-config-panel";
import { DoriConnectGuide } from "@/components/dori-connect-guide";
import { useDoriFloatEnabled } from "@/components/dori-float";
import { ErrorBoundary } from "@/components/error-boundary";
import { ExitOnBack } from "@/components/exit-on-back";
import { InstallBanner } from "@/components/install-banner";
import { LoneLane } from "@/components/lane-view";
import { NeedsAttention } from "@/components/needs-attention";
import { usePushPromptAfterSignIn } from "@/components/notifications-panel";
import { TaskList, loadTaskGraph, type TaskDraft, type ShownTask } from "@/components/task-list";
import { EmptyState, useServerDown } from "@/components/task-common";
import { SettingsDialog, type SettingsSection } from "@/components/settings-dialog";
import { StickyNotes } from "@/components/sticky-notes";
import { Button, IconButton } from "@/components/button";
import { NewWorkspaceDialog, WorkspaceList, WorkspaceLoadError } from "@/components/workspace-list";
import { WorkScreen } from "@/components/work-screen";
import type { ChatChannelId, ChatThread, Task, TaskId, WorkspaceId } from "@/lib/bindings";
import type { SupervisorLane } from "@/lib/supervisor-status";
import { useCloseOnBack } from "@/lib/close-on-back";
import { keepFocusIn } from "@/lib/focus-trap";
import { useLocaleFromSettings, useMessages } from "@/lib/i18n";
import appIcon from "@/web/pwa/icon.svg";
import { queryKeys, useChatThreads, useServerEvents, useTasks, useWorkspaces } from "@/lib/queries";
import { useNarrow } from "@/lib/narrow";
import { useRoute, type Route } from "@/lib/route";
import { isPaletteKey, singleKeyShortcut } from "@/lib/shortcuts";
import { awaitsAnswer } from "@/lib/task-chats";
import { toneChip } from "@/lib/status-styles";
import { setThemePreference } from "@/lib/theme";
import type { TimelineScale } from "@/lib/task-graph";
import { cn } from "@/lib/utils";
import { platform } from "@/platform";
import { chatTargetAt, listenForNativeOpen, listenForOpenChat, listenForOpenTask } from "@/web/push";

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
  // A phone opened at the bare address starts on the agents page.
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
  // A clicked notification opens its task, as does a task shown in the floating Dori window.
  useEffect(() => listenForOpenTask(showTask), []);
  useEffect(() => platform.doriFloat?.onOpenTask((id) => showTask(id as TaskId)), []);
  // A lane from the navigation opens its task's details, beside which a working lane shows itself,
  // or the lane alone without a task.
  const [loneLane, setLoneLane] = useState<string | null>(null);
  useCloseOnBack(loneLane !== null, () => setLoneLane(null));
  const showLoneLane = (key: string) => {
    if ("task" in route && route.task !== null) navigate({ ...route, task: null });
    setLoneLane(key);
    setMenuOpen(false);
  };
  const showLane = (lane: SupervisorLane) => {
    if (lane.task === null) {
      showLoneLane(lane.key);
    } else {
      setLoneLane(null);
      showTask(lane.task as TaskId);
    }
  };
  const routeTask = "task" in route ? route.task : null;
  // A task shown closes a lone lane.
  useEffect(() => {
    if (routeTask !== null) setLoneLane(null);
  }, [routeTask]);
  // The chat opens from its button, from a clicked chat notification, from a decision under Needs
  // attention, or at an address with `?chat`; the place named is shown until the chat takes it.
  const [chatOpen, setChatOpenState] = useState(() => new URLSearchParams(location.search).has("chat"));
  // The sticky notes board opens over the same corner, so opening one closes the other.
  const [stickyOpen, setStickyOpenState] = useState(false);
  // On the desktop the chat may float on the screen in a window of its own, unless the server has no Dori, which
  // that window does not show; whatever opens the chat here then opens it there.
  const floating = useDoriFloatEnabled() === true && doriConnected !== false;
  const setChatOpen = (open: boolean) => {
    setChatOpenState(open);
    if (open && !floating) setStickyOpenState(false);
  };
  const setStickyOpen = (open: boolean) => {
    setStickyOpenState(open);
    if (open) setChatOpenState(false);
  };
  const serverDown = useServerDown();
  const [chatTarget, setChatTarget] = useState<ChatOpening | null>(() => chatTargetAt(location.search));
  useEffect(() => {
    if (!floating || !chatOpen) return;
    platform.doriFloat
      ?.openChat(chatTarget)
      .catch((error: unknown) => console.error("Toodo: could not open the floating chat", error));
    setChatOpenState(false);
    setChatTarget(null);
  }, [floating, chatOpen, chatTarget]);
  // The phone header's Needs answer opens the one thread waiting on an answer, or the chat's list of them.
  const queryClient = useQueryClient();
  const { data: waiting = 0 } = useChatThreads({}, waitingCount);
  const showWaiting = () => {
    const threads = queryClient.getQueryData<ChatThread[]>(queryKeys.chatThreads({}))?.filter(awaitsAnswer);
    setChatTarget(threads?.length === 1 ? { channel: threads[0].channelId, thread: threads[0].id } : { list: true });
    setChatOpen(true);
  };
  // A finished task's thread in its details follows the task up in the channel, as in the chat.
  const mentionInChannel = (id: TaskId, channel: ChatChannelId) => {
    setChatTarget({ mention: id, channel });
    setChatOpen(true);
  };
  useEffect(
    () =>
      listenForOpenChat((target) => {
        if (target !== null) setChatTarget(target);
        setChatOpen(true);
      }),
    [],
  );
  // A tapped notification of the mobile app opens its chat place or its task, also the one that launched the app.
  useEffect(
    () =>
      listenForNativeOpen({
        openChat: (target) => {
          if (target !== null) setChatTarget(target);
          setChatOpen(true);
        },
        openTask: showTask,
      }),
    [],
  );
  // The first workspace can be added from the empty main view too, on the server itself.
  const [addingFirst, setAddingFirst] = useState(false);
  const addFirstButton = useRef<HTMLButtonElement>(null);
  const showingAll = route.page === "all";
  const showingAgents = route.page === "agents";
  const showingWork = route.page === "work";
  const selected =
    workspaces.data?.find((workspace) => workspace.id === selectedId) ?? workspaces.data?.[0];
  const showTimeline = () => openPage({ page: "all", view: "timeline", task: null });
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
      { id: "work", label: m.app.palette.work, icon: <SquareTerminal />, run: () => openPage({ page: "work", lane: null }) },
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
    <MentionInChannel value={mentionInChannel}>
      <div className="flex h-dvh bg-background text-foreground print:block print:h-auto">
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
                onOpenChat={(target) => {
                  setMenuOpen(false);
                  setChatTarget(target);
                  setChatOpen(true);
                }}
              />
            </ErrorBoundary>
            <nav className="flex flex-col gap-0.5">
              <Button
                variant={showingAgents ? "secondary" : "ghost"}
                className="justify-start max-md:min-h-11"
                label={m.app.agentStatus}
                icon={<Bot />}
                aria-pressed={showingAgents}
                onClick={() => openPage({ page: "agents", task: null })}
              />
              <Button
                variant={showingWork ? "secondary" : "ghost"}
                className="justify-start max-md:min-h-11"
                label={m.app.work.title}
                icon={<SquareTerminal />}
                aria-pressed={showingWork}
                onClick={() => openPage({ page: "work", lane: null })}
              />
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
                onShowLane={showLane}
                onSetUpDori={doriConnected === false ? () => openSettings("dori-setup") : undefined}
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
                  onOpenLane={showLoneLane}
                  onOpenChat={() => setChatOpen(true)}
                  onShowTimeline={showTimeline}
                  onSetUpDori={() => openSettings("dori-setup")}
                />
              ) : route.page === "work" ? (
                <WorkScreen
                  laneKey={route.lane}
                  onSelectLane={(lane) => navigate({ page: "work", lane })}
                  onOpenTask={showTask}
                  onSetUpDori={() => openSettings("dori-setup")}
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
                      workspace list; a phone's sidebar is a closed drawer, so the main view explains it there too. It stays
                      mounted while the workspaces load: mounted after a failure, its query would load them again, in a loop. */}
                  <div className="md:hidden">
                    <WorkspaceLoadError />
                  </div>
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
                  <LoneLane key={loneLane} laneKey={loneLane} />
                </TaskDetailsSheet>
              </Suspense>
            )}
          </main>
        </div>
        <SettingsDialog
          open={settingsOpen}
          openAt={settingsAt}
          onClose={() => setSettingsOpen(false)}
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
        {/* It would float over the phone's drawer, which is modal, so it leaves while the drawer is open. */}
        {!settingsOpen && !menuOpen && doriConnected === false && !chatOpen && (
          <DoriConnectGuide onOpenSettings={() => openSettings("dori-setup")} />
        )}
        {/* The chat stays open in its place behind Settings' backdrop, and is there as it was once they close. */}
        {!floating && (doriConnected !== false || chatOpen) && (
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
              onShowThread={(thread) => {
                setChatTarget({ channel: thread.channelId, thread: thread.id });
                setChatOpen(true);
              }}
              onShowTask={(id) => {
                if (narrow) setStickyOpen(false);
                showTask(id);
              }}
            />
          </ErrorBoundary>
        )}
        {paletteOpen && <CommandPalette commands={paletteCommands()} onClose={() => setPaletteOpen(false)} />}
        {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
        <ExitOnBack />
      </div>
    </MentionInChannel>
  );
}
