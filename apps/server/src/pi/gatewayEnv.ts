interface GatewayEnv {
  PI_PROXY_URL?: string;
  PI_PROXY_API_KEY?: string;
  TANGENT_MODEL_CATALOG_FILE?: string;
  TANGENT_MODEL_CATALOG_URL?: string;
}

function gatewayFallbackMessage(set: string, missing: string): string {
  return (
    `[pi] ${set} is set but ${missing} is not. The LLM gateway is used only ` +
    "when both are set, so agents will call each provider directly with its " +
    `own key (e.g. OPENAI_API_KEY or ANTHROPIC_API_KEY). Set ${missing} to ` +
    `use the gateway, or unset ${set}.`
  );
}

const CATALOG_WITHOUT_KEY_MESSAGE =
  "[pi] PI_PROXY_URL is set but PI_PROXY_API_KEY is not. The model catalog " +
  "routes every model through the LLM gateway, so its requests will carry no " +
  "API key. Set PI_PROXY_API_KEY.";

function configuresCatalog(env: GatewayEnv): boolean {
  return Boolean(
    env.TANGENT_MODEL_CATALOG_FILE || env.TANGENT_MODEL_CATALOG_URL,
  );
}

function halfConfiguredGatewayMessage(env: GatewayEnv): string | undefined {
  const hasUrl = Boolean(env.PI_PROXY_URL);
  const hasKey = Boolean(env.PI_PROXY_API_KEY);
  if (hasUrl === hasKey) return undefined;
  if (configuresCatalog(env))
    return hasKey ? undefined : CATALOG_WITHOUT_KEY_MESSAGE;
  return hasUrl
    ? gatewayFallbackMessage("PI_PROXY_URL", "PI_PROXY_API_KEY")
    : gatewayFallbackMessage("PI_PROXY_API_KEY", "PI_PROXY_URL");
}

/**
 * Warns when exactly one of the two gateway variables is set. The proxy-provider
 * extension then quietly falls back to direct providers, which otherwise only
 * surfaces as a failed agent turn. Direct keys may be intentional, so this
 * never stops the server.
 */
export function warnOnHalfConfiguredGateway(
  env: GatewayEnv = process.env,
  warn: (message: string) => void = console.warn,
): void {
  const message = halfConfiguredGatewayMessage(env);
  if (message) warn(message);
}
