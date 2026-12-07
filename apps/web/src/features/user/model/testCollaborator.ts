import { getMe } from "@/features/user/api/userApi";
import { UserQueryKeys } from "@/features/user/model/userQueryKeys";
import { queryClient } from "@/shared/api/queryClient";
import { isLocalTangentDevelopment } from "@/shared/config/env";
import { apiUrl, configureEmbedApi } from "@/shared/lib/basePath";

const storageKey = "tangent.testCollaborator";
let localStandalone = false;

interface TestCollaboratorProfile {
  name: string;
  email: string;
}

export function testCollaboratorSessionUrl(
  sessionId: string,
): string | undefined {
  if (!localStandalone) return undefined;
  const url = new URL(window.location.href);
  url.pathname = apiUrl(`/sessions/${encodeURIComponent(sessionId)}`);
  url.searchParams.set("devUser", "true");
  return url.href;
}

export async function initializeTestCollaborator(
  profile?: TestCollaboratorProfile,
): Promise<void> {
  localStandalone = isLocalTangentDevelopment();
  if (!localStandalone) return;
  const url = new URL(window.location.href);
  let token: unknown;
  if (profile) {
    const response = await fetch(apiUrl("/api/dev/collaborators"), {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    if (!response.ok)
      throw new Error(
        "Could not create a test collaborator. Check that the local development server is running and try again.",
      );
    token = (await response.json()).token;
  } else {
    try {
      token = sessionStorage.getItem(storageKey);
    } catch {
      return;
    }
    if (token === null) return;
  }

  if (typeof token !== "string" || !token) {
    throw new Error(
      "The test collaborator credential is invalid. Open a new test collaborator tab.",
    );
  }
  const credential = token;
  configureEmbedApi({ getToken: () => credential });
  const user = await getMe();
  if (!/^guest-[0-9a-f]{32}@collaborators\.invalid$/.test(user.email)) {
    throw new Error(
      "The local server could not identify this test collaborator. Check the server and try again.",
    );
  }
  queryClient.setQueryData(UserQueryKeys.Me(), user);

  if (profile) {
    sessionStorage.setItem(storageKey, credential);
    url.searchParams.delete("devUser");
    window.history.replaceState(window.history.state, "", url.href);
  }
}
