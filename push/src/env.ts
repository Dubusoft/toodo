import type { PushServer } from "./server.ts";

export interface Env {
  readonly SERVERS: DurableObjectNamespace<PushServer>;
  /** 300 requests per signing server per minute, every route alike. */
  readonly SERVER_LIMIT: RateLimit;
  /** The APNs auth key (`.p8`, PKCS#8 PEM), its key id, the team id, and the app's bundle id (the topic). */
  readonly APNS_KEY_P8?: string;
  readonly APNS_KEY_ID?: string;
  readonly APNS_TEAM_ID?: string;
  readonly APNS_TOPIC?: string;
  /** The Firebase service account JSON with `project_id`, `client_email`, and `private_key`. */
  readonly FCM_SERVICE_ACCOUNT_JSON?: string;
}
