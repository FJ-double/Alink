import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { ServerConfig } from "./config.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { createMcpTokenVerifier } from "./static-token-auth.js";
import type { StaticTokenStore } from "./static-token-store.js";

export function createAlinkOAuth(config: ServerConfig, staticTokens?: StaticTokenStore) {
  const issuerUrl = new URL(config.publicBaseUrl);
  const mcpUrl = new URL("/mcp", issuerUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const provider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  try {
    const scope = config.oauth.scopes[0] ?? "alink";
    const bearerAuth = requireBearerAuth({
      verifier: createMcpTokenVerifier(provider, staticTokens, resourceServerUrl, scope),
      requiredScopes: [scope],
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
    });
    const router = mcpAuthRouter({ provider, issuerUrl, baseUrl: issuerUrl, resourceServerUrl,
      scopesSupported: config.oauth.scopes, resourceName: "Alink" });
    return { provider, router, bearerAuth };
  } catch (error) {
    provider.close();
    throw error;
  }
}
