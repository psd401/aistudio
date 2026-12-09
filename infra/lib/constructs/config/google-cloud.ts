import { Construct } from 'constructs';

/**
 * The Google Cloud identifiers this deployment federates with: the project
 * number of the project that holds the `aws-agent-broker` workload identity
 * pool, the Vertex AI project per environment, and the service accounts AWS
 * roles impersonate. None is a secret, but each names a district cloud
 * project, and standards/22 Part E keeps cloud project ids and numbers out of
 * a public repository. They are tenant configuration, like `chatIngress`.
 *
 * The real values live in git-ignored `infra/cdk.local.json` (shape:
 * `infra/cdk.local.example.json`; see docs/DEPLOYMENT.md), which
 * `bin/infra.ts` loads and requires, so a real synth never runs without them.
 * A stack built without that context (unit tests) gets the example values
 * below. The Google-side trust for each value is in psd401/psd-gcp-infra.
 */
export interface GoogleCloudConfig {
  /** Project number of the project that holds the `aws-agent-broker` pool. */
  readonly wifPoolProjectNumber: string;
  /** Vertex AI project id per environment (`GOOGLE_VERTEX_PROJECT_ID`). */
  readonly vertexProjectIds: Readonly<Record<string, string>>;
  /** Google Chat app service account per environment. */
  readonly chatServiceAccounts: Readonly<Record<string, string>>;
  /** The shared, read-only Workspace groups reader. */
  readonly directoryReaderServiceAccount: string;
  /** The Shared Drive content-sync reader. */
  readonly contentSyncServiceAccount: string;
}

export const GOOGLE_CLOUD_CONTEXT_KEY = 'googleCloud';

export const EXAMPLE_GOOGLE_CLOUD_CONFIG: GoogleCloudConfig = Object.freeze({
  wifPoolProjectNumber: '000000000000',
  vertexProjectIds: Object.freeze({
    dev: 'example-vertex-dev',
    staging: 'example-vertex-staging',
    prod: 'example-vertex-prod',
  }),
  chatServiceAccounts: Object.freeze({
    dev: 'chat-app-dev@example-chat-dev.iam.gserviceaccount.com',
    prod: 'chat-app@example-chat-prod.iam.gserviceaccount.com',
  }),
  directoryReaderServiceAccount:
    'directory-reader@example-tooling.iam.gserviceaccount.com',
  contentSyncServiceAccount:
    'content-sync@example-broker.iam.gserviceaccount.com',
});

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isStringMap = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' &&
  value !== null &&
  Object.values(value).length > 0 &&
  Object.values(value).every(nonEmpty);

/** Throws, naming each bad field, unless `value` is a complete config. */
export function assertGoogleCloudConfig(
  value: unknown,
): asserts value is GoogleCloudConfig {
  const config = (value ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (!nonEmpty(config.wifPoolProjectNumber) || !/^\d+$/u.test(config.wifPoolProjectNumber)) {
    problems.push('wifPoolProjectNumber (digits)');
  }
  if (!isStringMap(config.vertexProjectIds)) problems.push('vertexProjectIds');
  if (!isStringMap(config.chatServiceAccounts)) problems.push('chatServiceAccounts');
  if (!nonEmpty(config.directoryReaderServiceAccount)) {
    problems.push('directoryReaderServiceAccount');
  }
  if (!nonEmpty(config.contentSyncServiceAccount)) {
    problems.push('contentSyncServiceAccount');
  }
  if (problems.length > 0) {
    throw new Error(
      `CDK context ${GOOGLE_CLOUD_CONTEXT_KEY} is missing or invalid: ${problems.join(', ')}. ` +
        'Set it in infra/cdk.local.json (shape: infra/cdk.local.example.json).',
    );
  }
}

/** The deployment's config, or the example values when no context is set. */
export function googleCloudConfig(scope: Construct): GoogleCloudConfig {
  const value: unknown = scope.node.tryGetContext(GOOGLE_CLOUD_CONTEXT_KEY);
  if (value === undefined) return EXAMPLE_GOOGLE_CLOUD_CONFIG;
  assertGoogleCloudConfig(value);
  return value;
}

/** Audience for one provider in the `aws-agent-broker` pool. */
export function wifAudience(config: GoogleCloudConfig, providerId: string): string {
  return (
    `//iam.googleapis.com/projects/${config.wifPoolProjectNumber}/locations/global/` +
    `workloadIdentityPools/aws-agent-broker/providers/${providerId}`
  );
}
