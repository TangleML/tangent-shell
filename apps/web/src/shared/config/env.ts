export const env = {
  mode: import.meta.env.MODE,
  isDev: import.meta.env.DEV,
  isProd: import.meta.env.PROD,
  defaultSessionBundleId:
    import.meta.env.VITE_DEFAULT_SESSION_BUNDLE_ID ?? "tangle-oss",
} as const;

export function isLocalTangentDevelopment(): boolean {
  if (!env.isDev) return false;
  try {
    return [window.location.href, __API_ORIGIN__].every((target) => {
      const { hostname, protocol } = new URL(
        target || window.location.href,
        window.location.href,
      );
      return (
        (protocol === "http:" || protocol === "https:") &&
        ["localhost", "127.0.0.1", "[::1]"].includes(hostname)
      );
    });
  } catch {
    return false;
  }
}
