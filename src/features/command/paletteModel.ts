import type { TKey } from "@/i18n";
import type { Language } from "@/types";
import { translate } from "@/i18n";
import { shortcut } from "@/lib/platform";
import { COMMANDS, COMMAND_GROUPS } from "./commands";

export { COMMAND_GROUPS };

export interface PaletteCommand {
  id: string;
  label: string;
  keywords?: string;
  group: string;
  icon: (typeof COMMANDS)[number]["icon"];
  shortcutLabel?: string;
  run: () => void;
}

export function commandsFor(language: Language): PaletteCommand[] {
  return COMMANDS.map((command) => ({
    id: command.id,
    label: translate(language, command.titleKey as TKey),
    keywords: command.keywords,
    group: command.group,
    icon: command.icon,
    shortcutLabel: command.shortcut ? shortcut(command.shortcut) : undefined,
    run: command.run,
  }));
}
