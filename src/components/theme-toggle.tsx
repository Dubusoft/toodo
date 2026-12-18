import { Monitor, Moon, Sun } from "lucide-react";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import { useMessages } from "@/lib/i18n";
import { setThemePreference, useThemePreference, type ThemePreference } from "@/lib/theme";

const options: { value: ThemePreference; Icon: typeof Sun }[] = [
  { value: "light", Icon: Sun },
  { value: "dark", Icon: Moon },
  { value: "system", Icon: Monitor },
];

export function ThemeToggle() {
  const m = useMessages();
  const preference = useThemePreference();
  return (
    <ToggleButtonGroup
      label={m.settings.theme}
      type="single"
      size="sm"
      value={preference}
      // Pressing the chosen theme again keeps it: one theme is always chosen.
      onChange={(value) => typeof value === "string" && setThemePreference(value as ThemePreference)}
    >
      {options.map(({ value, Icon }) => (
        <ToggleButton
          key={value}
          value={value}
          label={m.settings.themes[value]}
          // Names the theme on hover: Astryx shows no tooltip from `label` alone, icon-only or not.
          tooltip={m.settings.themes[value]}
          icon={<Icon />}
          isIconOnly
          // A phone gets buttons big enough to tap. The chosen theme gets a 1px edge, since the pressed tint alone
          // is only about 1.2:1 against its surroundings.
          className="max-md:min-h-11 max-md:min-w-11 aria-pressed:ring-1 aria-pressed:ring-muted-foreground"
        />
      ))}
    </ToggleButtonGroup>
  );
}
