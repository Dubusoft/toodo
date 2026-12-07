import type { Messages } from "@/locales/en";

export const alerts: Partial<Messages["alerts"]> = {
  statuses: {
    done: "끝남",
    completed: "완료",
  },
  started: "태스크 시작",
  awaitingCompletion: "태스크 완료 대기",
  concluded: "태스크가 머지 없이 마무리됨",
  done: "태스크 끝남",
  paused: "태스크 일시 중지",
  changed: "태스크 상태 변경",
};
