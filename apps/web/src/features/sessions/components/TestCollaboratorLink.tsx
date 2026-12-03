import { Button } from "@tangent/ui-primitives/button";
import { Icon } from "@tangent/ui-primitives/icon";

import { testCollaboratorSessionUrl } from "@/features/user/model/testCollaborator";

export function TestCollaboratorLink({
  sessionId,
  onClose,
}: {
  sessionId: string;
  onClose?: () => void;
}) {
  const href = testCollaboratorSessionUrl(sessionId);
  if (!href) return null;
  return (
    <Button
      asChild
      variant="ghost"
      size={onClose ? "sm" : "xs"}
      align="start"
      fullWidth={!!onClose}
    >
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onClose?.();
        }}
      >
        <Icon name="Users" size="xs" tone="subdued" />
        Open as test collaborator
      </a>
    </Button>
  );
}
