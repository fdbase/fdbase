import { channelsApi } from "./api/channels.ts";
import { devstudioApi } from "./api/devstudio.ts";
import { extensionsControlApi } from "./api/extensions-control.ts";
import { kbApi } from "./api/kb.ts";
import { meetingsApi } from "./api/meetings.ts";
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
  channelsApi,
  devstudioApi,
  extensionsControlApi,
  kbApi,
  meetingsApi,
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
  ...devstudioApi,
  ...settingsApi,
};
