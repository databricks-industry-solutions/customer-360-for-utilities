import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ResourceStatusIndicator, ResourceStatusProvider } from "@databricks/appkit-ui/react";
import App from "./App";
import "./App.css";

if (import.meta.env.DEV && typeof performance !== "undefined") {
  try { performance.mark("c360:app-shell-interactive"); } catch { /* ignore */ }
}

// ResourceStatusProvider aggregates readiness from every publisher: AppKit's
// analytics queries publish the SQL warehouse state they stream while it cold
// starts, and the map's warehouse-direct routes publish the same via
// useWarehouseStatusWhile. ResourceStatusIndicator shows the worst as one toast.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ResourceStatusProvider>
      <ResourceStatusIndicator position="bottom-right" />
      <App />
    </ResourceStatusProvider>
  </StrictMode>,
);
