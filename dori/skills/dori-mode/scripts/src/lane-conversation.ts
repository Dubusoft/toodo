import { laneKeyMatches, type DoriConfig } from "./config.ts";
import type { Lane } from "./registry.ts";
import type { ToodoCapabilities } from "./toodo-client.ts";

/**
 * The conversation mode a lane is launched with (`Lane.conversation`): `c` only when config `laneConversation` names
 * its key, the Toodo server advertises every argument the mode posts with (`effect_key`, `status_line`, take `ids`), and
 * the lane's runner is connected now and announced `lane-answer-v1` in that connection's hello (`runnerFeature`, read
 * from the live connection). Anything else is undefined: the lane stays legacy for its whole life.
 */
export const laneConversationMode = (
  config: Pick<DoriConfig, "laneConversation">,
  key: string,
  capabilities: ToodoCapabilities | undefined,
  runnerFeature: boolean,
): Lane["conversation"] =>
  laneKeyMatches(config.laneConversation, key) && capabilities?.effectKey === true && capabilities.statusLine === true
    && capabilities.takeIds === true && runnerFeature
    ? "c"
    : undefined;
