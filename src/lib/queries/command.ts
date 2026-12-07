import type { CommandError } from "@/lib/bindings";
import { commandErrorMessage, LocalizedError } from "@/lib/error-messages";

type CommandResult<T> = { status: "ok"; data: T } | { status: "error"; error: CommandError };

export class CommandFailure extends LocalizedError {
  readonly kind: CommandError["kind"];
  readonly code: CommandError["code"];

  constructor(error: CommandError) {
    super((m) => commandErrorMessage(error, m));
    this.name = "CommandFailure";
    this.kind = error.kind;
    this.code = error.code;
  }
}

export async function unwrap<T>(result: Promise<CommandResult<T>>): Promise<T> {
  const outcome = await result;
  if (outcome.status === "error") {
    throw new CommandFailure(outcome.error);
  }
  return outcome.data;
}
