export { DASHBOARD_LOCALES } from "./locales.js";
export { renderDashboardHtml, renderLoginHtml, type DashboardRenderState } from "./renderer.js";
export { createAdminControlPlaneHandler, DASHBOARD_ASSETS, type ActivityInput, type OverviewScope, type AdminControlPlaneOptions } from "./admin-api.js";
export {
  ADMIN_AUTH_AUDIT_COLLECTION,
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSIONS_COLLECTION,
  buildSessionCookieHeader,
  createAdminSessionManager,
  DEFAULT_ADMIN_SESSION_TTL_SECONDS,
  hashSessionId,
  isSecureHttpRequest,
  parseCookies,
  verifySameOriginCsrf,
  type AdminLoginFailure,
  type AdminLoginSuccess,
  type AdminSessionInfo,
  type AdminSessionManager,
  type AdminSessionManagerOptions,
  type AuthenticatedAdminRequest,
  type PersistedAdminSession,
} from "./admin-sessions.js";
