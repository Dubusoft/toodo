/** The SharedWorker that holds the streams the tabs of this browser share: one hub for every page that connects. */
import { StreamHub, type StreamRequest } from "@/web/stream-hub";

const hub = new StreamHub();

addEventListener("connect", (event) => {
  const [port] = (event as MessageEvent).ports;
  port.onmessage = ({ data }: MessageEvent<StreamRequest>) => hub.follow(data);
});
