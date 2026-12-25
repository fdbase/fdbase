import { agentroomsApi } from "./api/agentrooms.ts";
import { calendarApi } from "./api/calendar.ts";
import { channelsApi } from "./api/channels.ts";
import { cloudassetsApi } from "./api/cloudassets.ts";
import { devstudioApi } from "./api/devstudio.ts";
import { hubApi } from "./api/hub.ts";
import { kbApi } from "./api/kb.ts";
import { meetingsApi } from "./api/meetings.ts";
import { projectsApi } from "./api/projects.ts";
import { settingsApi } from "./api/settings.ts";
import { shellApi } from "./api/shell.ts";
import { tablesApi } from "./api/tables.ts";

export {
  ApiError,
  ApprovalRequiredError,
  isAbortError,
  isApprovalRequiredError,
  type ApiRequestOptions,
  type ApprovalRequiredInfo,
} from "./lib/http.ts";
export {
  agentroomsApi,
  calendarApi,
  channelsApi,
  cloudassetsApi,
  devstudioApi,
  hubApi,
  kbApi,
  meetingsApi,
  projectsApi,
  settingsApi,
  shellApi,
  tablesApi,
};

/**
 * Backward-compatible unified API facade aggregating all domain API modules.
 * Core shell (`App.tsx`) imports `@/api/shell` directly so domain APIs stay out of the entry bundle.
 */
export const api = {
  ...shellApi,
  ...kbApi,
  ...tablesApi,
  ...meetingsApi,
  ...calendarApi,
  ...projectsApi,
  ...hubApi,
  ...devstudioApi,
  ...settingsApi,
};
