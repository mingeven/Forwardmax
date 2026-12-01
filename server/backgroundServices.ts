import { startScheduler } from "./scheduler";
import { startTelegramBot } from "./telegramBot";
import { startDiscordBot } from "./discordBot";
import { isDevPanelMode } from "./devPanel";
import { seamlessBackgroundPaused } from "./seamlessMigrationState";
import { startDashboardSummaryRefresh } from "./dashboardSummaryRefresh";
import { startMonitoringBackground } from "./repositories/monitoringRepository";
import { startSmartBalancing } from "./smartBalancing/service";
import { startExitExecution } from "./smartBalancing/exitExecution";

let backgroundServicesStarted = false;

export function startBackgroundServices() {
  if (seamlessBackgroundPaused()) return false;
  if (backgroundServicesStarted) return false;
  // Safe local summary work is also needed in dev mode; no probes/notifications.
  startDashboardSummaryRefresh();
  startMonitoringBackground();
  if (process.env.FORWARDMAX_ADVANCED_SCHEDULING === "1") startSmartBalancing();
  // Explicitly provisioned legacy production grants may still be carrying
  // traffic. Keep renewal alive while the operator performs a staged exit.
  if (process.env.FORWARDMAX_PRODUCTION_EXIT_AUTH_FILE || process.env.FORWARDMAX_ISOLATED_EXIT_EXECUTION === "1") startExitExecution();
  if (isDevPanelMode()) {
    backgroundServicesStarted = true;
    console.info("[DevPanel] Background scheduler and Telegram bot are disabled in local development panel mode");
    return true;
  }
  backgroundServicesStarted = true;
  startScheduler();
  startTelegramBot().catch((error) => {
    console.warn(`[Telegram] Failed to start bot: ${error instanceof Error ? error.message : String(error)}`);
  });
  startDiscordBot().catch((error) => console.warn(`[Discord] Failed to start bot: ${error instanceof Error ? error.message : "unknown error"}`));
  return true;
}
