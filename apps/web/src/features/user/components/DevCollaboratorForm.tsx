import { Button } from "@tangent/ui-primitives/button";
import { BlockStack } from "@tangent/ui-primitives/layout";
import { Heading, Paragraph, Text } from "@tangent/ui-primitives/typography";
import { type FormEvent, useState } from "react";

import { initializeTestCollaborator } from "@/features/user/model/testCollaborator";
import { CenteredScreen } from "@/shared/ui/patterns/centered-screen";
import { TextInput } from "@/shared/ui/patterns/text-input";

export function DevCollaboratorForm({ onJoin }: { onJoin: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const email = String(fields.get("email") ?? "").trim();
    if (!name) {
      setError("Enter a name.");
      return;
    }
    setError("");
    setPending(true);
    try {
      await initializeTestCollaborator({ name, email });
      onJoin();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not join this instance.",
      );
      setPending(false);
    }
  }

  return (
    <CenteredScreen role="main" gap="4">
      <Heading level={1} size="xl">
        Join as a test user
      </Heading>
      <form onSubmit={(event) => void submit(event)}>
        <BlockStack gap="3" align="stretch">
          <Paragraph size="sm" tone="subdued">
            Use this name and email for this tab.
          </Paragraph>
          <label>
            <Text size="sm">Name</Text>
            <TextInput
              name="name"
              autoComplete="off"
              required
              maxLength={100}
            />
          </label>
          <label>
            <Text size="sm">Email</Text>
            <TextInput
              name="email"
              type="email"
              autoComplete="off"
              required
              maxLength={254}
            />
          </label>
          {error && (
            <Paragraph role="alert" size="sm" tone="critical">
              {error}
            </Paragraph>
          )}
          <Button type="submit" disabled={pending}>
            {pending ? "Joining…" : "Join"}
          </Button>
        </BlockStack>
      </form>
    </CenteredScreen>
  );
}
