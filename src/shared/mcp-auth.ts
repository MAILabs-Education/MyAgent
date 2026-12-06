export const mcpBearerMaxLength = 4096;
export const mcpEnvValueMaxLength = 8192;
export const mcpEnvNameMaxLength = 80;
export const mcpEnvNamePattern = /^(?:[A-Z_][A-Z0-9_]*_)?(?:TOKEN|API_KEY|SECRET|PASSWORD|PAT)$/u;

export function isMcpCredentialEndpoint(url: URL) {
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return !url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" && loopback));
}
