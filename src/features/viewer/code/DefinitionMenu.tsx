import type { NavLocation } from "@/store/navigationHistory";
import { Menu } from "@/ui/Menu";
import { definitionKindIcon } from "./definitionKinds";
import type { DefinitionCandidate } from "./definitionCandidates";
import type { DefinitionMenuState } from "./hooks/useDefinitionJump";

interface DefinitionMenuProps {
  menu: DefinitionMenuState;
  onNavigate: (candidate: DefinitionCandidate, origin: NavLocation | null) => void;
  onClose: () => void;
}

/** Picker for a definition with several candidates. */
export function DefinitionMenu({ menu, onNavigate, onClose }: DefinitionMenuProps) {
  return (
    <Menu
      x={menu.x}
      y={menu.y}
      minWidth={300}
      className="code-definition-menu"
      onClose={onClose}
      items={menu.hits.map((hit, index) => ({
        id: hit.path + ":" + hit.line + ":" + index,
        label: hit.label,
        detail: hit.detail,
        title: hit.detail ? hit.label + "\n" + hit.detail : hit.label,
        icon: definitionKindIcon(hit.kind),
        onSelect: () => {
          onNavigate(hit, menu.origin);
          onClose();
        },
      }))}
    />
  );
}
