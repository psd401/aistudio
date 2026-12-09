import { GOOGLE_DRIVE_SCOPE } from "./formats";

export interface GoogleContentWifConfig {
  audience: string;
  serviceAccountEmail: string;
}

/**
 * The audience and service account come from the worker's environment, set by
 * infra (constructs/processing/google-content-sync.ts) from the deployment's
 * googleCloud config: they name district cloud projects, which stay out of
 * this public repository. Missing values fail closed.
 */
export function readGoogleContentWifConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GoogleContentWifConfig {
  const audience = env.GOOGLE_CONTENT_WIF_AUDIENCE?.trim();
  const serviceAccountEmail = env.GOOGLE_CONTENT_SERVICE_ACCOUNT_EMAIL?.trim();
  if (!audience || !serviceAccountEmail) {
    throw new Error(
      "Google content WIF is not configured: GOOGLE_CONTENT_WIF_AUDIENCE and " +
        "GOOGLE_CONTENT_SERVICE_ACCOUNT_EMAIL are required",
    );
  }
  return { audience, serviceAccountEmail };
}

let client: import("google-auth-library").BaseExternalAccountClient | null =
  null;

/**
 * Mint the Shared Drive worker's keyless, read-only token. The audience and
 * service account match the Google-side trust documented by
 * psd401/psd-gcp-infra#1; this path does not support domain-wide delegation.
 */
export async function getGoogleContentWifAccessToken(): Promise<string> {
  if (!client) {
    const { ExternalAccountClient } = await import("google-auth-library");
    const config = readGoogleContentWifConfig();
    const created = ExternalAccountClient.fromJSON({
      type: "external_account",
      audience: config.audience,
      subject_token_type: "urn:ietf:params:aws:token-type:aws4_request",
      token_url: "https://sts.googleapis.com/v1/token",
      credential_source: {
        environment_id: "aws1",
        regional_cred_verification_url:
          "https://sts.{region}.amazonaws.com?Action=GetCallerIdentity&Version=2011-06-15",
      },
      service_account_impersonation_url:
        "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/" +
        `${config.serviceAccountEmail}:generateAccessToken`,
    });
    if (!created) {
      throw new Error("Google content WIF client could not be created");
    }
    created.scopes = [GOOGLE_DRIVE_SCOPE];
    client = created;
  }
  const token = await client.getAccessToken();
  if (!token?.token) {
    throw new Error("Google content WIF returned no access token");
  }
  return token.token;
}

export function __resetGoogleContentWifForTests(): void {
  client = null;
}
