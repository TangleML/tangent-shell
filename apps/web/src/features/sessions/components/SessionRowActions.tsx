import type { Session } from "@tangent/shared/contracts";
import { Button } from "@tangent/ui-primitives/button";
import { Icon } from "@tangent/ui-primitives/icon";
import { InlineStack } from "@tangent/ui-primitives/layout";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@tangent/ui-primitives/popover";
import { type MouseEvent, type SyntheticEvent, useState } from "react";

import {
  SessionBundleReinstallConfirm,
  SessionDeleteConfirm,
  SessionRenameForm,
} from "@/features/sessions/components/sessionActionForms";
import { TestCollaboratorLink } from "@/features/sessions/components/TestCollaboratorLink";
import { useBundleUpdate } from "@/features/sessions/hooks/useBundleUpdate";
import { useDeleteSession } from "@/features/sessions/hooks/useDeleteSession";
import { useReinstallBundle } from "@/features/sessions/hooks/useReinstallBundle";
import { useUpdateSession } from "@/features/sessions/hooks/useUpdateSession";

interface SessionRowActionsProps {
  session: Session;
  /** Called after the session is deleted (e.g. to navigate away from it). */
  onDeleted?: (id: string) => void;
}

/**
 * Inline session actions for a table row: labelled buttons for rename,
 * archive/unarchive, delete, and — when the stored bundle is newer — update. Rename and delete open a small popover for input
 * or confirmation; archive toggles immediately. Clicks never bubble to the
 * row's open handler.
 */
export function SessionRowActions({
  session,
  onDeleted,
}: SessionRowActionsProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [bundleOpen, setBundleOpen] = useState(false);

  const updateSession = useUpdateSession();
  const deleteSession = useDeleteSession();
  const reinstallBundle = useReinstallBundle();
  const bundleUpdate = useBundleUpdate(session);

  const stop = (event: SyntheticEvent) => event.stopPropagation();

  const toggleArchive = (event: MouseEvent) => {
    event.stopPropagation();
    updateSession.mutate({
      id: session.id,
      input: { archived: !session.archived },
    });
  };

  const submitRename = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === session.name) {
      setRenameOpen(false);
      return;
    }
    updateSession.mutate(
      { id: session.id, input: { name: trimmed } },
      { onSuccess: () => setRenameOpen(false) },
    );
  };

  const handleBundleOpenChange = (next: boolean) => {
    setBundleOpen(next);
    if (next) reinstallBundle.reset();
  };

  const confirmReinstall = () => {
    reinstallBundle.mutate(
      { id: session.id, input: { version: bundleUpdate?.storedVersion } },
      { onSuccess: () => setBundleOpen(false) },
    );
  };

  const confirmDelete = () => {
    deleteSession.mutate(session.id, {
      onSuccess: () => {
        setDeleteOpen(false);
        onDeleted?.(session.id);
      },
    });
  };

  return (
    <InlineStack gap="1" blockAlign="center" wrap="nowrap">
      <Popover open={renameOpen} onOpenChange={setRenameOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="xs" tone="default" onClick={stop}>
            <Icon name="Pencil" size="xs" tone="subdued" />
            Rename
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          onClick={stop}
          onKeyDown={stop}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <SessionRenameForm
            initialName={session.name}
            pending={updateSession.isPending}
            onSubmit={submitRename}
            onCancel={() => setRenameOpen(false)}
          />
        </PopoverContent>
      </Popover>

      <Button variant="ghost" size="xs" onClick={toggleArchive}>
        <Icon
          name={session.archived ? "ArchiveRestore" : "Archive"}
          size="xs"
          tone="subdued"
        />
        {session.archived ? "Unarchive" : "Archive"}
      </Button>

      {bundleUpdate?.updateAvailable ? (
        <Popover open={bundleOpen} onOpenChange={handleBundleOpenChange}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="xs" onClick={stop}>
              <Icon name="RefreshCw" size="xs" tone="subdued" />
              Update bundle
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            onClick={stop}
            onKeyDown={stop}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <SessionBundleReinstallConfirm
              installedVersion={bundleUpdate.installedVersion}
              storedVersion={bundleUpdate.storedVersion}
              pending={reinstallBundle.isPending}
              error={reinstallBundle.error?.message}
              onConfirm={confirmReinstall}
              onCancel={() => setBundleOpen(false)}
            />
          </PopoverContent>
        </Popover>
      ) : null}

      <TestCollaboratorLink sessionId={session.id} />
      <Popover open={deleteOpen} onOpenChange={setDeleteOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="xs" tone="critical" onClick={stop}>
            <Icon name="Trash" size="xs" />
            Delete
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          onClick={stop}
          onKeyDown={stop}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <SessionDeleteConfirm
            pending={deleteSession.isPending}
            onConfirm={confirmDelete}
            onCancel={() => setDeleteOpen(false)}
          />
        </PopoverContent>
      </Popover>
    </InlineStack>
  );
}
