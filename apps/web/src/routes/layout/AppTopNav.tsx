import { InlineStack } from "@tangent/ui-primitives/layout";
import { Text } from "@tangent/ui-primitives/typography";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";

import { SessionPresence } from "@/embed/components/SessionPresence";
import { CurrentUserAvatar } from "@/features/user/components/CurrentUserAvatar";
import { isLocalTangentDevelopment } from "@/shared/config/env";
import { IconButton } from "@/shared/ui/patterns/icon-button";
import { TopNav, TopNavLink } from "@/shared/ui/patterns/top-nav";

import { TangleLogo } from "./TangleLogo";
import { ThemeMenu } from "./ThemeMenu";

/**
 * AppTopNav — the application's persistent top navigation bar.
 *
 * Brand on the left, primary navigation links beside it. Rendered once by the
 * app layout route so it stays fixed across every page.
 */
export function AppTopNav() {
  const navigate = useNavigate();
  const chat = useMatch({
    from: "/app/sessions/$sessionId",
    shouldThrow: false,
  });
  return (
    <TopNav
      brand={
        <Link to="/sessions">
          <InlineStack gap="2" blockAlign="center">
            <TangleLogo />
            <Text size="lg" weight="bold">
              Tangent Shell
            </Text>
          </InlineStack>
        </Link>
      }
      links={
        <>
          <TopNavLink to="/sessions">Sessions</TopNavLink>
          <TopNavLink to="/agent-bundles">Agent bundles</TopNavLink>
        </>
      }
      actions={
        <>
          {isLocalTangentDevelopment() && chat && (
            <SessionPresence sessionId={chat.params.sessionId} />
          )}
          <ThemeMenu />
          <CurrentUserAvatar />
          <IconButton
            icon="Settings"
            size="md"
            aria-label="Settings"
            onClick={() => navigate({ to: "/settings" })}
          />
        </>
      }
    />
  );
}
