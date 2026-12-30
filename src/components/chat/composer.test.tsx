import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { suggestedTasks } from "@/components/task-suggestions";
import { uploadChatAttachment } from "@/lib/queries";
import { message, mocked, renderChat, serve, setupChatTests, task } from "@/components/chat/test-fixtures";

vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  uploadChatAttachment: vi.fn(),
}));

vi.mock("@/web/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/web/session")>()),
  apiRequest: vi.fn(async (path: string) => new Response(path)),
}));

vi.mock("@/lib/bindings", () => ({
  commands: {
    listChat: vi.fn(),
    sendChatMessage: vi.fn(),
    chooseChatAction: vi.fn(),
    searchChat: vi.fn(),
    markChatRead: vi.fn(),
    listChatChannels: vi.fn(),
    reorderChatChannels: vi.fn(),
    listChatThreads: vi.fn(),
    createChatChannel: vi.fn(),
    updateChatChannel: vi.fn(),
    deleteChatChannel: vi.fn(),
    deleteChatMessage: vi.fn(),
    createChatThread: vi.fn(),
    listTasks: vi.fn(),
  },
  events: { chatTyping: { listen: vi.fn() }, chatActivity: { listen: vi.fn() } },
}));

setupChatTests();

/** A stand-in for the browser's speech recognition that the test feeds results to. */
class FakeRecognition {
  static started: FakeRecognition[] = [];
  lang = "";
  continuous = false;
  interimResults = false;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onresult: ((event: unknown) => void) | null = null;
  start() {
    FakeRecognition.started.push(this);
    this.onstart?.();
  }
  stop() {
    this.onend?.();
  }
  abort() {
    this.onend?.();
  }
  say(transcript: string, isFinal: boolean) {
    this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] });
  }
}

describe("voice input", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "mediaDevices");
    FakeRecognition.started = [];
  });

  it("shows no microphone where the browser has no speech recognition", async () => {
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice input settings" })).not.toBeInTheDocument();
  });

  it("turns automatic sending off and on from the settings popover", async () => {
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Voice input settings" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Send voice messages automatically" });
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(localStorage.getItem("toodo-voice-auto-send")).toBe("off");
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(localStorage.getItem("toodo-voice-auto-send")).toBeNull();
  });

  it("writes each phrase the person says after the draft, in the browser's language", async () => {
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    const recognition = FakeRecognition.started[0];
    expect(recognition.lang).toBe(navigator.language);
    act(() => recognition.say("call the bank", false));
    expect(await screen.findByText("call the bank")).toBeInTheDocument();
    act(() => recognition.say("call the bank", true));
    await waitFor(() => expect(input).toHaveTextContent("call the bank"));

    // The microphone stays while it listens, so the draft does not turn it into the send button.
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();
    act(() => recognition.say("tomorrow", true));
    await waitFor(() => expect(input).toHaveTextContent("call the bank tomorrow"));
  });

  it("puts the send button in the microphone's place while there is a draft", async () => {
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();

    fireEvent.input(input, { target: { textContent: "Hi" } });
    expect(await screen.findByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Voice input" })).not.toBeInTheDocument();

    fireEvent.input(input, { target: { textContent: "" } });
    expect(await screen.findByRole("button", { name: "Voice input" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("leaves the microphone to speech recognition while it listens", async () => {
    // On Android the microphone serves one capture at a time: a second one leaves recognition deaf.
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    await screen.findByRole("combobox");

    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(FakeRecognition.started).toHaveLength(1);
    expect(await screen.findByText("Listening...")).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  describe("auto-send", () => {
    /** Opens the chat, starts dictation, and lets the test drive time from then on. */
    async function dictate() {
      vi.stubGlobal("webkitSpeechRecognition", FakeRecognition);
      mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "sent") });
      serve([]);
      renderChat();
      fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
      const input = await screen.findByRole("combobox");
      vi.useFakeTimers();
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      return { input, recognition: FakeRecognition.started[0] };
    }
    const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const sentBodies = () => mocked.sendChatMessage.mock.calls.map((call) => call[1]);

    afterEach(() => vi.useRealTimers());

    it("sends what was said once the person stays silent, after a countdown it shows", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));

      await elapse(1499);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      await elapse(1);
      expect(screen.getByText("Sending in 2s...")).toBeInTheDocument();
      await elapse(1000);
      expect(screen.getByText("Sending in 1s...")).toBeInTheDocument();
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      await elapse(1000);
      expect(sentBodies()).toEqual(["call the bank"]);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    });

    it("waits again when the person goes on speaking after a pause or during the countdown", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(1000);
      act(() => recognition.say("tomorrow", false));
      await elapse(3000);
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

      act(() => recognition.say("tomorrow", true));
      await elapse(1500);
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      act(() => recognition.say("at", false));
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      await elapse(3000);
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();

      act(() => recognition.say("at nine", true));
      await elapse(3500);
      expect(sentBodies()).toEqual(["call the bank tomorrow at nine"]);
    });

    it("counts down at once when the browser stops listening by itself", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      act(() => recognition.onend?.());
      expect(screen.getByText("Sending in 2s...")).toBeInTheDocument();
      await elapse(2000);
      expect(sentBodies()).toEqual(["call the bank"]);
    });

    it("keeps the draft unsent for editing when the countdown is cancelled", async () => {
      const { input, recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(1500);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await elapse(10000);

      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      expect(input).toHaveTextContent("call the bank");
      // Listening stopped, so the send button is back for when the person is done editing.
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    });

    it("never sends after the microphone is stopped by hand", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(500);
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      await elapse(10000);
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
    });

    it("never sends after the chat is closed while it listens", async () => {
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      cleanup();
      await elapse(10_000);
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
    });

    it("leaves sending to the send button when it is turned off", async () => {
      localStorage.setItem("toodo-voice-auto-send", "off");
      const { recognition } = await dictate();
      act(() => recognition.say("call the bank", true));
      await elapse(10000);

      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      expect(mocked.sendChatMessage).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await elapse(0);
      expect(sentBodies()).toEqual(["call the bank"]);
    });
  });
});

describe("suggested tasks", () => {
  const titled = (id: number, title: string) => ({ ...task(id, "planned"), title });
  const tasks = [titled(7, "Fix login"), titled(17, "Tune search"), titled(170, "Fix search"), titled(171, "Docs"), titled(1700, "Ship")];
  const ids = (query: string) => suggestedTasks(tasks, query).map((suggested) => suggested.id);

  it("list the latest tasks, newest first, for a bare #", () => {
    expect(ids("")).toEqual([1700, 171, 170, 17, 7]);
    const many = Array.from({ length: 12 }, (_, index) => titled(index + 1, `Task ${index + 1}`));
    expect(suggestedTasks(many, "").map((suggested) => suggested.id)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });

  it("match digits against the start of the number, the exact number first, then newest first", () => {
    expect(ids("17")).toEqual([17, 1700, 171, 170]);
    expect(ids("170")).toEqual([170, 1700]);
    expect(ids("9")).toEqual([]);
  });

  it("match other text against the title, ignoring case", () => {
    expect(ids("fix")).toEqual([170, 7]);
  });
});

describe("Chat", () => {
  it("attaches a pasted screenshot under the time it was pasted and sends it with the message", async () => {
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "") });
    vi.mocked(uploadChatAttachment).mockImplementation(async (file) => ({
      id: 41,
      name: file.name,
      contentType: file.type,
      size: file.size,
    }) as Awaited<ReturnType<typeof uploadChatAttachment>>);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    const screenshot = new File(["png"], "image.png", { type: "image/png" });
    fireEvent.paste(input, { clipboardData: { files: [screenshot], getData: () => "" } });

    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    const uploaded = vi.mocked(uploadChatAttachment).mock.calls[0][0];
    expect(uploaded.name).toMatch(/^Pasted \d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.png$/);
    expect(uploaded.type).toBe("image/png");
    expect(within(screen.getByRole("list", { name: "Files to send" })).getByRole("img", { name: uploaded.name })).toBeInTheDocument();
    expect(input.textContent).toBe("");

    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][3]).toEqual([41]);
  });

  it("sends a message with a file on a page that is not a secure context", async () => {
    // A server reached over plain HTTP on a private network: no `crypto.randomUUID` and no `crypto.subtle`.
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    onTestFinished(() => void vi.unstubAllGlobals());
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(2, "user", "Here") });
    vi.mocked(uploadChatAttachment).mockResolvedValue({ id: 41, name: "notes.txt", contentType: "text/plain", size: 5 } as Awaited<
      ReturnType<typeof uploadChatAttachment>
    >);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })], getData: () => "" } });
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    fireEvent.input(input, { target: { textContent: "Here" } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    const [, body, clientId, attachments] = mocked.sendChatMessage.mock.calls[0];
    expect(body).toBe("Here");
    expect(clientId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(attachments).toEqual([41]);
  });

  it("attaches the same pasted image once and a different one beside it", async () => {
    serve([]);
    vi.mocked(uploadChatAttachment).mockImplementation(async (file) => ({
      id: 41,
      name: file.name,
      contentType: file.type,
      size: file.size,
    }) as Awaited<ReturnType<typeof uploadChatAttachment>>);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [new File(["png"], "image.png", { type: "image/png" })], getData: () => "" } });
    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledOnce());
    // The files of one paste are read in order, so the other image's upload follows the decision on the copy.
    const again = new File(["png"], "image.png", { type: "image/png" });
    const other = new File(["jpg"], "diagram.jpg", { type: "image/jpeg" });
    fireEvent.paste(input, { clipboardData: { files: [again, other], getData: () => "" } });

    await waitFor(() => expect(uploadChatAttachment).toHaveBeenCalledTimes(2));
    expect(vi.mocked(uploadChatAttachment).mock.calls[1][0].name).toBe("diagram.jpg");
    expect(within(screen.getByRole("list", { name: "Files to send" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("pastes text as text without uploading anything", async () => {
    serve([]);
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");

    fireEvent.paste(input, { clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? "안녕 there" : "") } });

    await waitFor(() => expect(input.textContent).toBe("안녕 there"));
    expect(uploadChatAttachment).not.toHaveBeenCalled();
    expect(screen.queryByRole("list", { name: "Files to send" })).not.toBeInTheDocument();
  });

  it("starts a new line on Enter from a touch keyboard and leaves sending to the send button", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
    onTestFinished(() => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "execCommand");
    });
    serve([]);
    mocked.sendChatMessage.mockResolvedValue({ status: "ok", data: message(1, "user", "Line one") });
    renderChat();
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    const input = await screen.findByRole("combobox");
    expect(input).toHaveAttribute("enterkeyhint", "enter");

    fireEvent.input(input, { target: { textContent: "Line one" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(execCommand).toHaveBeenCalledWith("insertLineBreak");
    expect(mocked.sendChatMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(mocked.sendChatMessage).toHaveBeenCalledOnce());
    expect(mocked.sendChatMessage.mock.calls[0][1]).toBe("Line one");
  });
});
