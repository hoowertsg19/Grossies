import { createRoot } from "react-dom/client";
import { GrossieHqApp } from "./components/GrossieHqApp.tsx";
import { initDashboardController } from "./dashboard/dashboard-controller.ts";

function bootstrap(): void {
  const stageMount = document.getElementById("officeStage3D");
  if (stageMount) {
    const root = createRoot(stageMount);
    root.render(<GrossieHqApp />);
  }
  initDashboardController();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap);
} else {
  bootstrap();
}
