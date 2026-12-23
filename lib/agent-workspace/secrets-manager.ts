/**
 * Agent Workspace Secrets Manager Integration
 *
 * Handles storing and retrieving Google Workspace OAuth refresh tokens
 * in AWS Secrets Manager at psd-agent-creds/{env}/user/{email}/google-workspace.
 *
 * Part of Epic #912 — Agent-Owned Google Workspace Integration
 */

import { createLogger } from "@/lib/logger";
import { SAFE_EMAIL_RE } from "@/lib/agent-workspace/validation";

const log = createLogger({ module: "agent-workspace-secrets" });

export interface WorkspaceTokenData {
  refresh_token: string;
  granted_scopes: string[];
  obtained_at: string;
}

/**
 * Two distinct OAuth identities can be stored per user (#912 Phase 1):
 *   'agent_account' — refresh token for agnt_<uniqname>@psd401.net.
 *                     Path: psd-agent-creds/{env}/user/{email}/google-workspace
 *   'user_account'  — refresh token for the user's own identity, narrow
 *                     scopes for the agent to read their Gmail/Tasks/Drive.
 *                     Path: psd-agent-creds/{env}/user/{email}/google-workspace-user
 *
 * The 'user_account' path is suffixed (-user) so revocation tools that
 * iterate by prefix can clearly distinguish the two slots.
 *
 * A third kind is not for the agent at all:
 *   'chat_cleanup'  — refresh token for the user's own Google Chat messages,
 *                     used only by /api/agent/chat-cleanup.
 *                     Path: psd-agent-creds/{env}/chat-cleanup/{email}
 *                     It is outside user/ and shared/ on purpose: the agent can
 *                     read those through the credential broker.
 */
export type WorkspaceTokenKind =
  | "agent_account"
  | "user_account"
  | "chat_cleanup";

export function workspaceSecretId(
  ownerEmail: string,
  kind: WorkspaceTokenKind = "agent_account",
): string {
  if (!SAFE_EMAIL_RE.test(ownerEmail)) {
    throw new Error(
      `Invalid ownerEmail for Secrets Manager path: ${ownerEmail}`,
    );
  }
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  if (kind === "chat_cleanup") {
    return `psd-agent-creds/${environment}/chat-cleanup/${ownerEmail}`;
  }
  const suffix = kind === "user_account" ? "-user" : "";
  return `psd-agent-creds/${environment}/user/${ownerEmail}/google-workspace${suffix}`;
}

/**
 * Plaud per-user OAuth token slot.
 *   Path: psd-agent-creds/{env}/user/{email}/plaud
 * Written by the /agent-connect-plaud callback; read headlessly by the
 * psd-plaud skill. Covered by the existing psd-agent-creds/{env}/* IAM grants
 * (no new IAM). Record shape below.
 */
export interface PlaudTokenData {
  refresh_token: string;
  client_id: string;
  scope?: string;
  obtained_at: string;
}

/**
 * Write a plain string value to an existing secret. Used to auto-populate the
 * Plaud OAuth client_id after Dynamic Client Registration (no manual step). The
 * secret is created empty by CDK; this fills it. No-op in local dev.
 */
export async function putSecretString(
  secretId: string,
  value: string,
): Promise<void> {
  if (process.env.NODE_ENV === "development") {
    // Cache in-memory so repeated local requests (e.g. re-registering the Plaud
    // OAuth client) reuse the same value instead of hitting the network again —
    // AWS writes stay disabled.
    _secretCache.set(secretId, { value, cachedAt: Date.now() });
    log.info(
      "Local dev mode — caching secret value in memory, not writing to AWS",
      { secretId },
    );
    return;
  }
  const { PutSecretValueCommand } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  await client.send(
    new PutSecretValueCommand({ SecretId: secretId, SecretString: value }),
  );
  _secretCache.delete(secretId);
  log.info("Secret value written", { secretId });
}

export function plaudSecretId(ownerEmail: string): string {
  if (!SAFE_EMAIL_RE.test(ownerEmail)) {
    throw new Error(
      `Invalid ownerEmail for Secrets Manager path: ${ownerEmail}`,
    );
  }
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  return `psd-agent-creds/${environment}/user/${ownerEmail}/plaud`;
}

/**
 * Store the Plaud refresh token. Create-or-put with the same concurrency
 * handling as storeRefreshToken. No-op in local dev. Returns the real ARN.
 */
export async function storePlaudRefreshToken(
  ownerEmail: string,
  tokenData: PlaudTokenData,
): Promise<string | null> {
  const secretId = plaudSecretId(ownerEmail);
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  if (process.env.NODE_ENV === "development") {
    log.info("Local dev mode — skipping Plaud secret write", { secretId });
    return null;
  }
  const {
    PutSecretValueCommand,
    CreateSecretCommand,
    ResourceNotFoundException,
  } = await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  const secretString = JSON.stringify(tokenData);
  try {
    const putResp = await client.send(
      new PutSecretValueCommand({
        SecretId: secretId,
        SecretString: secretString,
      }),
    );
    log.info("Plaud refresh token stored", { secretId });
    return putResp.ARN ?? (await describeArn(secretId));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      try {
        const createResp = await client.send(
          new CreateSecretCommand({
            Name: secretId,
            SecretString: secretString,
            Description: `Plaud refresh token for ${ownerEmail}`,
            Tags: [
              { Key: "Environment", Value: environment },
              { Key: "ManagedBy", Value: "aistudio" },
              { Key: "OwnerEmail", Value: ownerEmail },
            ],
          }),
        );
        log.info("Plaud refresh token secret created", { secretId });
        return createResp.ARN ?? (await describeArn(secretId));
      } catch (createError) {
        if (
          createError instanceof Error &&
          createError.name === "ResourceExistsException"
        ) {
          const putResp = await client.send(
            new PutSecretValueCommand({
              SecretId: secretId,
              SecretString: secretString,
            }),
          );
          return putResp.ARN ?? (await describeArn(secretId));
        }
        throw createError;
      }
    }
    throw error;
  }
}

/**
 * Canva per-user OAuth token slot.
 *   Path: psd-agent-creds/{env}/user/{email}/canva
 * Written by the /agent-connect-canva callback; read headlessly by the
 * psd-canva skill. Covered by the existing psd-agent-creds/{env}/* IAM grants
 * (no new IAM). Record shape below.
 *
 * Canva is a CONFIDENTIAL OAuth client — the client_id/client_secret live in
 * the SHARED secret psd-agent/{env}/canva-oauth-client, NOT per-user; so the
 * per-user record carries only the refresh token (single-use, rotates on each
 * exchange) plus the granted scope and mint time.
 */
export interface CanvaTokenData {
  refresh_token: string;
  scope?: string;
  obtained_at: string;
}

export interface AistudioOAuthTokenData {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  scope: string;
  expires_at: string;
  obtained_at: string;
}

export function aistudioOAuthSecretId(ownerEmail: string): string {
  if (!SAFE_EMAIL_RE.test(ownerEmail)) {
    throw new Error(
      `Invalid ownerEmail for Secrets Manager path: ${ownerEmail}`,
    );
  }
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  return `psd-agent-creds/${environment}/user/${ownerEmail}/aistudio_oauth`;
}

export async function storeAistudioOAuthTokens(
  ownerEmail: string,
  tokenData: AistudioOAuthTokenData,
): Promise<string | null> {
  const secretId = aistudioOAuthSecretId(ownerEmail);
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  if (process.env.NODE_ENV === "development") {
    log.info("Local dev mode — skipping AI Studio OAuth secret write", {
      secretId,
    });
    return null;
  }
  const {
    PutSecretValueCommand,
    CreateSecretCommand,
    ResourceNotFoundException,
  } = await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  const secretString = JSON.stringify(tokenData);
  try {
    const response = await client.send(
      new PutSecretValueCommand({
        SecretId: secretId,
        SecretString: secretString,
      }),
    );
    _secretCache.delete(secretId);
    return response.ARN ?? (await describeArn(secretId));
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
    try {
      const response = await client.send(
        new CreateSecretCommand({
          Name: secretId,
          SecretString: secretString,
          Description: `AI Studio OAuth tokens for ${ownerEmail}`,
          Tags: [
            { Key: "Environment", Value: environment },
            { Key: "ManagedBy", Value: "aistudio" },
            { Key: "OwnerEmail", Value: ownerEmail },
          ],
        }),
      );
      _secretCache.delete(secretId);
      return response.ARN ?? (await describeArn(secretId));
    } catch (createError) {
      if (
        createError instanceof Error &&
        createError.name === "ResourceExistsException"
      ) {
        const response = await client.send(
          new PutSecretValueCommand({
            SecretId: secretId,
            SecretString: secretString,
          }),
        );
        _secretCache.delete(secretId);
        return response.ARN ?? (await describeArn(secretId));
      }
      throw createError;
    }
  }
}

export async function deleteAistudioOAuthSecret(
  ownerEmail: string,
): Promise<boolean> {
  const secretId = aistudioOAuthSecretId(ownerEmail);
  if (process.env.NODE_ENV === "development") {
    _secretCache.delete(secretId);
    return false;
  }
  const { DeleteSecretCommand, ResourceNotFoundException } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  try {
    await client.send(
      new DeleteSecretCommand({
        SecretId: secretId,
        ForceDeleteWithoutRecovery: true,
      }),
    );
    _secretCache.delete(secretId);
    return true;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      _secretCache.delete(secretId);
      return false;
    }
    throw error;
  }
}

export function canvaSecretId(ownerEmail: string): string {
  if (!SAFE_EMAIL_RE.test(ownerEmail)) {
    throw new Error(
      `Invalid ownerEmail for Secrets Manager path: ${ownerEmail}`,
    );
  }
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  return `psd-agent-creds/${environment}/user/${ownerEmail}/canva`;
}

/**
 * Store the Canva refresh token. Create-or-put with the same concurrency
 * handling as storeRefreshToken/storePlaudRefreshToken. No-op in local dev.
 * Returns the real ARN. The CreateSecret tags MUST stay {Environment,
 * ManagedBy=aistudio, OwnerEmail} to satisfy the ECS task role's tag-scoped
 * CreateSecret grant (see infra/lib/constructs/ecs-service.ts).
 */
export async function storeCanvaRefreshToken(
  ownerEmail: string,
  tokenData: CanvaTokenData,
): Promise<string | null> {
  const secretId = canvaSecretId(ownerEmail);
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";
  if (process.env.NODE_ENV === "development") {
    log.info("Local dev mode — skipping Canva secret write", { secretId });
    return null;
  }
  const {
    PutSecretValueCommand,
    CreateSecretCommand,
    ResourceNotFoundException,
  } = await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  const secretString = JSON.stringify(tokenData);
  try {
    const putResp = await client.send(
      new PutSecretValueCommand({
        SecretId: secretId,
        SecretString: secretString,
      }),
    );
    log.info("Canva refresh token stored", { secretId });
    return putResp.ARN ?? (await describeArn(secretId));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      try {
        const createResp = await client.send(
          new CreateSecretCommand({
            Name: secretId,
            SecretString: secretString,
            Description: `Canva refresh token for ${ownerEmail}`,
            Tags: [
              { Key: "Environment", Value: environment },
              { Key: "ManagedBy", Value: "aistudio" },
              { Key: "OwnerEmail", Value: ownerEmail },
            ],
          }),
        );
        log.info("Canva refresh token secret created", { secretId });
        return createResp.ARN ?? (await describeArn(secretId));
      } catch (createError) {
        if (
          createError instanceof Error &&
          createError.name === "ResourceExistsException"
        ) {
          const putResp = await client.send(
            new PutSecretValueCommand({
              SecretId: secretId,
              SecretString: secretString,
            }),
          );
          return putResp.ARN ?? (await describeArn(secretId));
        }
        throw createError;
      }
    }
    throw error;
  }
}

/**
 * Delete the per-user Canva refresh token secret. Called from the user-deletion
 * path so a removed account's Canva OAuth refresh token doesn't linger as an
 * orphan secret. Force-deletes (no recovery window) for the same reason as
 * deleteWorkspaceSecret. Returns true if deleted, false if it didn't exist.
 * No-op in local dev.
 */
export async function deleteCanvaSecret(ownerEmail: string): Promise<boolean> {
  const secretId = canvaSecretId(ownerEmail);

  if (process.env.NODE_ENV === "development") {
    return false;
  }

  const { DeleteSecretCommand, ResourceNotFoundException } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();

  try {
    await client.send(
      new DeleteSecretCommand({
        SecretId: secretId,
        ForceDeleteWithoutRecovery: true,
      }),
    );
    log.info("Canva refresh token secret deleted", { secretId });
    return true;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) {
      return false;
    }
    log.error("Failed to delete Canva refresh token secret", {
      secretId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// Module-scoped client — reuses the HTTP connection pool across calls.
// Lazily initialized on first non-dev invocation.
let _smClient: InstanceType<
  typeof import("@aws-sdk/client-secrets-manager").SecretsManagerClient
> | null = null;

async function getSecretsManagerClient() {
  if (_smClient) return _smClient;
  const { SecretsManagerClient } =
    await import("@aws-sdk/client-secrets-manager");
  _smClient = new SecretsManagerClient({});
  return _smClient;
}

// Runtime cache for low-traffic secrets fetched at request time.
// Keyed by secretId, value = { json, cachedAt }. TTL short enough that a
// real rotation surfaces within a few minutes without hammering SM.
const _secretCache = new Map<string, { value: string; cachedAt: number }>();
const SECRET_TTL_MS = 5 * 60 * 1000;

/**
 * Fetch a secret string at request time. Caches for 5 minutes.
 * Used for workspace OAuth config and internal API key — both are low
 * traffic and should not gate ECS task start.
 *
 * Returns null if the secret does not exist or is empty. Caller is
 * responsible for surfacing a user-friendly "not configured" message.
 */
export async function getSecretString(
  secretId: string,
): Promise<string | null> {
  const cached = _secretCache.get(secretId);
  if (cached && Date.now() - cached.cachedAt < SECRET_TTL_MS) {
    return cached.value;
  }

  const { GetSecretValueCommand, ResourceNotFoundException } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();

  try {
    const resp = await client.send(
      new GetSecretValueCommand({ SecretId: secretId }),
    );
    const value = resp.SecretString ?? null;
    if (value) {
      _secretCache.set(secretId, { value, cachedAt: Date.now() });
    }
    return value;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return null;
    log.error("Failed to read secret", {
      secretId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Fetch + parse a JSON secret at request time. Returns null if missing or
 * unparseable. Cached via getSecretString.
 */
export async function getSecretJson<T = Record<string, unknown>>(
  secretId: string,
): Promise<T | null> {
  const raw = await getSecretString(secretId);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    log.warn("Secret is not valid JSON — treating as unconfigured", {
      secretId,
    });
    return null;
  }
}

function workspaceSecretDescription(
  ownerEmail: string,
  kind: WorkspaceTokenKind,
): string {
  if (kind === "chat_cleanup") {
    return `Google Chat refresh token (session cleanup only) for ${ownerEmail}`;
  }
  return kind === "user_account"
    ? `Google Workspace refresh token (user account) for ${ownerEmail}`
    : `Google Workspace refresh token (agent account) for agent of ${ownerEmail}`;
}

async function putRefreshTokenSecret(
  secretId: string,
  secretString: string,
  message = "Refresh token stored in Secrets Manager",
): Promise<string | null> {
  const { PutSecretValueCommand } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  const response = await client.send(
    new PutSecretValueCommand({
      SecretId: secretId,
      SecretString: secretString,
    }),
  );
  _secretCache.delete(secretId);
  log.info(message, { secretId });
  return response.ARN ?? (await describeArn(secretId));
}

async function createRefreshTokenSecret(
  secretId: string,
  secretString: string,
  ownerEmail: string,
  kind: WorkspaceTokenKind,
  environment: string,
): Promise<string | null> {
  const { CreateSecretCommand } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  try {
    const response = await client.send(
      new CreateSecretCommand({
        Name: secretId,
        SecretString: secretString,
        Description: workspaceSecretDescription(ownerEmail, kind),
        Tags: [
          { Key: "Environment", Value: environment },
          { Key: "ManagedBy", Value: "aistudio" },
          { Key: "OwnerEmail", Value: ownerEmail },
        ],
      }),
    );
    log.info("Refresh token secret created in Secrets Manager", { secretId });
    return response.ARN ?? (await describeArn(secretId));
  } catch (error) {
    if (error instanceof Error && error.name === "ResourceExistsException") {
      return putRefreshTokenSecret(
        secretId,
        secretString,
        "Refresh token stored after concurrent secret creation",
      );
    }
    log.error("Failed to create refresh token secret in Secrets Manager", {
      secretId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Store the refresh token in AWS Secrets Manager.
 *
 * In production, writes to psd-agent-creds/{env}/user/{email}/google-workspace.
 * In local dev, this is a no-op (refresh tokens are not stored locally).
 *
 * Returns the **real** Secrets Manager ARN as reported by AWS. ARNs always
 * end in a 6-char random suffix (e.g. `…:secret:name-AbCdEf`); we used to
 * construct one from `arn:aws:secretsmanager:<region>:<account>:secret:<name>`
 * which never resolved correctly in the AWS Console. Always use the value
 * returned from this function rather than building one yourself.
 *
 * Returns null only when running in local dev (no SM call made).
 */
export async function storeRefreshToken(
  ownerEmail: string,
  tokenData: WorkspaceTokenData,
  kind: WorkspaceTokenKind = "agent_account",
): Promise<string | null> {
  const secretId = workspaceSecretId(ownerEmail, kind);
  const environment =
    process.env.ENVIRONMENT ?? process.env.DEPLOY_ENVIRONMENT ?? "dev";

  // Skip Secrets Manager in local development.
  if (process.env.NODE_ENV === "development") {
    log.info("Local dev mode — skipping Secrets Manager write", { secretId });
    return null;
  }

  const { ResourceNotFoundException } =
    await import("@aws-sdk/client-secrets-manager");
  const secretString = JSON.stringify(tokenData);

  try {
    return await putRefreshTokenSecret(secretId, secretString);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      return createRefreshTokenSecret(
        secretId,
        secretString,
        ownerEmail,
        kind,
        environment,
      );
    }
    log.error("Failed to store refresh token in Secrets Manager", {
      secretId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/**
 * Defensive ARN lookup: falls back to DescribeSecret when the AWS SDK's
 * Put/Create response unexpectedly omits ARN. Empirically this hasn't
 * happened, but the SDK types mark ARN optional, so handle it.
 */
async function describeArn(secretId: string): Promise<string | null> {
  const { DescribeSecretCommand } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();
  const resp = (await client.send(
    new DescribeSecretCommand({ SecretId: secretId }),
  )) as {
    ARN?: string;
  };
  return resp.ARN ?? null;
}

/**
 * Delete the per-user Google Workspace refresh token secret. Called when a
 * user is removed from the system so AWS Secrets Manager doesn't accumulate
 * orphan entries containing stale OAuth refresh tokens.
 *
 * We use ForceDeleteWithoutRecovery: there is no scenario where we want a
 * deleted user's refresh token to remain recoverable for the standard 7-day
 * recovery window — the deletion is intentional and the token authorizes
 * access to a real Google account.
 *
 * Returns true if the secret was deleted, false if it didn't exist.
 * In local dev this is a no-op and always returns false.
 */
export async function deleteWorkspaceSecret(
  ownerEmail: string,
  kind: WorkspaceTokenKind = "agent_account",
): Promise<boolean> {
  const secretId = workspaceSecretId(ownerEmail, kind);

  if (process.env.NODE_ENV === "development") {
    return false;
  }

  const { DeleteSecretCommand, ResourceNotFoundException } =
    await import("@aws-sdk/client-secrets-manager");
  const client = await getSecretsManagerClient();

  try {
    await client.send(
      new DeleteSecretCommand({
        SecretId: secretId,
        ForceDeleteWithoutRecovery: true,
      }),
    );
    log.info("Workspace refresh token secret deleted", { secretId, kind });
    return true;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) {
      // No secret to delete — user never connected this slot. Not an error.
      return false;
    }
    log.error("Failed to delete workspace refresh token secret", {
      secretId,
      kind,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/**
 * Delete every refresh-token slot for a user. Used by the user-deletion path so
 * no slot lingers as an orphan secret. Each slot is deleted independently;
 * a failure on one doesn't block the other.
 */
export async function deleteAllWorkspaceSecrets(ownerEmail: string): Promise<{
  agent_account: boolean;
  user_account: boolean;
  chat_cleanup: boolean;
}> {
  const results = await Promise.allSettled([
    deleteWorkspaceSecret(ownerEmail, "agent_account"),
    deleteWorkspaceSecret(ownerEmail, "user_account"),
    deleteWorkspaceSecret(ownerEmail, "chat_cleanup"),
  ]);
  return {
    agent_account: results[0].status === "fulfilled" ? results[0].value : false,
    user_account: results[1].status === "fulfilled" ? results[1].value : false,
    chat_cleanup: results[2].status === "fulfilled" ? results[2].value : false,
  };
}
