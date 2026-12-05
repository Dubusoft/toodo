import { Plug } from "lucide-react";
import { Button } from "@/components/button";
import { EmptyState } from "@/components/task-common";
import { useMessages } from "@/lib/i18n";

/** What the pages that show Dori's agents lead with while Dori is not set up: a way to its setup. */
export function DoriSetupEmptyState({ onSetUpDori }: { onSetUpDori?: () => void }) {
  const t = useMessages().app.agents;
  return (
    <EmptyState
      icon={<Plug />}
      title={t.setUpTitle}
      hint={t.setUpHint}
      action={<Button variant="primary" className="max-md:min-h-11" label={t.setUp} onClick={onSetUpDori} />}
    />
  );
}
