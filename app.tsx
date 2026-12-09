import { definePluginApp } from "@get-bb/plugin-sdk/app";
import {
  LocalModelsHeaderControls,
  LocalModelsPage,
  LocalModelsSettingsSection,
} from "./src/ui/local-models-page";
import { useOutOfSyncBadge } from "./src/ui/use-local-models";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "local-models",
    title: "Local Models",
    icon: "local-models/chip",
    path: "local-models",
    component: LocalModelsPage,
    headerContent: LocalModelsHeaderControls,
    experimental_useBadge: useOutOfSyncBadge,
  });

  app.slots.settingsSection({
    id: "local-models-overview",
    title: "Local Models Sync",
    description:
      "Configured local endpoints and agent adapters (OpenCode, Pi, OMP, Hermes).",
    component: LocalModelsSettingsSection,
  });
});
