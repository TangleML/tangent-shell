import "./index.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { DevCollaboratorForm } from "@/features/user/components/DevCollaboratorForm";
import { initializeTestCollaborator } from "@/features/user/model/testCollaborator";
import { App } from "@/routes/app";
import { RootErrorFallback } from "@/routes/providers/RootErrorFallback";
import { isLocalTangentDevelopment } from "@/shared/config/env";

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error('Root element "#root" was not found');
}

const root = createRoot(rootElement);
function showApp() {
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

if (
  isLocalTangentDevelopment() &&
  new URL(window.location.href).searchParams.get("devUser") === "true"
) {
  root.render(<DevCollaboratorForm onJoin={showApp} />);
} else {
  void initializeTestCollaborator().then(showApp, (error: unknown) =>
    root.render(
      <RootErrorFallback
        error={error}
        resetErrorBoundary={() => window.location.reload()}
      />,
    ),
  );
}
