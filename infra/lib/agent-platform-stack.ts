import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as apigwv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as customResources from 'aws-cdk-lib/custom-resources';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { execSync } from 'node:child_process';
// ALPHA CDK CONSTRUCT: @aws-cdk/aws-bedrock-agentcore-alpha has no API stability
// guarantee and may introduce breaking changes on any release. Version is pinned
// (not caret) in infra/package.json. Review changelog before upgrading.
import * as agentcore from '@aws-cdk/aws-bedrock-agentcore-alpha';
import {
  VPCProvider,
  IEnvironmentConfig,
} from './constructs';
import { ServiceRoleFactory, usGuardrailProfileArns } from './constructs/security';
import { AGENT_LAMBDA_RUNTIME } from './constructs/compute/lambda-construct';
import { HyperframesRenderFunction } from './constructs/compute/hyperframes-render-function';
import { AgentMediaFunction } from './constructs/compute/agent-media-function';
import { validatedFs } from "./validated-fs";
import { parseBundledSkillFrontmatter } from './bundled-skill-manifest';
import { googleCloudConfig, wifAudience } from './constructs/config/google-cloud';

export interface AgentPlatformStackProps extends cdk.StackProps {
  environment: 'dev' | 'staging' | 'prod';
  config: IEnvironmentConfig;
  /** Aurora database resource ARN from DatabaseStack */
  databaseResourceArn: string;
  /** Aurora database secret ARN from DatabaseStack */
  databaseSecretArn: string;
  /** Bedrock Guardrail ARN from GuardrailsStack */
  guardrailArn: string;
  /** Bedrock Guardrail ID from GuardrailsStack */
  guardrailId: string;
  /** Bedrock Guardrail version — use 'DRAFT' for dev, a published version number for prod */
  guardrailVersion?: string;
  /** Aurora cluster endpoint hostname for direct PostgreSQL connection */
  databaseHost: string;
  /** Aurora database name (default: 'aistudio') — sourced from CDK props for consistency */
  databaseName?: string;
  /** Email for alarm notifications (DLQ, Lambda errors). If omitted, alarms fire but don't notify. */
  alertEmail?: string;
  /** Comma-separated email domains allowed to send messages (default: 'psd401.net') */
  allowedDomains?: string;
  /**
   * Base URL of the Next.js app (e.g. `https://dev.aistudio.psd401.ai`).
   * Used by the psd-workspace skill (#912) to call /api/agent/consent-link.
   * Optional for backwards-compat; the skill fails closed with a clear error
   * if the caller tries to mint a consent URL without this set.
   */
  appBaseUrl?: string;
}

const ATRIUM_SERVICE_USER_SUB: string = 'service-account:psd-atrium-agent';
const AISTUDIO_MCP_SERVICE_USER_SUB: string =
  'service-account:psd-aistudio-agent';

interface ChatIngressConfig {
  audience?: string;
  serviceAccountEmail?: string;
  serviceAccountSubject?: string;
  subscription?: string;
  /** Where Chat sends button clicks. Empty when there is no ingress. */
  clickTopic: string;
  configured: boolean;
}

interface BundledSkillManifestEntry {
  name: string;
  summary: string;
  description?: string;
  allowedTools: string[];
  sourceHash: string;
  imageTag: string;
}

const RETIRED_BUNDLED_SKILL_NAMES = ['psd-classified-evaluation'] as const;

/**
 * AgentPlatformStack - Foundational infrastructure for the PSD AI Agent Platform
 *
 * Creates:
 * - AgentCore Runtime with ECR-based container image
 * - ECR repository for the agent Docker image
 * - S3 bucket for agent workspaces (S3 Files enabled, per-user prefixes)
 * - DynamoDB tables for user identity mapping and organizational signals
 * - EventBridge rules for agent cron jobs (disabled until Cron Lambda exists)
 * - IAM roles for AgentCore execution, Router Lambda, and Cron Lambda
 * - SSM parameters for cross-stack references
 *
 * References (not creates):
 * - VPC from DatabaseStack via VPCProvider
 * - Aurora cluster via imported ARNs
 * - Guardrails via imported ARN
 */
/**
 * Router queue redrive limit. Owned here and passed to the Lambda, which uses
 * it to tell a retry from the final attempt. Two copies of this number meant
 * changing one silently mis-reported (or stopped reporting) dead-lettered
 * Chat turns.
 */
const ROUTER_QUEUE_MAX_RECEIVE_COUNT = 3;

// Keyless Google Chat app auth (#1989): AWS → Google workload identity
// federation replaces the service-account JSON key that lived in
// `psd-agent-google-sa-{env}`. The `chat-app` provider in the
// `aws-agent-broker` pool (its project number is tenant config: googleCloud in
// infra/cdk.local.json)
// trusts ONLY the Chat-calling roles below, and each env's Chat app service
// account grants workloadIdentityUser to that env's roles — both defined in
// psd401/psd-gcp-infra chat-app-wif.tf. Renaming any of these roles, or adding
// a new Chat caller, needs a matching change there first or Chat posts fail
// closed:
//   psd-agent-router-execution-role-{env}         (router Lambda)
//   psd-agent-cron-execution-role-{env}           (cron Lambda)
//   psd-agent-triage-worker-execution-role-{env}  (triage worker Lambda)
//   psd-agent-triage-digest-execution-role-{env}  (triage digest Lambda)
//   psd-agent-job-runner-task-role-{env}          (job-runner Fargate task)
/** Env vars every Chat-posting compute unit needs for google-chat-wif.ts. */
function googleChatAuthEnvironment(
  scope: Construct,
  environment: AgentPlatformStackProps['environment'],
): Record<string, string> {
  const config = googleCloudConfig(scope);
  // Each env's Chat app service account comes from googleCloud
  // .chatServiceAccounts. No staging Chat app exists and infra/bin/infra.ts
  // instantiates no staging stack, so a staging synth fails closed here.
  const serviceAccountEmail = config.chatServiceAccounts[environment];
  if (!serviceAccountEmail) {
    throw new Error(
      `No Google Chat app service account is defined for "${environment}". ` +
        'Add it to googleCloud.chatServiceAccounts in infra/cdk.local.json and grant its WIF trust in ' +
        'psd401/psd-gcp-infra chat-app-wif.tf before deploying.',
    );
  }
  return {
    GOOGLE_CHAT_WIF_AUDIENCE: wifAudience(config, 'chat-app'),
    GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL: serviceAccountEmail,
  };
}

class AgentPlatformBuildResources {
  ecrRepository!: ecr.Repository;
  workspaceBucket!: s3.Bucket;
  hyperframesRenderFunction!: HyperframesRenderFunction;
  agentMediaFunction!: AgentMediaFunction;
  usersTable!: dynamodb.Table;
  signalsTable!: dynamodb.Table;
  messageDedupTable!: dynamodb.Table;
  sessionLocksTable!: dynamodb.Table;
  triageTable!: dynamodb.Table;
  bedrockApiUser!: iam.User;
  bedrockApiKeySecret!: secretsmanager.Secret;
  agentAlarmTopic?: sns.Topic;
  /**
   * Every topic an agent alarm must publish to. ALWAYS contains the shared
   * monitoring topic, which is why it exists separately from agentAlarmTopic.
   */
  agentAlarmTargets: sns.ITopic[];
  runtime?: agentcore.Runtime;
  agentCoreExecutionRole!: iam.Role;
  routerLambdaRole!: iam.Role;
  cronLambdaRole!: iam.Role;
  routerLambda!: lambda.Function;
  mintLambda!: lambda.Function;
  mintLambdaRole!: iam.Role;
  routerQueue!: sqs.Queue;
  triageDigestFunctionName!: string;
  cronFunctionName!: string;
  skillBuilderFunctionName!: string;
  vpc!: ec2.IVpc;
  interAgentTable!: dynamodb.Table;
  schedulesTable!: dynamodb.Table;
  threadSessionsTable!: dynamodb.Table;
  googleOAuthClientSecret!: secretsmanager.Secret;
  plaudOAuthClientSecret!: secretsmanager.Secret;
  canvaOAuthClientSecret!: secretsmanager.Secret;
  atriumContentApiKeySecret!: secretsmanager.Secret;
  aistudioMcpApiKeySecret!: secretsmanager.Secret;
  agentInternalApiKeySecret!: secretsmanager.Secret;
  agentInvocationSigningSecret!: secretsmanager.Secret;
  agentAsyncDlq!: sqs.Queue;
  cronReconciliationQueue!: sqs.Queue;
  cronLogGroup!: logs.LogGroup;
  cronLambda!: lambda.Function;
  scheduleTargetBackfillLambda!: lambda.Function;
  scheduleGroup!: scheduler.CfnScheduleGroup;
  schedulerInvokeRole!: iam.Role;
  routerDlq!: sqs.Queue;
  routerLogGroup!: logs.LogGroup;
  jobLogGroup!: logs.LogGroup;
  agentBuildTag!: string;
  triageWorkDlq!: sqs.Queue;
  triageWorkQueue!: sqs.Queue;
  triageWorkerRole!: iam.Role;
  triageLambdaCode!: lambda.Code;
  alarmTopic?: sns.Topic;
  failureMetricNamespace!: string;
  dbSecret!: secretsmanager.ISecret;
}

/**
 * Attach every agent-alarm notification target to one alarm.
 *
 * Always use this instead of `addAlarmAction(new SnsAction(agentAlarmTopic))`.
 * The dedicated topic is optional and its email subscription has silently
 * disappeared in prod before; the shared monitoring topic is the one that has
 * a confirmed subscriber. A site that wires only the dedicated topic is a site
 * that can go quiet without anyone noticing.
 */
export function notifyAgentAlarm(
  alarm: cloudwatch.Alarm,
  resources: AgentPlatformBuildResources,
): void {
  // `?? []` here used to make an alarm created before the targets exist
  // silently receive NO actions: it synthesized, deployed, and notified
  // nobody — the precise failure this whole area was rewritten to end. The
  // list always contains the shared monitoring topic, so empty can only mean
  // "called too early". Fail at synth instead of in production.
  if (!resources.agentAlarmTargets?.length) {
    throw new Error(
      `notifyAgentAlarm called before agentAlarmTargets was populated ` +
      `(alarm: ${alarm.node.id}). Alarm wiring must run after ` +
      `createOAuthSecretsAndAlarmInfrastructure.`,
    );
  }
  for (const topic of resources.agentAlarmTargets) {
    alarm.addAlarmAction(new cloudwatchActions.SnsAction(topic));
  }
}

/** Cron may set or clear the two attributes that pause a job, nothing else. */
function scheduleSignInPausePolicy(schedulesTableArn: string): iam.PolicyDocument {
  return new iam.PolicyDocument({
    statements: [new iam.PolicyStatement({
      sid: 'ScheduleSignInPause',
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:UpdateItem'],
      resources: [schedulesTableArn],
      conditions: {
        'ForAllValues:StringEquals': {
          'dynamodb:Attributes': [
            'userId',
            'scheduleId',
            'signInNeeded',
            'goalStopped',
          ],
        },
        StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
      },
    })],
  });
}

export class AgentPlatformStack extends cdk.Stack {
  /** ECR repository for agent Docker images */
  public readonly ecrRepository: ecr.Repository;
  /** S3 bucket for agent workspaces */
  public readonly workspaceBucket: s3.Bucket;
  /** Container-image Lambda that renders HyperFrames compositions to MP4 (#1175) */
  public readonly hyperframesRenderFunction: HyperframesRenderFunction;
  public readonly agentMediaFunction: AgentMediaFunction;
  /** DynamoDB table for user identity mapping */
  public readonly usersTable: dynamodb.Table;
  /** DynamoDB table for organizational signals (Nervous System) */
  public readonly signalsTable: dynamodb.Table;
  /** DynamoDB table for Chat message idempotency (dedup of retries) */
  public readonly messageDedupTable: dynamodb.Table;
  public readonly sessionLocksTable: dynamodb.Table;
  /** DynamoDB table for per-user email triage state (Phase 1 of email triage feature) */
  public readonly triageTable: dynamodb.Table;
  /** IAM user that owns the Bedrock API key (service-specific credential) */
  public readonly bedrockApiUser: iam.User;
  /** Secrets Manager secret carrying the Bedrock API key for Mantle auth */
  public readonly bedrockApiKeySecret: secretsmanager.Secret;
  /** SNS topic for platform alarms (DLQ, API key expiry, etc.) */
  public readonly agentAlarmTopic?: sns.Topic;
  /** AgentCore Runtime (undefined until an image is pushed to ECR) */
  public readonly runtime?: agentcore.Runtime;
  /** AgentCore execution IAM role */
  public readonly agentCoreExecutionRole: iam.Role;
  /** Router Lambda IAM role */
  public readonly routerLambdaRole: iam.Role;
  /** Cron Lambda IAM role */
  public readonly cronLambdaRole: iam.Role;
  /** Router Lambda function */
  public readonly routerLambda: lambda.Function;
  /**
   * Deployment migration function. The frontend stack invokes it only after
   * the lock-aware ECS service has reached steady state.
   */
  public readonly scheduleTargetBackfillFunction: lambda.Function;
  /**
   * Isolated mint Lambda (#1232) — the SOLE AWS principal the GCP WIF provider
   * trusts. Houses the DWD token broker + provisioning-sheet writer so a frontend
   * compromise can never reach the WIF credential / signJwt an arbitrary sub.
   */
  public readonly mintLambda: lambda.Function;
  /** Mint Lambda IAM role — the intended WIF principal (stable, deterministic ARN). */
  public readonly mintLambdaRole: iam.Role;
  /** SQS queue for Google Chat Pub/Sub messages */
  public readonly routerQueue: sqs.Queue;

  constructor(scope: Construct, id: string, props: AgentPlatformStackProps) {
    super(scope, id, props);

    this.validateProps(props);
    const resources = new AgentPlatformBuildResources();
    resources.triageDigestFunctionName =
      `psd-agent-triage-digest-${props.environment}`;
    resources.cronFunctionName = `psd-agent-cron-${props.environment}`;
    resources.skillBuilderFunctionName =
      `psd-agent-skill-builder-${props.environment}`;
    resources.vpc = VPCProvider.getOrCreate(
      this,
      props.environment,
      props.config,
    );

    this.createCoreStorageResources(props, resources);
    this.createDataTables(props, resources);
    this.createPrimaryCredentials(props, resources);
    this.createOAuthSecretsAndAlarmInfrastructure(props, resources);
    this.createBedrockKeyManager(props, resources);
    this.createAtriumKeyBootstrap(props, resources);
    this.createMcpKeyBootstrap(props, resources);
    this.createAgentCoreRole(props, resources);
    this.createLambdaRoles(props, resources);
    // Cron and background jobs both enqueue durable Chat deliveries onto the
    // router queue. Construct the queue before either consumer is wired so
    // their environment variables and least-privilege grants never dereference
    // an uninitialized resource during synth.
    this.createRouterQueues(props, resources);
    this.createAgentRuntimeAndPolicies(props, resources);
    this.createSkillBuilder(props, resources);
    this.createCronAndScheduler(props, resources);
    resources.scheduleTargetBackfillLambda =
      this.createScheduleTargetBackfill(props, resources);
    this.createTriageFoundation(props, resources);
    this.createTriageWorker(props, resources);
    this.createTriageDispatcher(props, resources);
    this.createTriageDigest(props, resources);
    this.createRouterLambda(props, resources);
    this.createMintLambda(props, resources);
    this.createJobRunner(props, resources);
    this.createChatIngress(props, resources);
    this.createBaseMonitoring(props, resources);
    this.createIterationMonitoring(props, resources);
    this.createHealthMonitor(props, resources);
    this.createNonceCleanup(props, resources);
    this.createPatternScanner(props, resources);
    this.createTelemetryPruner(props, resources);
    this.createBundledSkillInitializer(props, resources);
    this.createParameters(props, resources);
    this.createOutputs(resources);

    this.ecrRepository = resources.ecrRepository;
    this.workspaceBucket = resources.workspaceBucket;
    this.hyperframesRenderFunction = resources.hyperframesRenderFunction;
    this.agentMediaFunction = resources.agentMediaFunction;
    this.usersTable = resources.usersTable;
    this.signalsTable = resources.signalsTable;
    this.messageDedupTable = resources.messageDedupTable;
    this.sessionLocksTable = resources.sessionLocksTable;
    this.triageTable = resources.triageTable;
    this.bedrockApiUser = resources.bedrockApiUser;
    this.bedrockApiKeySecret = resources.bedrockApiKeySecret;
    this.agentAlarmTopic = resources.agentAlarmTopic;
    this.runtime = resources.runtime;
    this.agentCoreExecutionRole = resources.agentCoreExecutionRole;
    this.routerLambdaRole = resources.routerLambdaRole;
    this.cronLambdaRole = resources.cronLambdaRole;
    this.routerLambda = resources.routerLambda;
    this.scheduleTargetBackfillFunction =
      resources.scheduleTargetBackfillLambda;
    this.mintLambda = resources.mintLambda;
    this.mintLambdaRole = resources.mintLambdaRole;
    this.routerQueue = resources.routerQueue;
  }

  private validateProps(props: AgentPlatformStackProps): void {
    if (!props.guardrailArn) {
      throw new Error('AgentPlatformStack: guardrailArn is required');
    }
    if (!props.databaseResourceArn) {
      throw new Error('AgentPlatformStack: databaseResourceArn is required');
    }
    if (!props.databaseSecretArn) {
      throw new Error('AgentPlatformStack: databaseSecretArn is required');
    }
  }

  private createCoreStorageResources(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 2. ECR Repository
    // =====================================================================
    resources.ecrRepository = new ecr.Repository(this, 'AgentBaseRepository', {
      repositoryName: `psd-agent-base-${environment}`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: environment !== 'prod',
      lifecycleRules: [
        {
          description: 'Keep last 10 images',
          maxImageCount: 10,
          rulePriority: 1,
        },
      ],
    });

    cdk.Tags.of(resources.ecrRepository).add('Environment', environment);
    cdk.Tags.of(resources.ecrRepository).add('ManagedBy', 'cdk');

    // =====================================================================
    // 3. S3 Bucket — Agent Workspaces
    // =====================================================================
    resources.workspaceBucket = new s3.Bucket(this, 'AgentWorkspaceBucket', {
      bucketName: `psd-agents-${environment}-${cdk.Aws.ACCOUNT_ID}`,
      // BlockPublicAcls + IgnorePublicAcls keep ACL-driven public access
      // forbidden. BlockPublicPolicy and RestrictPublicBuckets are FALSE so
      // the resource policy below can grant unauthenticated GetObject on
      // the single `public-images/*` prefix.
      //
      // Since #2034 that prefix is OPT-IN ONLY: every agent output (audio,
      // images, video, files, morning-brief podcasts) is delivered privately
      // to the requester's Drive by default, and a skill writes here only on
      // `--to public --public-confirmed`, after the user said yes to a link
      // anyone can open. No default path writes to it. The carve-out itself
      // dates from #934, where presigned URLs signed with AgentCore's STS
      // session credentials failed with `InvalidToken` in chat clients — a
      // transport workaround, never a privacy decision. Closing the prefix
      // entirely (BlockPublicPolicy/RestrictPublicBuckets = true and no
      // statement) is the next step once no opt-in public use remains.
      blockPublicAccess: new s3.BlockPublicAccess({
        blockPublicAcls: true,
        ignorePublicAcls: true,
        blockPublicPolicy: false,
        restrictPublicBuckets: false,
      }),
      // SSE-S3 chosen over SSE-KMS: workspace data is agent-generated artifacts
      // (not direct student PII). KMS adds ~$1/mo per key + $0.03/10k API calls.
      // Upgrade to SSE-KMS with dedicated key if student data is stored here.
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      enforceSSL: true,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: environment !== 'prod',
      lifecycleRules: [
        {
          id: 'expire-unverified-upload-staging',
          prefix: '.upload-staging/',
          expiration: cdk.Duration.days(1),
          noncurrentVersionExpiration: cdk.Duration.days(1),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        {
          id: 'expire-public-artifacts',
          prefix: 'public-images/',
          expiration: cdk.Duration.days(30),
          noncurrentVersionExpiration: cdk.Duration.days(7),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        {
          // PRIVATE staging for rendered HyperFrames MP4s (#2034). The render
          // Lambda writes here and returns a 15-minute presigned GET; the
          // agent skill moves the bytes to Drive straight away. Nothing needs
          // to outlive the turn, so a day is generous.
          id: 'expire-agent-renders',
          prefix: 'agent-renders/',
          expiration: cdk.Duration.days(1),
          noncurrentVersionExpiration: cdk.Duration.days(1),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        {
          // Recordings and conversions in `<owner>/.media-scratch/`. The skill
          // deletes them when the job ends; this catches a job that died.
          id: 'expire-media-scratch',
          tagFilters: { Scope: 'media-scratch' },
          expiration: cdk.Duration.days(1),
          noncurrentVersionExpiration: cdk.Duration.days(1),
        },
        {
          id: 'cleanup-private-workspace-versions',
          tagFilters: { Scope: 'private' },
          noncurrentVersionExpiration: cdk.Duration.days(30),
          // NO abortIncompleteMultipartUploadAfter here. S3 rejects the
          // combination outright — "AbortIncompleteMultipartUpload cannot be
          // specified with Tags" — because an in-flight multipart upload has
          // no object tags yet (tags are applied on completion), so a
          // tag-filtered rule could never match one. CloudFormation surfaces
          // this as an InvalidRequest that fails the whole stack update.
        },
        {
          id: 'cleanup-checkpoint-control-versions',
          tagFilters: { Scope: 'checkpoint' },
          noncurrentVersionExpiration: cdk.Duration.days(30),
          // Checkpoint manifests, anchors, and finalization records remain
          // durable at their current version. Only superseded control-plane
          // versions age out after the recovery window. As with the private
          // tag-filtered rule above, this rule intentionally carries no
          // multipart-abort action because S3 rejects that combination.
        },
        {
          // Bucket-wide abort of abandoned multipart uploads, with no prefix
          // or tag filter so it is a legal home for the action the rule above
          // cannot carry. Keeps the cleanup intent that the tag-filtered rule
          // was reaching for.
          id: 'abort-abandoned-multipart-uploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
      // S3 Intelligent Tiering reduces storage cost for long-lived private
      // workspace memory. Public/staging data use the explicit expirations.
      // Archive Access (90d): objects retrievable in minutes.
      // Deep Archive (180d): objects require a Restore request (12-48 hours).
      // If ad-hoc access to older workspace data is needed (audits, replays),
      // either remove deepArchiveAccessTierTime or plan for restore latency.
      intelligentTieringConfigurations: [
        {
          name: 'agent-workspace-tiering',
          archiveAccessTierTime: cdk.Duration.days(90),
          deepArchiveAccessTierTime: cdk.Duration.days(180),
        },
      ],
    });

    cdk.Tags.of(resources.workspaceBucket).add('Environment', environment);
    cdk.Tags.of(resources.workspaceBucket).add('ManagedBy', 'cdk');

    // Public-read carve-out for EXPLICIT, user-confirmed public links only
    // (#2034). The storage broker's `publish` operation is the one writer, and
    // the skills reach it only with `--to public --public-confirmed`; every
    // default delivery path is private (Drive, or a private Atrium artifact).
    // Anyone holding a URL here can fetch it with no sign-in, and the
    // `expire-public-artifacts` rule deletes it after 30 days. Other prefixes
    // in the bucket remain private (no other allow-public statements exist).
    // The chat-chart skill still publishes Chat-card chart PNGs here by
    // default because Google Chat fetches card images anonymously — see #2034.
    resources.workspaceBucket.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'PublicReadOnPublicImagesPrefix',
      effect: iam.Effect.ALLOW,
      principals: [new iam.AnyPrincipal()],
      actions: ['s3:GetObject'],
      resources: [`${resources.workspaceBucket.bucketArn}/public-images/*`],
    }));

    // =====================================================================
    // 3b. HyperFrames render Lambda (#1175)
    // =====================================================================
    // Container-image Lambda bundling headless Chromium + FFmpeg + the upstream
    // `hyperframes` CLI. The psd-hyperframes agent skill invokes it synchronously
    // to turn an HTML/CSS/JS composition into an MP4, staged under the PRIVATE
    // `agent-renders/` prefix and moved to the requester's Drive by the skill
    // (#2034). The native render stack
    // lives here, NEVER in the agent image (AgentCore's overlay-mount
    // snapshotter cannot carry Chromium/FFmpeg). The InvokeFunction grant +
    // HYPERFRAMES_RENDER_FUNCTION runtime env var are wired into the AgentCore
    // execution role and runtimeEnvVars blocks below.
    resources.hyperframesRenderFunction = new HyperframesRenderFunction(this, 'HyperframesRender', {
      environment,
      functionName: `psd-hyperframes-render-${environment}`,
      workspaceBucket: resources.workspaceBucket,
      region: this.region,
      account: this.account,
    });

    // agent-media (#1738): HTML-to-PDF, ffmpeg transcode/probe and Transcribe.
    // A SEPARATE function from the renderer above even though both carry
    // Chromium and FFmpeg — the renderer's role may touch only the
    // `agent-renders/` staging prefix, while this one reads and writes owners'
    // PRIVATE workspace prefixes and is explicitly denied public-images/. Merging them would
    // widen a production role to save an image.
    resources.agentMediaFunction = new AgentMediaFunction(this, 'AgentMedia', {
      environment,
      functionName: `psd-agent-media-${environment}`,
      workspaceBucket: resources.workspaceBucket,
      region: this.region,
      account: this.account,
    });
  }

  private createDataTables(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 4. DynamoDB Tables
    // =====================================================================

    // 4a. Agent Users table — user identity mapping
    resources.usersTable = new dynamodb.Table(this, 'AgentUsersTable', {
      tableName: `psd-agent-users-${environment}`,
      partitionKey: { name: 'googleIdentity', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    // GSI on department for admin queries
    resources.usersTable.addGlobalSecondaryIndex({
      indexName: 'department-index',
      partitionKey: { name: 'department', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI on email for cross-user agent invocation (@agent:username resolution)
    // and schedule identity self-heal (resolving googleIdentity from email)
    resources.usersTable.addGlobalSecondaryIndex({
      indexName: 'email-index',
      partitionKey: { name: 'email', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    cdk.Tags.of(resources.usersTable).add('Environment', environment);
    cdk.Tags.of(resources.usersTable).add('ManagedBy', 'cdk');

    // 4b. Agent Signals table — Organizational Nervous System (Phase 2-3, create now)
    // TTL enabled on 'expiresAt' attribute for automatic cleanup of stale signals.
    // Application code must set 'expiresAt' (epoch seconds) on each item.
    resources.signalsTable = new dynamodb.Table(this, 'AgentSignalsTable', {
      tableName: `psd-agent-signals-${environment}`,
      partitionKey: { name: 'building', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'weekTopic', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    cdk.Tags.of(resources.signalsTable).add('Environment', environment);
    cdk.Tags.of(resources.signalsTable).add('ManagedBy', 'cdk');

    // 4c. Message Dedup table — idempotency guard for Chat → AgentCore.
    // Google Chat retries Pub/Sub deliveries when a bot is slow to ack, and
    // SQS may also redeliver under load. Without dedup, two invocations land
    // on the same OpenClaw session in parallel; OpenClaw rejects the second
    // with an empty fallback in ~135ms (observed). Conditional write keyed on
    // the immutable Chat message resource name (`spaces/X/messages/Y`)
    // collapses retries into one real invocation.
    //
    // TTL of 1 hour is plenty: a duplicate that arrives an hour after the
    // original is effectively a new request from the user's perspective.
    resources.messageDedupTable = new dynamodb.Table(this, 'AgentMessageDedupTable', {
      tableName: `psd-agent-message-dedup-${environment}`,
      partitionKey: { name: 'messageName', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.messageDedupTable).add('Environment', environment);
    cdk.Tags.of(resources.messageDedupTable).add('ManagedBy', 'cdk');

    // 4c-bis. Session Locks table — serializes concurrent invocations against
    // the same AgentCore session ID. AgentCore sticky-routes by session ID, so
    // two messages from the same user/space hit the same OpenClaw turn loop.
    // Without serialization, message #2 lands while #1 is mid-turn and gets
    // an empty response ("I processed your message but had no response.").
    // The router takes this lock before InvokeAgentRuntime and releases after.
    // TTL is a backstop: if a Lambda dies holding the lock, the row expires
    // ~14 min later (just under Lambda's 15-min timeout) so the next message
    // can proceed.
    resources.sessionLocksTable = new dynamodb.Table(this, 'AgentSessionLocksTable', {
      tableName: `psd-agent-session-locks-${environment}`,
      partitionKey: { name: 'sessionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.sessionLocksTable).add('Environment', environment);
    cdk.Tags.of(resources.sessionLocksTable).add('ManagedBy', 'cdk');

    // 4c-bis. Email Triage table — per-user state for the smart email
    // triage feature (Phase 1). One row per user; the row exists whether
    // or not the user has opted in (created lazily on first enable).
    //
    // Attributes (not enforced at the table level, but the consumer
    // expects):
    //   userEmail            string  (PK)
    //   enabled              bool
    //   enabledAt/disabledAt ISO ts
    //   classifierStartHistoryId string  (Gmail history cursor at enable)
    //   lastHistoryId        string  (cursor, updated every poll)
    //   lastPollAt           ISO ts
    //   labels               map<key,string>   (e.g. important → "@psd/Important")
    //   labelIdsByKey        map<key,string>   (Gmail label IDs, cached)
    //   rules                map<…>
    //   escalation           map<…>
    //   digestEnabled        bool
    //   digestTime           "HH:MM"
    //   digestTz             IANA tz
    //   digestScheduleArn    string  (EventBridge Scheduler entry, for delete)
    //   recentDecisions      list<map> (rolling 20 — SAMPLES, not counts)
    //   recentCorrections    list<map> (rolling 20)
    //   learnedPatterns      list<map> (sender hints, Phase 2)
    //   pendingSuggestions   list<map> (user-approvable rule changes)
    //   dismissedSuggestions list<string>
    //   appliedSuggestions   list<string>
    //   sweep                map<…>    (initial-inbox backfill progress)
    //   tasksMode            "none" | "invoke-agent"
    //   tasksNotifySuccess   bool
    //   recentTaskCreations  list<map> (rolling 20)
    //   taskGestureClaims    map<messageId, ISO ts>
    //   contentPreferences   list<map> (#1855, content-shape leanings)
    //   preferences          map<text, updatedAt> (#1855, user's own words)
    //   suggestPeopleRules   bool      (#1855, opt out of people suggestions)
    //   dailyStats           map<"YYYY-MM-DD", counters> (#1855)
    //   lastDigestAt         ISO ts    (#1855, bounds the digest window)
    //
    // `dailyStats` exists because `recentDecisions` is capped at 20: the
    // digest counted that buffer and so reported "20 messages sorted"
    // every single day regardless of the real volume (#1855).
    //
    // PITR ON: rules are user-curated and learned patterns accumulate over
    // weeks — losing them on accidental table deletion would be a real
    // regression. Pay-per-request keeps cost negligible at single-user
    // scale and elastic for the planned 1000-user rollout.
    resources.triageTable = new dynamodb.Table(this, 'AgentEmailTriageTable', {
      tableName: `psd-agent-triage-${environment}`,
      partitionKey: { name: 'userEmail', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.triageTable).add('Environment', environment);
    cdk.Tags.of(resources.triageTable).add('ManagedBy', 'cdk');

    // 4d. Inter-Agent Communication table — tracks agent-to-agent messages
    // for rate limiting and anti-loop detection. Uses TTL for automatic cleanup.
    // PITR enabled: this is an audit trail for governance enforcement, so
    // accidental table deletion should be recoverable even though TTL
    // expires individual rows after 2 hours.
    resources.interAgentTable = new dynamodb.Table(this, 'AgentInterAgentTable', {
      tableName: `psd-agent-interagent-${environment}`,
      partitionKey: { name: 'senderBotId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sentAt', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.interAgentTable).add('Environment', environment);
    cdk.Tags.of(resources.interAgentTable).add('ManagedBy', 'cdk');

    // 4e. Agent Schedules table — authoritative owner-bound schedule records.
    // Only the authenticated web broker writes this table and EventBridge
    // Scheduler. AgentCore submits specs without identity selectors; cron loads
    // and validates a versioned row before invoking or delivering anything.
    resources.schedulesTable = new dynamodb.Table(this, 'AgentSchedulesTable', {
      tableName: `psd-agent-schedules-${environment}`,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'scheduleId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.schedulesTable).add('Environment', environment);
    cdk.Tags.of(resources.schedulesTable).add('ManagedBy', 'cdk');

    // 4f. Thread → conversation-session map (#1891). A scheduled post (morning
    // brief, report, digest) is sent top-level by agent-cron and lives in its
    // own run transcript, so a staff member replying in that thread used to
    // land in the generic `space + thread` session and the agent could not see
    // the post it was being asked about. Cron writes one row per delivered
    // scheduled post; the router reads it and resolves the reply to that run's
    // conversation. Threads with no row keep today's key.
    //
    // It also holds one row per schedule: the Chat session its runs share.
    //
    // No PITR: every row is a TTL pointer that cron rewrites on the next run,
    // and losing one degrades to the old key or opens a new Chat session.
    resources.threadSessionsTable = new dynamodb.Table(this, 'AgentThreadSessionsTable', {
      tableName: `psd-agent-thread-sessions-${environment}`,
      partitionKey: { name: 'threadKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.threadSessionsTable).add('Environment', environment);
    cdk.Tags.of(resources.threadSessionsTable).add('ManagedBy', 'cdk');
  }

  private createPrimaryCredentials(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 4d. Bedrock API key — CDK-provisioned service-specific credential
    // =====================================================================
    // OpenClaw authenticates to Bedrock Mantle (the OpenAI-compatible
    // endpoint) with a Bearer token, which is an IAM "service-specific
    // credential" tied to a dedicated IAM user. The plumbing below makes
    // the whole lifecycle self-sufficient — no operator CLI step per env:
    //
    //   - IAM user       `psd-agent-bedrock-<env>` (CDK-managed)
    //   - Inline policy  scoped to bedrock:InvokeModel* on foundation models
    //   - Secret         `psd-agent-bedrock-api-key-<env>` (placeholder)
    //   - Lambda         bedrock-api-key-manager — provisions on CREATE,
    //                    handles scheduled rotation + expiry watchdog
    //   - Custom Resource fires the Lambda onCreate, which calls
    //                    iam:CreateServiceSpecificCredential and stashes
    //                    ServiceCredentialSecret into the Secret above
    //                    (the secret is only returned by IAM at CREATE time,
    //                    so this is the single atomic step that populates SM)
    //   - EventBridge    weekly watchdog, monthly rotation
    //
    // Delete the stack → Custom Resource revokes the credential, CDK deletes
    // user + secret. Nothing to clean up by hand.

    resources.bedrockApiUser = new iam.User(this, 'BedrockApiUser', {
      userName: `psd-agent-bedrock-${environment}`,
    });
    // Mantle uses its own IAM namespace (`bedrock-mantle:*`) distinct from
    // `bedrock:*`. `AmazonBedrockMantleInferenceAccess` grants Get*/List*/
    // CreateInference/CallWithBearerToken — but we've observed OpenClaw
    // hitting `/v1/models` at gateway startup (`resolving authentication`)
    // and getting `access_denied: bedrock-mantle:ListModels` DESPITE the
    // `List*` wildcard. If ListModels fails, OpenClaw marks the provider
    // unauthorized for the rest of the session and every inference call
    // returns "401 Invalid bearer token". Grant `bedrock-mantle:*` broadly
    // on the default project — this user exists for nothing else.
    resources.bedrockApiUser.attachInlinePolicy(
      new iam.Policy(this, 'BedrockApiUserMantlePolicy', {
        statements: [
          new iam.PolicyStatement({
            sid: 'MantleFullAccessOnDefaultProject',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock-mantle:*'],
            resources: [
              `arn:aws:bedrock-mantle:${this.region}:${this.account}:project/*`,
              `arn:aws:bedrock-mantle:${this.region}:${this.account}:*`,
              '*', // CallWithBearerToken uses "*" resource per the managed policy reference
            ],
          }),
          // Also grant native Bedrock invoke in case a component bypasses
          // Mantle. Scoped to foundation models + inference profiles in
          // this region.
          new iam.PolicyStatement({
            sid: 'InvokeBedrockModels',
            effect: iam.Effect.ALLOW,
            actions: [
              'bedrock:InvokeModel',
              'bedrock:InvokeModelWithResponseStream',
              'bedrock:Converse',
              'bedrock:ConverseStream',
            ],
            resources: [
              // Cross-region inference profiles (us.*) authorize against the
              // DESTINATION region's foundation-model ARN — grant all three
              // regions the us.* profiles span (same lesson as the guardrail
              // profile, #1138).
              `arn:aws:bedrock:us-east-1::foundation-model/*`,
              `arn:aws:bedrock:us-east-2::foundation-model/*`,
              `arn:aws:bedrock:us-west-2::foundation-model/*`,
              `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/*`,
              // Cross-region inference profiles use region-less format (us, eu, ap)
              // — required for the us.anthropic.claude-sonnet-5 request id (#1227).
              // See: https://docs.aws.amazon.com/bedrock/latest/userguide/cross-region-inference.html
              `arn:aws:bedrock:us:${this.account}:inference-profile/*`,
            ],
          }),
          new iam.PolicyStatement({
            sid: 'ListModels',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock:ListFoundationModels', 'bedrock:GetFoundationModel'],
            resources: ['*'],
          }),
          // memory_search in OpenClaw >= 2026.4 uses bedrock:CallWithBearerToken
          // to generate embeddings for semantic search over the agent's local
          // ~/.openclaw/memory/ files. Without this action the tool returns
          // "embedding/provider error" and memories become unsearchable.
          // Per-user scoping note: this is a single shared service credential,
          // but memory files are per-user by construction (workspace_sync.py
          // syncs only the caller's S3 workspace prefix into the container).
          // No cross-user leakage via this grant — embeddings are generated
          // from text the agent has already loaded from its own workspace.
          new iam.PolicyStatement({
            sid: 'BedrockEmbeddingsViaBearerToken',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock:CallWithBearerToken'],
            resources: ['*'],
          }),
        ],
      }),
    );
    cdk.Tags.of(resources.bedrockApiUser).add('Environment', environment);
    cdk.Tags.of(resources.bedrockApiUser).add('ManagedBy', 'cdk');

    resources.bedrockApiKeySecret = new secretsmanager.Secret(this, 'BedrockApiKeySecret', {
      secretName: `psd-agent-bedrock-api-key-${environment}`,
      description: `Bedrock API key (long-term service-specific credential) for the agent platform. CDK-provisioned on stack create via BedrockApiKeyProvisioner custom resource. IAM user: psd-agent-bedrock-${environment}. Auto-rotated monthly.`,
    });
    cdk.Tags.of(resources.bedrockApiKeySecret).add('Environment', environment);
    cdk.Tags.of(resources.bedrockApiKeySecret).add('ManagedBy', 'cdk');
  }

  private createOAuthSecretsAndAlarmInfrastructure(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 4e. Google Workspace OAuth client credentials (#912)
    // =====================================================================
    // Stores the GCP OAuth client_id + client_secret used by the agent
    // workspace consent flow (/agent-connect). Populated manually after GCP
    // Console setup:
    //   aws secretsmanager put-secret-value \
    //     --secret-id psd-agent/<env>/google-oauth-client \
    //     --secret-string '{"client_id":"...","client_secret":"..."}'
    resources.googleOAuthClientSecret = new secretsmanager.Secret(this, 'GoogleOAuthClientSecret', {
      secretName: `psd-agent/${environment}/google-oauth-client`,
      description: `Google Workspace OAuth client credentials for agent consent flow. Populate after GCP Console setup. Issue #912.`,
    });
    cdk.Tags.of(resources.googleOAuthClientSecret).add('Environment', environment);
    cdk.Tags.of(resources.googleOAuthClientSecret).add('ManagedBy', 'cdk');

    // Plaud OAuth client (public, PKCE) for the /agent-connect-plaud consent
    // flow + the psd-plaud skill. Created EMPTY — the app auto-registers a
    // client via Plaud's Dynamic Client Registration on first consent (using
    // its own issuer URL as redirect_uri, so it's always correct per env) and
    // writes the client_id here. No manual step. See ensurePlaudClientId in
    // actions/agent-plaud.actions.ts; the ECS task role is granted PutSecretValue
    // on this specific secret in ecs-service.ts.
    resources.plaudOAuthClientSecret = new secretsmanager.Secret(this, 'PlaudOAuthClientSecret', {
      secretName: `psd-agent/${environment}/plaud-oauth-client`,
      description: `Plaud OAuth public client_id — auto-registered by the app (DCR) on first consent.`,
    });
    cdk.Tags.of(resources.plaudOAuthClientSecret).add('Environment', environment);
    cdk.Tags.of(resources.plaudOAuthClientSecret).add('ManagedBy', 'cdk');

    // Canva Connect OAuth client credentials (#1176) for the
    // /agent-connect-canva consent flow + the psd-canva skill. Canva is a
    // CONFIDENTIAL client — unlike Plaud there is no Dynamic Client
    // Registration. Created EMPTY (Google pattern); populated after deploy with
    // the client_id + client_secret from the Canva Developer Portal:
    //   aws secretsmanager put-secret-value \
    //     --secret-id psd-agent/<env>/canva-oauth-client \
    //     --secret-string '{"client_id":"...","client_secret":"..."}'
    // Read (not written) by the ECS web app + the AgentCore runtime, both of
    // which already hold GetSecretValue on psd-agent/${environment}/* — so no
    // new IAM grant is required.
    resources.canvaOAuthClientSecret = new secretsmanager.Secret(this, 'CanvaOAuthClientSecret', {
      secretName: `psd-agent/${environment}/canva-oauth-client`,
      description: `Canva Connect OAuth confidential client credentials for agent consent flow. Populate after Canva Developer Portal setup. Issue #1176.`,
    });
    cdk.Tags.of(resources.canvaOAuthClientSecret).add('Environment', environment);
    cdk.Tags.of(resources.canvaOAuthClientSecret).add('ManagedBy', 'cdk');

    // Atrium content API key (#1055 Path 2) for the psd-atrium skill. A scoped
    // `sk-` key holding content: scopes (content:read/create/update/
    // publish_internal). Created empty, then AUTO-POPULATED on every deploy by
    // the AtriumContentKeyBootstrapLambda custom resource (section 4g below),
    // which idempotently mints the key for the migration-104 service user —
    // DO NOT populate it manually; a hand-written value is detected as
    // stale/unowned and replaced on the next deploy. Rotation: clear the secret
    // value or revoke the api_keys row, then deploy.
    // Read (not written) by the AgentCore runtime, which already holds
    // GetSecretValue on psd-agent/${environment}/* (see the execution-role policy
    // below) — so no new IAM grant is required. The value is a RAW sk- string,
    // NOT JSON (the skill reads SecretString verbatim).
    resources.atriumContentApiKeySecret = new secretsmanager.Secret(this, 'AtriumContentApiKeySecret', {
      secretName: `psd-agent/${environment}/atrium-content-api-key`,
      description: `Scoped sk- content API key for the psd-atrium skill (Atrium /api/v1/content access). AUTO-POPULATED each deploy by AtriumContentKeyBootstrapLambda — do not set manually. Issue #1055.`,
    });
    cdk.Tags.of(resources.atriumContentApiKeySecret).add('Environment', environment);
    cdk.Tags.of(resources.atriumContentApiKeySecret).add('ManagedBy', 'cdk');

    // AI Studio MCP API key (#1100/#1498-#1500) for psd-aistudio — a scoped
    // read-only `sk-` key for the capability catalog and public knowledge
    // repositories. Repository ACLs still block private resources. Created
    // empty, then AUTO-POPULATED on every deploy by the
    // AistudioMcpKeyBootstrapLambda custom resource (section 4h below, KEY_PROFILE
    // =mcp), which mints the key for the migration-108 service user
    // (`service-account:psd-aistudio-agent`) — DO NOT populate it manually.
    // A DISTINCT secret + DISTINCT service user from the atrium content key: the
    // bootstrap's replaceActiveKey revokes all of a service user's active keys, so
    // sharing a user would make the two bootstraps revoke each other every deploy.
    // Read (not written) by the AgentCore runtime, which already holds
    // GetSecretValue on psd-agent/${environment}/* — no new IAM grant required.
    // The value is a RAW sk- string, NOT JSON (the skill reads SecretString verbatim).
    resources.aistudioMcpApiKeySecret = new secretsmanager.Secret(this, 'AistudioMcpApiKeySecret', {
      secretName: `psd-agent/${environment}/aistudio-mcp-api-key`,
      description: `Scoped read-only sk- key for the AI Studio capability catalog and public knowledge repositories. AUTO-POPULATED each deploy by AistudioMcpKeyBootstrapLambda — do not set manually.`,
    });
    cdk.Tags.of(resources.aistudioMcpApiKeySecret).add('Environment', environment);
    cdk.Tags.of(resources.aistudioMcpApiKeySecret).add('ManagedBy', 'cdk');

    // 4f. Internal API key for agent→Next.js consent-link endpoint (#912)
    // Pre-shared secret the agent runtime sends as Bearer token to POST
    // /api/agent/consent-link. Auto-generated by CDK.
    resources.agentInternalApiKeySecret = new secretsmanager.Secret(this, 'AgentInternalApiKeySecret', {
      secretName: `psd-agent/${environment}/internal-api-key`,
      description: `Pre-shared secret for agent-to-Next.js consent-link API authentication. Issue #912.`,
      generateSecretString: {
        excludePunctuation: true,
        includeSpace: false,
        passwordLength: 48,
      },
    });
    cdk.Tags.of(resources.agentInternalApiKeySecret).add('Environment', environment);
    cdk.Tags.of(resources.agentInternalApiKeySecret).add('ManagedBy', 'cdk');

    // HMAC key for short-lived actor/owner/mode assertions carried into the
    // model-facing runtime. The router/cron tier issues assertions and the web
    // tier verifies them. AgentCore receives assertions but is explicitly
    // denied this key below, so prompt-driven code cannot forge another owner.
    resources.agentInvocationSigningSecret = new secretsmanager.Secret(
      this,
      'AgentInvocationSigningSecret',
      {
        secretName: `psd-agent/${environment}/invocation-signing-key`,
        description:
          'HMAC key for owner-bound AgentCore invocation contexts. Never readable by the AgentCore execution role.',
        generateSecretString: {
          excludePunctuation: true,
          includeSpace: false,
          passwordLength: 64,
        },
      },
    );
    cdk.Tags.of(resources.agentInvocationSigningSecret).add('Environment', environment);
    cdk.Tags.of(resources.agentInvocationSigningSecret).add('ManagedBy', 'cdk');

    // 4f-b. PSD Agent Gateway config (#1230/#1403). The psd-workflows skill
    // discovers the live MCP roster and reads ONE JSON secret
    // `psd-agent/{env}/agent-gateway` shaped
    // {"url":"…","token":"…"} — the n8n MCP Server Trigger /sse endpoint AND its
    // Bearer token. Both are owned by the n8n side and must NOT live in this
    // PUBLIC repo, so there is deliberately NO CDK Secret resource and NO CDK
    // context flag: the secret is created + populated out-of-band with the AWS
    // CLI (see docs/features/agent-workspace-integration.md), and the skill reads
    // it lazily at call time via AGENT_GATEWAY_CONFIG_SECRET_ID (wired below).
    // Read (not written) by the AgentCore runtime, which already holds
    // GetSecretValue on psd-agent/${environment}/* (see the execution-role policy
    // below) — no new IAM grant required, and no CFN create-conflict with the
    // hand-created secret.

    // Alarm topic used by the watchdog — reuses the same alarm topic we
    // create for Router DLQ alerts further down. But we need it early here,
    // so we create it right now if alertEmail is configured; the DLQ block
    // below will reuse it.
    //
    // Without alertEmail there is no topic, and every `if (agentAlarmTopic)`
    // guard below silently skips its addAlarmAction — the stack deploys with
    // alarms that evaluate correctly and notify nobody, with nothing in the
    // output to say so. Make that state loud instead of silent.
    //
    // Note this warns about a *missing* address only. An SNS email
    // subscription also has to be confirmed by the recipient: AWS deletes
    // unconfirmed email subscriptions after 3 days, while CloudFormation keeps
    // the resource CREATE_COMPLETE forever, so no later deploy restores it.
    // That failure is invisible to synth — verify delivery out-of-band with
    // `aws sns get-topic-attributes --topic-arn <arn>` and check that
    // SubscriptionsConfirmed is non-zero.
    if (!props.alertEmail) {
      cdk.Annotations.of(this).addWarning(
        `No alertEmail context set for ${environment}: the agent alarm topic will not be created and every agent-platform alarm (cron errors, throttles, DLQ, schedule-reference rejections) will fire to nobody. Deploy with --context alertEmail=<address>.`,
      );
    }
    if (props.alertEmail) {
      resources.agentAlarmTopic = new sns.Topic(this, 'AgentAlarmTopic', {
        topicName: `psd-agent-alarms-${environment}`,
        displayName: `PSD Agent Platform Alarms (${environment})`,
      });
      resources.agentAlarmTopic.addSubscription(
        new snsSubscriptions.EmailSubscription(props.alertEmail),
      );
      cdk.Tags.of(resources.agentAlarmTopic).add('Environment', environment);
      cdk.Tags.of(resources.agentAlarmTopic).add('ManagedBy', 'cdk');
    }

    // The dedicated topic above is NOT sufficient on its own, and the comment
    // block above says why in the abstract. Here is the concrete instance:
    // prod's subscription was created 2026-07-24, nobody clicked the
    // confirmation link, SNS deleted it three days later, and CloudFormation
    // still reports the resource CREATE_COMPLETE today. The router DLQ alarm
    // went off on 2026-07-29 and published to a topic with zero subscribers
    // for 36 days while ~14 users' conversations were dropped on the floor.
    // No deploy fixes that, because there is no drift for CDK to see.
    //
    // So every agent alarm also publishes to the monitoring stack's topic,
    // which carries a CONFIRMED subscription for the same address plus the
    // intelligent-alerting Lambda, and is maintained independently of this
    // stack. Imported by ARN rather than by reference: a cross-stack object
    // reference would add a dependency (and a possible cycle) purely to send
    // mail. If the monitoring stack is absent the publish fails and the alarm
    // still fires locally — strictly better than today's silence.
    resources.agentAlarmTargets = [];
    if (resources.agentAlarmTopic) {
      resources.agentAlarmTargets.push(resources.agentAlarmTopic);
    }
    resources.agentAlarmTargets.push(
      sns.Topic.fromTopicArn(
        this,
        'SharedMonitoringAlarmTopic',
        cdk.Arn.format(
          { service: 'sns', resource: `aistudio-${environment}-monitoring-alarms` },
          this,
        ),
      ),
    );

    // Shared dead-letter queue for the async-invoked agent Lambdas (EventBridge
    // Rules/Scheduler, custom-resource invoke, cross-Lambda async invoke). Without it
    // a failed async invocation is retried twice by Lambda and then DROPPED with no
    // trace — silently losing key rotations, scheduled crons, digests, and the
    // health/prune/pattern/nonce scans (REV-INFRA-128). One queue + one alarm.
    resources.agentAsyncDlq = new sqs.Queue(this, 'AgentAsyncDLQ', {
      queueName: `psd-agent-async-dlq-${environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    cdk.Tags.of(resources.agentAsyncDlq).add('Environment', environment);
    cdk.Tags.of(resources.agentAsyncDlq).add('ManagedBy', 'cdk');

    const agentAsyncDlqAlarm = new cloudwatch.Alarm(this, 'AgentAsyncDlqAlarm', {
      alarmName: `psd-agent-async-dlq-${environment}`,
      alarmDescription:
        'Async agent Lambda DLQ received messages — a scheduled/async invocation failed and was dropped',
      metric: resources.agentAsyncDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    notifyAgentAlarm(agentAsyncDlqAlarm, resources);

    // A CloudWatch alarm whose SNS publish fails reports nothing anywhere —
    // the alarm still shows ALARM, the mail never arrives, and the only trace
    // is this metric. That is the same undetectable delivery gap that let the
    // router DLQ alarm go unheard for 36 days, so watch the shared topic for
    // it. Deliberately on the SHARED topic: it is the one target every agent
    // alarm now depends on, and it is imported, so nothing else here would
    // notice it disappearing or being renamed.
    const alarmDeliveryFailures = new cloudwatch.Alarm(
      this,
      'AgentAlarmDeliveryFailures',
      {
        alarmName: `psd-agent-alarm-delivery-failures-${environment}`,
        alarmDescription:
          'Agent alarm notifications are failing to publish — alarms are ' +
          'firing but nobody is being told',
        metric: new cloudwatch.Metric({
          namespace: 'AWS/SNS',
          metricName: 'NumberOfNotificationsFailed',
          dimensionsMap: {
            TopicName: `aistudio-${environment}-monitoring-alarms`,
          },
          period: cdk.Duration.minutes(15),
          statistic: 'Sum',
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      },
    );
    notifyAgentAlarm(alarmDeliveryFailures, resources);
  }

  private createBedrockKeyManager(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    const bedrockKeyManagerLogGroup = new logs.LogGroup(this, 'BedrockKeyManagerLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-bedrock-key-manager-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const bedrockKeyManager = new lambda.Function(this, 'BedrockKeyManagerLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      functionName: `psd-agent-bedrock-key-manager-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'bedrock-api-key-manager'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'bedrock-api-key-manager');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 256,
      timeout: cdk.Duration.minutes(2),
      architecture: lambda.Architecture.ARM_64,
      logGroup: bedrockKeyManagerLogGroup,
      environment: {
        IAM_USER_NAME: resources.bedrockApiUser.userName,
        SECRET_ID: resources.bedrockApiKeySecret.secretArn,
        ALARM_TOPIC_ARN: resources.agentAlarmTopic?.topicArn ?? '',
        ENVIRONMENT: environment,
      },
    });

    // Manager needs to manage the specific IAM user's credentials and write
    // the provisioned secret.
    bedrockKeyManager.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ManageBedrockUserCredentials',
      effect: iam.Effect.ALLOW,
      actions: [
        'iam:CreateServiceSpecificCredential',
        'iam:DeleteServiceSpecificCredential',
        'iam:ListServiceSpecificCredentials',
        'iam:UpdateServiceSpecificCredential',
      ],
      resources: [resources.bedrockApiUser.userArn],
    }));
    resources.bedrockApiKeySecret.grantWrite(bedrockKeyManager);
    if (resources.agentAlarmTopic) {
      resources.agentAlarmTopic.grantPublish(bedrockKeyManager);
    }

    // Custom Resource — fires bedrockKeyManager with {RequestType: Create|Update|Delete}
    // on stack events. Provider wires up the two-step CloudFormation dance.
    const bedrockKeyProvider = new customResources.Provider(this, 'BedrockKeyProvider', {
      onEventHandler: bedrockKeyManager,
    });
    const bedrockKeyProvisioner = new cdk.CustomResource(this, 'BedrockKeyProvisioner', {
      serviceToken: bedrockKeyProvider.serviceToken,
    });
    bedrockKeyProvisioner.node.addDependency(resources.bedrockApiUser);
    bedrockKeyProvisioner.node.addDependency(resources.bedrockApiKeySecret);

    // Scheduled rotation — monthly
    new events.Rule(this, 'BedrockKeyRotationSchedule', {
      description: 'Monthly rotation of the Bedrock API key',
      schedule: events.Schedule.rate(cdk.Duration.days(30)),
      targets: [new eventsTargets.LambdaFunction(bedrockKeyManager, {
        event: events.RuleTargetInput.fromObject({
          source: 'psd-agent-platform',
          'detail-type': 'Scheduled Event',
          detail: { action: 'rotate' },
        }),
      })],
    });

    // Scheduled watchdog — weekly
    new events.Rule(this, 'BedrockKeyWatchdogSchedule', {
      description: 'Weekly expiry check for the Bedrock API key',
      schedule: events.Schedule.rate(cdk.Duration.days(7)),
      targets: [new eventsTargets.LambdaFunction(bedrockKeyManager, {
        event: events.RuleTargetInput.fromObject({
          source: 'psd-agent-platform',
          'detail-type': 'Scheduled Event',
          detail: { action: 'watchdog' },
        }),
      })],
    });

    // The two key-bootstrap profiles (4g atrium, 4h mcp) MUST own DISTINCT service
    // users: the bootstrap Lambda's replaceActiveKey revokes EVERY active key the
    // service user owns before minting, so a shared user would make the two
    // bootstraps revoke each other's key on every deploy. Extracted to named
    // constants + guarded so a future copy-paste (or a "share a constant" refactor)
    // can't silently collapse them — this fails synth instead of shipping the bug.
    // Typed as `string` (not the narrowed literal) so the guard is a real runtime
    // comparison, not one TypeScript prunes as provably-false.
    if (ATRIUM_SERVICE_USER_SUB === AISTUDIO_MCP_SERVICE_USER_SUB) {
      throw new Error(
        'AgentPlatformStack: the atrium and aistudio-mcp key bootstraps must use ' +
          'DISTINCT service users — replaceActiveKey revokes all of a service user’s ' +
          'active keys, so a shared user would revoke each key on every deploy.',
      );
    }
  }

  private createAtriumKeyBootstrap(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 4g. Atrium content API key — deploy-time zero-touch provisioning
    // =====================================================================
    // Removes the two manual steps PR #1195 left behind (mint an `sk-` key in
    // AI Studio Settings + `aws secretsmanager put-secret-value`). This custom
    // resource idempotently ensures `atriumContentApiKeySecret` (created above)
    // holds a valid, active, content-scoped key owned by the service user seeded
    // by migration 104 (`cognito_sub = service-account:psd-atrium-agent`).
    //
    //   - Reuses the repo's Aurora deploy pattern: the RDS Data API
    //     (rds-data:ExecuteStatement/BatchExecuteStatement, same as the db-init
    //     migration Lambda, plus BeginTransaction/CommitTransaction/
    //     RollbackTransaction for the revoke+insert replace transaction).
    //   - Argon2id-hashes the key with hash-wasm using the SAME params as the
    //     app's argon2 loader, so `validateApiKey` authenticates it unchanged.
    //     The DB stores only the hash; the plaintext goes to the secret and is
    //     never logged.
    //   - Idempotent: no-op when the secret already holds a valid key; re-mints
    //     when the secret is empty/stale or the key is revoked/scope-drifted
    //     (exact scope match — a scope REDUCTION also re-mints).
    //   - Runs AFTER DatabaseStack (bin/infra.ts addDependency), so migration
    //     104 (the service user) has been applied before it mints. That ordering
    //     only holds for `cdk deploy --all`; a partial single-stack deploy
    //     against a cluster missing migration 104 does NOT fail the stack — the
    //     Lambda logs an error and reports Outcome=skipped-migration-pending
    //     (a CFN FAILED would roll back, and could wedge, this entire shared
    //     stack). The next full deploy self-heals via the per-deploy Nonce.
    //
    // Least-privilege role (ServiceRoleFactory): RDS Data API on the cluster +
    // read the DB credential secret + read/write ONLY the content-key secret.
    // Secrets are granted directly via additionalPolicies (not the factory's
    // `secrets` array) to avoid the token double-wrap on cross-stack ARNs.
    const atriumKeyBootstrapRole = ServiceRoleFactory.createLambdaRole(this, 'AtriumContentKeyBootstrapRole', {
      functionName: 'psd-agent-atrium-key-bootstrap',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      // The account-wide AIStudio-PermissionBoundary allows secretsmanager
      // READS only — it cannot express this role's one write duty
      // (PutSecretValue on exactly the content-key secret), and the first
      // deploy failed on precisely that denial. Opt out of the boundary
      // (the AgentCore execution role precedent for secret-writing roles);
      // the identity policies below remain the sole grant and are exact-ARN.
      enablePermissionBoundary: false,
      secrets: [],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'AuroraDataApi',
              effect: iam.Effect.ALLOW,
              actions: [
                'rds-data:ExecuteStatement',
                'rds-data:BatchExecuteStatement',
                'rds-data:BeginTransaction',
                'rds-data:CommitTransaction',
                'rds-data:RollbackTransaction',
              ],
              resources: [props.databaseResourceArn],
            }),
            new iam.PolicyStatement({
              sid: 'ReadDatabaseSecret',
              effect: iam.Effect.ALLOW,
              actions: ['secretsmanager:GetSecretValue'],
              resources: [props.databaseSecretArn],
            }),
            new iam.PolicyStatement({
              sid: 'ReadWriteContentKeySecret',
              effect: iam.Effect.ALLOW,
              actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
              resources: [resources.atriumContentApiKeySecret.secretArn],
            }),
          ],
        }),
      ],
    });

    const atriumKeyBootstrapLogGroup = new logs.LogGroup(this, 'AtriumContentKeyBootstrapLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-atrium-key-bootstrap-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const atriumKeyBootstrap = new lambda.Function(this, 'AtriumContentKeyBootstrapLambda', {
      functionName: `psd-agent-atrium-key-bootstrap-${environment}`,
      role: atriumKeyBootstrapRole,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'atrium-content-key-bootstrap'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'atrium-content-key-bootstrap');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      // 512 MB: Argon2id reserves 64 MB for the hash itself atop the Node/WASM
      // baseline — 256 left thin headroom, and an OOM mid-mint is exactly the
      // crash the transactional replace exists to survive. 5 min: dev Aurora
      // auto-pauses to 0 ACU; a cold resume can exceed the old 2-min budget.
      memorySize: 512,
      timeout: cdk.Duration.minutes(5),
      architecture: lambda.Architecture.ARM_64,
      logGroup: atriumKeyBootstrapLogGroup,
      environment: {
        DB_CLUSTER_ARN: props.databaseResourceArn,
        DB_SECRET_ARN: props.databaseSecretArn,
        DB_NAME: props.databaseName ?? 'aistudio',
        CONTENT_KEY_SECRET_ID: resources.atriumContentApiKeySecret.secretArn,
        SERVICE_USER_COGNITO_SUB: ATRIUM_SERVICE_USER_SUB,
        // `atrium` is the Lambda's default profile when KEY_PROFILE is unset, but
        // set it explicitly so the wiring is legible next to the mcp profile below.
        KEY_PROFILE: 'atrium',
        // Key name + scopes live as constants in the Lambda (single source of
        // truth, unit-tested against ROLE_SCOPES.staff — see index.ts KEY_SCOPES).
      },
    });

    const atriumKeyProvider = new customResources.Provider(this, 'AtriumContentKeyProvider', {
      onEventHandler: atriumKeyBootstrap,
    });
    const atriumKeyProvisioner = new cdk.CustomResource(this, 'AtriumContentKeyProvisioner', {
      serviceToken: atriumKeyProvider.serviceToken,
      properties: {
        // Bump on every synth so the custom resource's Update handler fires on
        // EVERY deploy. The ensure logic is idempotent (a no-op when the key is
        // valid), so re-running is cheap; the benefit is self-healing — a
        // cleared secret or revoked key row is re-minted on the next deploy,
        // which is exactly the documented rotation story.
        Nonce: Date.now().toString(),
      },
    });
    atriumKeyProvisioner.node.addDependency(resources.atriumContentApiKeySecret);
  }

  private createMcpKeyBootstrap(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 4h. AI Studio MCP key — deploy-time zero-touch provisioning (#1100)
    // =====================================================================
    // Second instance of the SAME bootstrap Lambda body (section 4g), run under
    // KEY_PROFILE=mcp: it idempotently ensures `aistudioMcpApiKeySecret` holds a
    // valid, active read-only public-knowledge key owned by migration 108's service user
    // (`service-account:psd-aistudio-agent`). Fixes the psd-aistudio skill exiting
    // 11 ("no credential configured"): AISTUDIO_MCP_URL was wired but the key
    // secret it reads (AISTUDIO_MCP_API_KEY_SECRET_ID) never existed.
    //
    // MUST be a distinct Lambda + distinct role + distinct secret + distinct
    // service user from the atrium content-key bootstrap: `replaceActiveKey`
    // revokes EVERY active key the service user owns, so a shared user would make
    // these two bootstraps revoke each other's key on every deploy. Same
    // idempotency, skip-on-missing-migration, and per-deploy-Nonce self-heal
    // behaviour as 4g (see index.ts).
    const mcpKeyBootstrapRole = ServiceRoleFactory.createLambdaRole(this, 'AistudioMcpKeyBootstrapRole', {
      functionName: 'psd-agent-aistudio-mcp-key-bootstrap',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      // Same rationale as the atrium bootstrap role: the account-wide permission
      // boundary allows secretsmanager READS only, so it cannot express this
      // role's PutSecretValue on the MCP key secret. Opt out; the exact-ARN
      // identity policies below are the sole grant.
      enablePermissionBoundary: false,
      secrets: [],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'AuroraDataApi',
              effect: iam.Effect.ALLOW,
              actions: [
                'rds-data:ExecuteStatement',
                'rds-data:BatchExecuteStatement',
                'rds-data:BeginTransaction',
                'rds-data:CommitTransaction',
                'rds-data:RollbackTransaction',
              ],
              resources: [props.databaseResourceArn],
            }),
            new iam.PolicyStatement({
              sid: 'ReadDatabaseSecret',
              effect: iam.Effect.ALLOW,
              actions: ['secretsmanager:GetSecretValue'],
              resources: [props.databaseSecretArn],
            }),
            new iam.PolicyStatement({
              sid: 'ReadWriteMcpKeySecret',
              effect: iam.Effect.ALLOW,
              actions: ['secretsmanager:GetSecretValue', 'secretsmanager:PutSecretValue'],
              resources: [resources.aistudioMcpApiKeySecret.secretArn],
            }),
          ],
        }),
      ],
    });

    const mcpKeyBootstrapLogGroup = new logs.LogGroup(this, 'AistudioMcpKeyBootstrapLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-aistudio-mcp-key-bootstrap-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const mcpKeyBootstrap = new lambda.Function(this, 'AistudioMcpKeyBootstrapLambda', {
      functionName: `psd-agent-aistudio-mcp-key-bootstrap-${environment}`,
      role: mcpKeyBootstrapRole,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      // Reuses the atrium-content-key-bootstrap asset (identical Lambda body); CDK
      // dedupes by source hash, so bundling runs once and both functions share it.
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'atrium-content-key-bootstrap'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'atrium-content-key-bootstrap');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      // Same sizing rationale as the atrium bootstrap (Argon2id 64 MB + cold
      // Aurora resume): 512 MB / 5 min.
      memorySize: 512,
      timeout: cdk.Duration.minutes(5),
      architecture: lambda.Architecture.ARM_64,
      logGroup: mcpKeyBootstrapLogGroup,
      environment: {
        DB_CLUSTER_ARN: props.databaseResourceArn,
        DB_SECRET_ARN: props.databaseSecretArn,
        DB_NAME: props.databaseName ?? 'aistudio',
        CONTENT_KEY_SECRET_ID: resources.aistudioMcpApiKeySecret.secretArn,
        SERVICE_USER_COGNITO_SUB: AISTUDIO_MCP_SERVICE_USER_SUB,
        // Selects the read-only knowledge profile (key name + scopes) — see index.ts
        // MCP_KEY_SCOPES, unit-tested against ROLE_SCOPES.staff.
        KEY_PROFILE: 'mcp',
      },
    });

    const mcpKeyProvider = new customResources.Provider(this, 'AistudioMcpKeyProvider', {
      onEventHandler: mcpKeyBootstrap,
    });
    const mcpKeyProvisioner = new cdk.CustomResource(this, 'AistudioMcpKeyProvisioner', {
      serviceToken: mcpKeyProvider.serviceToken,
      properties: {
        // Bump every synth so the Update handler re-runs each deploy (idempotent
        // no-op when valid; self-heals a cleared secret or revoked key row).
        Nonce: Date.now().toString(),
      },
    });
    mcpKeyProvisioner.node.addDependency(resources.aistudioMcpApiKeySecret);
  }

  /** AWS services the root-owned loopback relay calls for the agent. */
  private grantRelayAwsServices(role: iam.Role): void {
    // Amazon Polly text-to-speech (psd-tts skill). The root-owned loopback
    // relay authenticates via this execution role's standard SigV4 credential
    // chain; OpenClaw's model-facing exec subprocess never receives reusable
    // credentials. The fixed relay uses only the synchronous SynthesizeSpeech
    // API (the skill chunks long text and concatenates the MP3s), so we grant
    // exactly that action and nothing else. SynthesizeSpeech does not support
    // resource-level permissions, so the resource must be '*'. Synthesized
    // MP3s are published through the owner-bound workspace storage broker;
    // this role has no S3 permissions.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'PollyTextToSpeech',
      effect: iam.Effect.ALLOW,
      actions: ['polly:SynthesizeSpeech'],
      resources: ['*'],
    }));

    // Web search (OpenClaw's web_search tool). The root-owned loopback relay
    // makes the call, so the model-facing process never holds a credential.
    // Limited to the one search tool AWS manages.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'AgentCoreWebSearch',
      effect: iam.Effect.ALLOW,
      actions: ['bedrock-agentcore:InvokeWebSearch'],
      resources: [
        `arn:${this.partition}:bedrock-agentcore:${this.region}:aws:tool/web-search.v1`,
      ],
    }));
  }

  private createAgentCoreRole(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 5. IAM Roles
    // =====================================================================

    // 5a. AgentCore execution role
    // BYPASS ServiceRoleFactory: AgentCore requires bedrock-agentcore.amazonaws.com
    // as trust principal, which ServiceRoleFactory doesn't support. Only the AgentCore
    // service principal is included — bedrock.amazonaws.com and ecs-tasks.amazonaws.com
    // were removed as they are not required by AgentCore Runtime and broaden the
    // attack surface unnecessarily. aws:SourceAccount condition prevents confused-deputy.
    resources.agentCoreExecutionRole = new iam.Role(this, 'AgentCoreExecutionRole', {
      roleName: `psd-agentcore-execution-${environment}`,
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
        },
      }),
      description: `AgentCore execution role for PSD AI Agent Platform (${environment})`,
    });

    cdk.Tags.of(resources.agentCoreExecutionRole).add('Environment', environment);
    cdk.Tags.of(resources.agentCoreExecutionRole).add('ManagedBy', 'cdk');

    // Defense in depth: the model-facing runtime has no Secrets Manager
    // allows, and this explicit deny protects the trust root used to authorize
    // owner-scoped broker operations if a broad grant is added in the future.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'DenyInvocationSigningSecret',
      effect: iam.Effect.DENY,
      actions: ['secretsmanager:GetSecretValue'],
      resources: [resources.agentInvocationSigningSecret.secretArn],
    }));

    // Bedrock access for the model-facing runtime, via this role's standard
    // SigV4 credential chain. NO bearer credential is present in the container.
    //
    // Two models, granted separately because they are reached by different
    // code paths and should fail independently:
    //   • Titan embeddings — OpenClaw's local memory index (memorySearch).
    //   • Claude Sonnet 5  — the main generative model.
    //
    // The chat model previously required a Bedrock bearer key, which had to be
    // hydrated from Secrets Manager and INLINED into openclaw.json inside a
    // container that also runs 33 model-authored skills. Routing it through a
    // web broker avoided the on-disk key but put an authenticated ALB hop in
    // front of every model call. SigV4 from this role removes both: no
    // credential to steal, no hop to pay for. The embedding path has used
    // exactly this mechanism in production since #1184, which is the proof it
    // works from inside an AgentCore microVM.
    //
    // Scoped to the agent's chat models. A wildcard here would let
    // model-authored code reach any Bedrock model in the account.
    //
    // Three Sonnet generations are granted while 5.6 is trialled on dev: the
    // image's openclaw.json selects which one runs, so moving back to an older
    // image needs no IAM change. Drop the older ones once no environment runs
    // them.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockMemoryEmbeddingOnly',
      effect: iam.Effect.ALLOW,
      actions: [
        'bedrock:InvokeModel',
      ],
      resources: [
        `arn:aws:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
      ],
    }));

    // us.anthropic.claude-sonnet-5(-5, -6) are CROSS-REGION inference profiles. Bedrock
    // authorizes such a call against the profile ARN *and* against the
    // foundation-model ARN in whichever region it routes the request to, so a
    // grant naming only the profile fails 100% of the time with AccessDenied —
    // and it fails intermittently if the member regions are incomplete, because
    // routing is per-request. Both halves are required.
    //
    // The member list is pinned rather than wildcarded so that a profile
    // silently gaining a region does not silently widen this grant; if AWS adds
    // one, calls routed there fail loudly and this list gets updated.
    // Source: `aws bedrock get-inference-profile --inference-profile-identifier
    // us.anthropic.claude-sonnet-5` (verified 2026-07-27); the
    // us.anthropic.claude-sonnet-5-5 profile spans the same three regions
    // (`aws bedrock list-inference-profiles`, verified 2026-10-03), and so does
    // us.anthropic.claude-sonnet-5-6 when called from us-east-1 (AWS docs,
    // checked 2026-12-22).
    const sonnetProfileRegions = ['us-east-1', 'us-east-2', 'us-west-2'];
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockChatModelInvoke',
      effect: iam.Effect.ALLOW,
      actions: [
        'bedrock:InvokeModel',
        'bedrock:InvokeModelWithResponseStream',
      ],
      resources: [
        `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.anthropic.claude-sonnet-5`,
        ...sonnetProfileRegions.map(
          (r) => `arn:aws:bedrock:${r}::foundation-model/anthropic.claude-sonnet-5`,
        ),
        `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.anthropic.claude-sonnet-5-5`,
        ...sonnetProfileRegions.map(
          (r) => `arn:aws:bedrock:${r}::foundation-model/anthropic.claude-sonnet-5-5`,
        ),
        `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.anthropic.claude-sonnet-5-6`,
        ...sonnetProfileRegions.map(
          (r) => `arn:aws:bedrock:${r}::foundation-model/anthropic.claude-sonnet-5-6`,
        ),
      ],
    }));

    this.grantRelayAwsServices(resources.agentCoreExecutionRole);

    // HyperFrames render invocation (psd-hyperframes skill, #1175/#1442).
    // Scoped to the single render function ARN. The root-owned loopback relay
    // invokes it synchronously using these execution-role credentials and
    // never returns credential material or accepts a caller-selected target;
    // the render Lambda owns publication of its output, so the model-facing
    // role needs no S3 permissions.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'HyperframesRenderInvoke',
      effect: iam.Effect.ALLOW,
      actions: ['lambda:InvokeFunction'],
      resources: [resources.hyperframesRenderFunction.function.functionArn],
    }));

    // agent-media invocation (#1738). Same shape as the render grant above:
    // scoped to one function ARN, invoked only by the root-owned loopback
    // relay, which never hands credential material to the model UID and never
    // accepts a caller-selected target. The media function owns its own S3
    // access, so the model-facing role gains none.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'AgentMediaInvoke',
      effect: iam.Effect.ALLOW,
      actions: ['lambda:InvokeFunction'],
      resources: [resources.agentMediaFunction.function.functionArn],
    }));

    // ECR pull for agent images
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ECRPullAccess',
      effect: iam.Effect.ALLOW,
      actions: [
        'ecr:GetDownloadUrlForLayer',
        'ecr:BatchGetImage',
        'ecr:BatchCheckLayerAvailability',
      ],
      resources: [resources.ecrRepository.repositoryArn],
    }));

    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ECRAuthToken',
      effect: iam.Effect.ALLOW,
      actions: ['ecr:GetAuthorizationToken'],
      resources: ['*'], // GetAuthorizationToken does not support resource-level permissions
    }));

    // SSM Parameter Store — read config/cross-stack references at runtime
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'SSMParameterAccess',
      effect: iam.Effect.ALLOW,
      actions: [
        'ssm:GetParameter',
        'ssm:GetParameters',
        'ssm:GetParametersByPath',
      ],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/aistudio/${environment}/*`,
      ],
    }));

    // CloudWatch Logs — both log group and log stream ARNs required for
    // CreateLogStream/PutLogEvents. Covering both /aws/bedrock/agentcore/ and
    // /aws/bedrock-agentcore/ patterns since the alpha construct may use either.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'CloudWatchLogs',
      effect: iam.Effect.ALLOW,
      actions: [
        'logs:CreateLogGroup',
        'logs:CreateLogStream',
        'logs:PutLogEvents',
      ],
      resources: [
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock/agentcore/*`,
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock/agentcore/*:*`,
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/*`,
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/*:*`,
      ],
    }));

    // Guardrails access
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'GuardrailsAccess',
      effect: iam.Effect.ALLOW,
      actions: [
        'bedrock:ApplyGuardrail',
        'bedrock:GetGuardrail',
      ],
      // The guardrail uses cross-region inference (guardrails-stack.ts
      // crossRegionConfig), so ApplyGuardrail authorizes against BOTH the
      // guardrail ARN AND the system-defined guardrail-profile ARN in the
      // DESTINATION region Bedrock routes to — a FIXED US fan-out set, not
      // this.region. Granting one region yields AccessDenied whenever routing
      // leaves it (issue #1138 F5). Profile id stays pinned.
      resources: [
        props.guardrailArn,
        ...usGuardrailProfileArns(this.account),
      ],
    }));


    // CloudWatch custom metrics — harness emits PSD/AgentPlatform/{env}/AgentFailuresHarness
    // via boto3 put_metric_data. Resource must be '*' per AWS API contract; we
    // scope by namespace condition.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'CloudWatchMetricsPublish',
      effect: iam.Effect.ALLOW,
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: {
        StringEquals: {
          'cloudwatch:namespace': `PSD/AgentPlatform/${environment}`,
        },
      },
    }));


    // Lambda invoke — psd-skills-meta skill triggers the Skill Builder
    // Lambda asynchronously (InvocationType: Event) for draft scanning.
    resources.agentCoreExecutionRole.addToPolicy(new iam.PolicyStatement({
      sid: 'SkillBuilderLambdaInvoke',
      effect: iam.Effect.ALLOW,
      actions: ['lambda:InvokeFunction'],
      resources: [
        `arn:aws:lambda:${this.region}:${this.account}:function:${resources.skillBuilderFunctionName}`,
      ],
    }));

    // Cost allocation tags on role sessions
    cdk.Tags.of(resources.agentCoreExecutionRole).add('department', 'technology');
    cdk.Tags.of(resources.agentCoreExecutionRole).add('costCenter', 'ai-agents');
  }

  private createLambdaRoles(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // 5b. Router Lambda role — via ServiceRoleFactory
    // VPC access via managed policy (not vpcEnabled) to avoid policy validator
    // flagging ENI wildcard resources. AgentCore-specific policies passed as
    // additionalPolicies since ServiceRoleFactory doesn't have built-in props
    // for bedrock-agentcore and guardrails.
    resources.routerLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'RouterLambdaRole', {
      functionName: 'psd-agent-router',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      dynamodbTables: [
        { name: resources.usersTable.tableName },
        { name: resources.signalsTable.tableName },
        { name: resources.messageDedupTable.tableName },
        { name: resources.sessionLocksTable.tableName },
        { name: resources.interAgentTable.tableName },
      ],
      s3Buckets: [{ name: resources.workspaceBucket.bucketName }],
      // The constructed secret read is granted directly after the Lambda is
      // created, keeping its KMS-aware CDK grant colocated with the grantee.
      secrets: [],
      additionalPolicies: [
        // Guardrails invoke
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'GuardrailsInvoke',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock:ApplyGuardrail', 'bedrock:GetGuardrail'],
            // Cross-region inference (guardrails-stack.ts crossRegionConfig)
            // makes ApplyGuardrail authorize against BOTH the guardrail ARN
            // and the system-defined guardrail-profile ARN in the DESTINATION
            // region Bedrock routes to. Scoping to this.region caused
            // AccessDenied on 100% of router turns routed to us-east-2
            // (issue #1138 F5); grant the whole fixed US fan-out set.
            resources: [
              props.guardrailArn,
              ...usGuardrailProfileArns(this.account),
            ],
          })],
        }),
        // AgentCore session invoke
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AgentCoreInvoke',
            effect: iam.Effect.ALLOW,
            // Stop: replaces a broken or old container.
            actions: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser', 'bedrock-agentcore:StopRuntimeSession'],
            resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/*`],
          })],
        }),
        // SSM Parameter Store — resolve AgentCore Runtime ID and config at runtime
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'SSMParameterAccess',
            effect: iam.Effect.ALLOW,
            actions: ['ssm:GetParameter', 'ssm:GetParameters'],
            resources: [
              `arn:aws:ssm:${this.region}:${this.account}:parameter/aistudio/${environment}/*`,
            ],
          })],
        }),
      ],
    });

    // Attach VPC access via AWS managed policy (ENI operations require wildcard
    // resources which the ServiceRoleFactory policy validator rejects)
    resources.routerLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    // Attachment delivery (#1138 F1): the router writes Chat-upload bytes to
    // s3://<workspace-bucket>/<workspacePrefix>/attachments/. This CANNOT rely
    // on the ServiceRoleFactory s3Buckets grant above — that grant conditions
    // object actions on `aws:ResourceTag/Environment|ManagedBy`, and S3 object
    // operations provide NO resource tags at authorization time (the bucket's
    // tags do not satisfy the key, despite the factory comment claiming they
    // do), so every s3:PutObject through it is denied. Observed live:
    // AccessDenied on .../attachments/...pdf, 2026-07-07 (#1138 follow-up).
    // Grant the write narrowly (attachments keys only) without the inert
    // condition. AbortMultipartUpload lets lib-storage clean up a failed
    // multipart upload instead of leaving orphaned parts.
    resources.routerLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WorkspaceAttachmentWrite',
      effect: iam.Effect.ALLOW,
      actions: ['s3:PutObject', 's3:AbortMultipartUpload'],
      resources: [`${resources.workspaceBucket.bucketArn}/*/attachments/*`],
    }));

    // Files the agent attaches to a reply (chat-files.ts). Read-only, and only
    // the scratch folder it delivers from. Same reason as above for not relying
    // on the factory's tag-conditioned grant.
    resources.routerLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'WorkspaceWorkFileRead',
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [`${resources.workspaceBucket.bucketArn}/*/work/*`],
    }));

    // DB secret — construct the secret from the ARN prop
    resources.dbSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this, 'ImportedDbSecret', props.databaseSecretArn
    );
    resources.dbSecret.grantRead(resources.routerLambdaRole);

    // 5c. Cron Lambda role — via ServiceRoleFactory. The trigger carries only
    // ownerEmail + scheduleId + version; cron gets exactly GetItem on the
    // authoritative schedule table, plus an update limited to the one
    // attribute that pauses a job until its owner signs in. It cannot change
    // what a schedule does, when, or for whom.
    resources.cronLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'CronLambdaRole', {
      functionName: 'psd-agent-cron',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      dynamodbTables: [],
      additionalPolicies: [
        // AgentCore session invoke
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AgentCoreInvoke',
            effect: iam.Effect.ALLOW,
            // Stop: replaces a container before AgentCore's 8-hour limit ends it.
            actions: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser', 'bedrock-agentcore:StopRuntimeSession'],
            resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/*`],
          })],
        }),
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuthoritativeScheduleRead',
            effect: iam.Effect.ALLOW,
            actions: ['dynamodb:GetItem'],
            resources: [resources.schedulesTable.tableArn],
          })],
        }),
        scheduleSignInPausePolicy(resources.schedulesTable.tableArn),
        // SSM Parameter Store — resolve AgentCore Runtime ID at runtime
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'SSMParameterAccess',
            effect: iam.Effect.ALLOW,
            actions: ['ssm:GetParameter', 'ssm:GetParameters'],
            resources: [
              `arn:aws:ssm:${this.region}:${this.account}:parameter/aistudio/${environment}/*`,
            ],
          })],
        }),
        // Aurora via RDS Data API — writes run telemetry to agent_scheduled_runs.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraDataAccess',
            effect: iam.Effect.ALLOW,
            actions: ['rds-data:ExecuteStatement', 'rds-data:BatchExecuteStatement'],
            resources: [props.databaseResourceArn],
          })],
        }),
        // Database secret read for RDS Data API.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'DatabaseSecretRead',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });

    // ServiceRoleFactory builds its inline logs ARN as
    // /aws/lambda/${functionName}:* with functionName='psd-agent-cron', but the
    // real log group is /aws/lambda/psd-agent-cron-${environment}. The ARN
    // mismatch silently denied CreateLogStream/PutLogEvents starting Apr 24,
    // 2026. Narrow inline policy targeting the actual log group instead of the
    // overly broad AWSLambdaBasicExecutionRole managed policy.
    resources.cronLambdaRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CronLambdaLogsCorrectArn',
        effect: iam.Effect.ALLOW,
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [
          `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${resources.cronFunctionName}:*`,
        ],
      }),
    );

    // Thread → conversation map (#1891). Cron writes one pointer row per
    // delivered scheduled post. The code reads back only the row that names the
    // Chat session a schedule already posts into.
    resources.cronLambdaRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ThreadSessionMapReadWrite',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [resources.threadSessionsTable.tableArn],
        conditions: {
          StringEquals: {
            'aws:ResourceTag/Environment': environment,
            'aws:ResourceTag/ManagedBy': 'cdk',
          },
        },
      }),
    );
  }

  private createAgentRuntimeAndPolicies(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 6. AgentCore Runtime
    // =====================================================================

    // AgentCore Runtime — only created when a real image tag is provided.
    // Pass --context agentImageTag=<tag> to deploy. Without it, the stack
    // deploys all supporting resources (ECR, S3, DynamoDB, IAM, EventBridge)
    // and the Runtime is added on a subsequent deploy after pushing an image.
    // Prefer digest pinning (immutable) over tag pinning (mutable). AgentCore
    // resolves tags at deploy time but does not surface the resolved digest,
    // and we have observed stale image serving when only a tag is supplied.
    // Pass --context agentImageDigest=sha256:... for guaranteed identity.
    const imageTag = this.node.tryGetContext('agentImageTag') as string | undefined;
    const imageDigest = this.node.tryGetContext('agentImageDigest') as string | undefined;

    // Runtime environment variables shared by the AgentCore Runtime AND used
    // to derive AGENT_BUILD_TAG. Extracting them lets us hash the config so
    // that env-var-only deploys (no image change) still rotate session IDs.
    // Without this, AgentCore sticky-routes existing sessions back to old
    // microVMs whose env snapshot pre-dates the new props.config.
    const runtimeEnvVars: Record<string, string> = {
      ENVIRONMENT: environment,
      // AgentCore does NOT inject AWS_REGION into the microVM environment, and
      // the AWS SDK requires a region for Bedrock and other signed services. The
      // Python wrapper and every in-image skill compensate with a hardcoded
      // `|| us-east-1` fallback (see agentcore_wrapper.py, workspace_sync.py),
      // but the vendored OpenClaw binary has no such fallback: its native
      // `bedrock` memory search provider (openclaw.json memory.search) calls
      // bedrock-runtime.<region>.amazonaws.com directly and
      // would fail region resolution without this. Set to this.region so the
      // SDK region matches the region the Bedrock IAM grants are scoped to
      // (arn:aws:bedrock:<region>::foundation-model/*). No-op for existing
      // components (this.region is already their hardcoded default).
      AWS_REGION: this.region,
      AWS_DEFAULT_REGION: this.region,
      // Render function the root-owned direct-AWS relay invokes for the
      // psd-hyperframes skill (#1175/#1442). The model-facing request cannot
      // select a function; the grant is the HyperframesRenderInvoke statement
      // on the AgentCore execution role.
      HYPERFRAMES_RENDER_FUNCTION: resources.hyperframesRenderFunction.function.functionName,
      AGENT_MEDIA_FUNCTION: resources.agentMediaFunction.function.functionName,
      GUARDRAIL_ARN: props.guardrailArn,
      SKILL_BUILDER_LAMBDA_ARN: `arn:aws:lambda:${this.region}:${this.account}:function:${resources.skillBuilderFunctionName}`,
      APP_BASE_URL: props.appBaseUrl ?? '',
      // Start OpenClaw for the next turn as soon as one is saved, instead of
      // when the next message arrives.
      START_GATEWAY_AHEAD: 'true',
      // Service credentials and their endpoint selectors intentionally stay out
      // of the model-facing runtime environment. Skills reach the fixed,
      // allowlisted web-tier brokers via APP_BASE_URL.
      AUTH_COGNITO_USER_POOL_ID: cdk.Fn.importValue(
        `${environment}-CognitoUserPoolId`,
      ),
      AUTH_COGNITO_CLIENT_ID: cdk.Fn.importValue(
        `${environment}-CognitoUserPoolClientId`,
      ),
      AUTH_COGNITO_REGION: this.region,
      BUILD_MARKER: imageDigest
        ? `${imageTag ?? 'no-tag'}@${imageDigest}`
        : (imageTag ?? 'unset'),
    };

    // Fingerprint the env-var config so non-image deploys rotate session IDs.
    // cdk.Fn.importValue tokens stringify to deterministic placeholders, so
    // an upstream value change won't bump the fingerprint — but env-var
    // ADD/REMOVE or literal-value changes (URLs, ARN templates, defaults)
    // will. DJB2 is intentional: this is a non-security fingerprint, and
    // sha256 here trips CodeQL's password-hash detector with a false
    // positive because the dict references (but does not contain) secrets.
    const configFingerprint = (() => {
      const s = JSON.stringify(runtimeEnvVars);
      let h = 5381;
      for (let i = 0; i < s.length; i++) {
        h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    })();

    resources.agentBuildTag = imageDigest
      ? `${imageDigest.replace('sha256:', '').substring(0, 12)}-${configFingerprint}`
      : `${imageTag ?? ''}-${configFingerprint}`;

    const artifact = imageDigest
      ? agentcore.AgentRuntimeArtifact.fromImageUri(
          `${resources.ecrRepository.repositoryUri}@${imageDigest}`,
        )
      : imageTag
        ? agentcore.AgentRuntimeArtifact.fromEcrRepository(resources.ecrRepository, imageTag)
        : undefined;

    // Keep the Runtime security group independent of the image-gated Runtime.
    // AgentCore ENIs can survive Runtime deletion for hours, so deleting this
    // group in the same deployment can leave CloudFormation waiting on an
    // in-use security group. The construct ID intentionally matches the ID the
    // AgentCore L2 previously created implicitly, preserving its logical ID.
    const runtimeSecurityGroup = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc: resources.vpc,
      allowAllOutbound: true,
    });

    if (artifact) {
      resources.runtime = new agentcore.Runtime(this, 'AgentCoreRuntime', {
        runtimeName: `psd_agent_${environment}`,
        agentRuntimeArtifact: artifact,
        executionRole: resources.agentCoreExecutionRole,
        // AgentCore only supports specific AZ IDs: use1-az1, use1-az2, use1-az4.
        // Our VPC includes us-east-1a (use1-az6) which is NOT supported.
        // Filter to only us-east-1b (use1-az1) and us-east-1c (use1-az2).
        // NOTE: AZ name-to-ID mapping varies per account. If deploying in a
        // different account, verify AZ IDs with: aws ec2 describe-availability-zones
        networkConfiguration: agentcore.RuntimeNetworkConfiguration.usingVpc(this, {
          vpc: resources.vpc,
          vpcSubnets: {
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
            availabilityZones: ['us-east-1b', 'us-east-1c'],
          },
          securityGroups: [runtimeSecurityGroup],
        }),
        description: `PSD AI Agent Platform runtime (${environment})`,
        environmentVariables: runtimeEnvVars,
        lifecycleConfiguration: {
          idleRuntimeSessionTimeout: cdk.Duration.minutes(props.config.agent.microVmIdleTimeoutMinutes),
        },
      });

      cdk.Tags.of(resources.runtime).add('Environment', environment);
      cdk.Tags.of(resources.runtime).add('ManagedBy', 'cdk');
      cdk.Tags.of(resources.runtime).add('Project', 'AIStudio');
    }

    // =====================================================================
    // 6b. Cedar Policies — S3 Upload
    // =====================================================================
    // Upload Cedar governance policies to the workspace bucket under policies/.
    // AgentCore reads these at session start. Policies can be updated by
    // re-uploading to S3 without redeploying the stack.

    // IMPORTANT: prune=false avoids deleting other objects under policies/, but
    // means renamed/deleted Cedar files persist in S3 indefinitely. If you rename
    // a .cedar file, manually delete the old version from S3 to prevent AgentCore
    // from loading stale policies:
    //   aws s3 rm s3://<bucket>/policies/cedar/<old-filename>.cedar
    new s3deploy.BucketDeployment(this, 'CedarPolicyDeployment', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '..', 'policies'))],
      destinationBucket: resources.workspaceBucket,
      destinationKeyPrefix: 'policies/',
      prune: false,
    });
  }

  private createSkillBuilder(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 6c. Skill Builder Lambda — per-promotion scan + npm install (#910)
    // =====================================================================
    // Invoked per skill promotion. Downloads draft from S3, scans for secrets/
    // PII/npm vulnerabilities, runs npm install in /tmp, uploads built skill to
    // the destination prefix, and updates the skill registry in Aurora.
    // No network route to microVMs — IAM scoped to skills bucket + Aurora only.

    const skillBuilderRole = ServiceRoleFactory.createLambdaRole(this, 'SkillBuilderLambdaRole', {
      functionName: 'psd-agent-skill-builder',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      s3Buckets: [{ name: resources.workspaceBucket.bucketName }],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraDataAccess',
            effect: iam.Effect.ALLOW,
            actions: ['rds-data:ExecuteStatement', 'rds-data:BatchExecuteStatement'],
            resources: [props.databaseResourceArn],
          })],
        }),
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'DatabaseSecretRead',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });

    const skillBuilderLogGroup = new logs.LogGroup(this, 'SkillBuilderLogGroup', {
      logGroupName: `/aws/lambda/${resources.skillBuilderFunctionName}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(skillBuilderLogGroup).add('Environment', environment);
    cdk.Tags.of(skillBuilderLogGroup).add('ManagedBy', 'cdk');

    const skillBuilderLambda = new lambda.Function(this, 'SkillBuilderLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      reservedConcurrentExecutions: 1, // serialize async promotions (REV-INFRA-128)
      functionName: resources.skillBuilderFunctionName,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-skill-builder'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-skill-builder');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 2048, // Memory-intensive: npm install + file scanning
      timeout: cdk.Duration.minutes(5),
      architecture: lambda.Architecture.ARM_64,
      role: skillBuilderRole,
      logGroup: skillBuilderLogGroup,
      environment: {
        ENVIRONMENT: environment,
        SKILLS_BUCKET: resources.workspaceBucket.bucketName,
        DATABASE_RESOURCE_ARN: props.databaseResourceArn,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
      },
    });
    cdk.Tags.of(skillBuilderLambda).add('Environment', environment);
    cdk.Tags.of(skillBuilderLambda).add('ManagedBy', 'cdk');

    // SSM parameter for cross-stack reference
    const skillBuilderParam = new ssm.StringParameter(this, 'SkillBuilderLambdaArnParam', {
      parameterName: `/aistudio/${environment}/agent-skill-builder-lambda-arn`,
      stringValue: skillBuilderLambda.functionArn,
      description: 'Skill Builder Lambda function ARN',
    });
    cdk.Tags.of(skillBuilderParam).add('Environment', environment);
    cdk.Tags.of(skillBuilderParam).add('ManagedBy', 'cdk');
  }

  private createCronAndScheduler(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 7. Cron Lambda — Per-User Scheduled Tasks
    // =====================================================================
    // Invoked by EventBridge Scheduler entries (one per user-defined schedule).
    // The Scheduler Sync Lambda (below) creates/updates/deletes those entries
    // based on DynamoDB Stream events from the schedules table.
    // This Lambda processes exactly one schedule invocation at a time — no
    // batch, no stagger, no hard cap. The agent-owner relationship is 1:1
    // between a schedule row and an EventBridge Scheduler entry.

    resources.cronLogGroup = new logs.LogGroup(this, 'CronLogGroup', {
      logGroupName: `/aws/lambda/${resources.cronFunctionName}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.cronLogGroup).add('Environment', environment);
    cdk.Tags.of(resources.cronLogGroup).add('ManagedBy', 'cdk');

    // A promotion writes this delayed resolver before calling ECS RunTask.
    // The eight-minute delay exceeds ECS's eventual-consistency window, so a
    // lost RunTask response cannot leave the promoted row non-terminal forever.
    resources.cronReconciliationQueue = new sqs.Queue(
      this,
      'CronReconciliationQueue',
      {
        queueName: `psd-agent-cron-reconciliation-${environment}`,
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        retentionPeriod: cdk.Duration.days(2),
        // Six times the 15-minute Lambda timeout, per SQS/Lambda guidance.
        visibilityTimeout: cdk.Duration.minutes(90),
        deadLetterQueue: {
          queue: resources.agentAsyncDlq,
          maxReceiveCount: 3,
        },
      },
    );
    cdk.Tags.of(resources.cronReconciliationQueue)
      .add('Environment', environment);
    cdk.Tags.of(resources.cronReconciliationQueue)
      .add('ManagedBy', 'cdk');

    resources.cronLambda = new lambda.Function(this, 'CronLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      // Explicitly bound Lambda's accepted-event queue to one hour. The fire
      // marker spans this horizon plus Scheduler's separate one-hour delivery
      // horizon and a five-minute margin.
      maxEventAge: cdk.Duration.hours(1),
      retryAttempts: 2,
      // Fleet-level capacity. Per-schedule overlap is guarded by the
      // conditional session-lock put in lambdas/agent-cron/job-lock.ts.
      // Room for everyone's 7:00 AM briefs at once: 16 on the busiest morning in
      // December 2026. Past this, runs start late and the throttle alarm fires.
      reservedConcurrentExecutions: 20,
      functionName: resources.cronFunctionName,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-cron'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-cron');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            // Docker fallback uses npm because the standard Node.js bundling image
            // does not include bun. The package.json uses only standard npm-compatible
            // deps, so dependency trees are equivalent. Local bundling (above) uses bun.
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: props.config.compute.lambdaMemory,
      // Single-user invocation: AgentCore response times for a cron fire
      // combine (a) per-deploy cold-start which includes an S3 workspace
      // restore — post-parallelization typically 30–90s for a 10k-file
      // workspace; (b) OpenClaw gateway startup ~5s; (c) model + tool
      // time for the actual scheduled task (research briefs run 2–5 min).
      // Previous 5-minute timeout hit ceiling on every cold fire and
      // 15 min is Lambda's hard ceiling. The morning brief on May 1, 2026
      // hit our 13-min client-side abort while the agent was still
      // streaming heartbeats every 30s — it just hadn't finished yet.
      //
      // The ordering harness-deadline < abort < Lambda-timeout still holds,
      // but the first two are NO LONGER CONSTANTS: they are derived from the
      // Lambda's real remaining time (lambdas/agent-cron/turn-deadline.ts).
      // The old fixed 840s/870s pair silently assumed the turn starts when the
      // request is sent; it starts once AgentCore has cold-started the microVM,
      // and on 2026-07-27 that ~47s gap made the abort fire 5.6s BEFORE the
      // agent finished, discarding a completed 13.7-minute dispatch.
      //
      // A turn that genuinely needs longer than this Lambda is now promoted to
      // the background job-runner rather than truncated (JOB_* env below).
      timeout: cdk.Duration.minutes(15),
      architecture: lambda.Architecture.ARM_64,
      role: resources.cronLambdaRole,
      logGroup: resources.cronLogGroup,
      environment: {
        ENVIRONMENT: environment,
        SCHEDULES_TABLE: resources.schedulesTable.tableName,
        ...this.chatAppEnvironment(environment),
        DATABASE_RESOURCE_ARN: props.databaseResourceArn,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
        AWS_ACCOUNT_ID: this.account,
        AGENT_INVOCATION_SIGNING_SECRET_ID: resources.agentInvocationSigningSecret.secretName,
        // Must match the router so cron and interactive turns share one
        // build-rotated owner runtime while their deployment-stable workspace
        // lock continues to span old/new microVM overlap.
        AGENT_BUILD_TAG: resources.agentBuildTag,
        ROUTER_QUEUE_URL: resources.routerQueue.queueUrl,
        SCHEDULE_RECONCILIATION_QUEUE_URL:
          resources.cronReconciliationQueue.queueUrl,
        // One row per delivered scheduled post so a reply in that Chat thread
        // reaches this run's conversation (#1891), and one per schedule naming
        // the Chat session its runs share.
        THREAD_SESSIONS_TABLE: resources.threadSessionsTable.tableName,
        // Gives each scheduled post's Chat session a title. The Chat app needs
        // Agentic features on; without it Google refuses the update.
        CHAT_SESSION_TITLES: 'true',
        // Every run of a schedule posts into one Chat session instead of
        // opening a new one each time.
        SCHEDULES_SHARE_SESSION: 'true',
        // Used for exactly one call: minting the owner's re-authorization
        // link for a schedule that failed on a revoked Google grant (#1890).
        // Empty → the owner still gets the failure DM, worded without a link.
        APP_BASE_URL: props.appBaseUrl ?? '',
        AGENT_INTERNAL_API_KEY_SECRET_ID:
          resources.agentInternalApiKeySecret.secretName,
      },
    });

    cdk.Tags.of(resources.cronLambda).add('Environment', environment);
    cdk.Tags.of(resources.cronLambda).add('ManagedBy', 'cdk');

    resources.agentInvocationSigningSecret.grantRead(resources.cronLambdaRole);
    resources.agentInternalApiKeySecret.grantRead(resources.cronLambdaRole);
    resources.routerQueue.grantSendMessages(resources.cronLambdaRole);
    resources.cronReconciliationQueue.grantSendMessages(
      resources.cronLambdaRole,
    );
    resources.cronLambda.addEventSource(
      new lambdaEventSources.SqsEventSource(
        resources.cronReconciliationQueue,
        {
          batchSize: 1,
          maxBatchingWindow: cdk.Duration.seconds(0),
          // Preserve most of cron's reserved concurrency for live schedules.
          maxConcurrency: 2,
        },
      ),
    );

    // CloudWatch Logs permissions are granted automatically by CDK when the
    // function is constructed with a managed logGroup prop (see CronLambda
    // below) — no managed policy needed, and scoping to the named group is
    // tighter than AWSLambdaBasicExecutionRole's blanket logs:* on *.

    // =====================================================================
    // 7b. EventBridge Scheduler — per-user schedule entries
    // =====================================================================
    // EventBridge Scheduler (not Rules) hosts one schedule per user-defined
    // row in the AgentSchedulesTable. Scheduler supports per-entry timezone,
    // up to 1M schedules per account, and individual payloads per target —
    // all required for user-owned, independently-timed schedules.
    //
    // The Scheduler service assumes `schedulerInvokeRole` to invoke the Cron
    // Lambda. Entries are created/updated/deleted only by the authenticated
    // Next.js broker; the model-facing AgentCore role has no schedule-table,
    // Scheduler, or PassRole authority.

    resources.scheduleGroup = new scheduler.CfnScheduleGroup(this, 'AgentScheduleGroup', {
      name: `psd-agent-${environment}`,
    });
    cdk.Tags.of(resources.scheduleGroup).add('Environment', environment);
    cdk.Tags.of(resources.scheduleGroup).add('ManagedBy', 'cdk');

    // Role that EventBridge Scheduler assumes to invoke the Cron Lambda.
    resources.schedulerInvokeRole = new iam.Role(this, 'SchedulerInvokeRole', {
      roleName: `psd-agent-scheduler-invoke-${environment}`,
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
      description: 'Assumed by EventBridge Scheduler to invoke the agent cron Lambda',
    });
    resources.cronLambda.grantInvoke(resources.schedulerInvokeRole);
    resources.agentAsyncDlq.grantSendMessages(resources.schedulerInvokeRole);
  }

  /**
   * Existing EventBridge Scheduler targets retain their original Input and
   * delivery policy across deployments. Backfill the immutable scheduled-time
   * context, alarmed DLQ, and bounded retry policy during rollout. A shared
   * DynamoDB mutation lock prevents the full Scheduler replacement request
   * from overwriting a concurrent owner update.
   */
  private createScheduleTargetBackfill(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): lambda.Function {
    const { environment } = props;
    const functionName = `psd-agent-schedule-target-backfill-${environment}`;
    const groupName = `psd-agent-${environment}`;
    const scheduleArn =
      `arn:aws:scheduler:${this.region}:${this.account}:schedule/${groupName}/*`;
    const role = ServiceRoleFactory.createLambdaRole(
      this,
      'ScheduleTargetBackfillRole',
      {
        functionName,
        environment,
        region: this.region,
        account: this.account,
        vpcEnabled: false,
        dynamodbTables: [],
        additionalPolicies: [
          new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                sid: 'ScheduleTargetBackfillUpdateTargets',
                effect: iam.Effect.ALLOW,
                actions: [
                  'scheduler:GetSchedule',
                  'scheduler:UpdateSchedule',
                ],
                resources: [scheduleArn],
              }),
              new iam.PolicyStatement({
                sid: 'ScheduleTargetBackfillPassInvokeRole',
                effect: iam.Effect.ALLOW,
                actions: ['iam:PassRole'],
                resources: [resources.schedulerInvokeRole.roleArn],
                conditions: {
                  StringEquals: {
                    'iam:PassedToService': 'scheduler.amazonaws.com',
                  },
                },
              }),
              new iam.PolicyStatement({
                sid: 'ScheduleTargetBackfillRecords',
                effect: iam.Effect.ALLOW,
                actions: [
                  'dynamodb:GetItem',
                  'dynamodb:PutItem',
                  'dynamodb:DeleteItem',
                  'dynamodb:UpdateItem',
                  'dynamodb:Scan',
                ],
                resources: [resources.schedulesTable.tableArn],
                conditions: {
                  StringEquals: {
                    'aws:ResourceTag/Environment': environment,
                    'aws:ResourceTag/ManagedBy': 'cdk',
                  },
                },
              }),
              new iam.PolicyStatement({
                sid: 'ScheduleTargetBackfillReadOwners',
                effect: iam.Effect.ALLOW,
                actions: ['dynamodb:Query'],
                resources: [
                  resources.usersTable.tableArn,
                  `${resources.usersTable.tableArn}/index/email-index`,
                ],
                conditions: {
                  StringEquals: {
                    'aws:ResourceTag/Environment': environment,
                    'aws:ResourceTag/ManagedBy': 'cdk',
                  },
                },
              }),
            ],
          }),
        ],
      },
    );
    // AWS does not support resource-level authorization for ListSchedules.
    // Keep the required wildcard outside the factory validator; runtime always
    // supplies the fixed GroupName and all mutating actions remain ARN-scoped.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ScheduleTargetBackfillReadGroup',
      effect: iam.Effect.ALLOW,
      actions: ['scheduler:ListSchedules'],
      resources: ['*'],
    }));
    // Self-invocation for continuation paging. The ARN is FORMATTED from the
    // known functionName rather than read off the Function construct: a
    // `backfill.functionArn` reference emits Fn::GetAtt into the role's
    // DefaultPolicy, while CDK also makes CfnFunction DependsOn that same
    // DefaultPolicy (Function adds a node dependency on its role, which covers
    // the role's child policy). That is a CloudFormation resource cycle —
    // synth passes and the deploy fails with "Circular dependency between
    // resources: [ScheduleTargetBackfillLambda, ScheduleTargetBackfillRole
    // DefaultPolicy, ScheduleTargetBackfillLambdaEventInvokeConfig]".
    // functionName is deterministic here, so the literal ARN is exact.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ScheduleTargetBackfillContinue',
      effect: iam.Effect.ALLOW,
      actions: ['lambda:InvokeFunction'],
      resources: [
        this.formatArn({
          service: 'lambda',
          resource: 'function',
          arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
          resourceName: functionName,
        }),
      ],
    }));
    const logGroup = new logs.LogGroup(
      this,
      'ScheduleTargetBackfillLogGroup',
      {
        logGroupName: `/aws/lambda/${functionName}`,
        retention: props.config.monitoring.logRetention,
        removalPolicy: environment === 'prod'
          ? cdk.RemovalPolicy.RETAIN
          : cdk.RemovalPolicy.DESTROY,
      },
    );
    cdk.Tags.of(logGroup).add('Environment', environment);
    cdk.Tags.of(logGroup).add('ManagedBy', 'cdk');

    const backfill = new lambda.Function(
      this,
      'ScheduleTargetBackfillLambda',
      {
        functionName,
        runtime: AGENT_LAMBDA_RUNTIME,
        handler: 'index.handler',
        code: this.scheduleTargetBackfillCode(),
        memorySize: 512,
        timeout: cdk.Duration.minutes(10),
        architecture: lambda.Architecture.ARM_64,
        role,
        logGroup,
        deadLetterQueue: resources.agentAsyncDlq,
        retryAttempts: 2,
        environment: {
          SCHEDULE_GROUP: groupName,
          SCHEDULES_TABLE: resources.schedulesTable.tableName,
          USERS_TABLE: resources.usersTable.tableName,
          SCHEDULE_DLQ_ARN: resources.agentAsyncDlq.queueArn,
        },
      },
    );
    cdk.Tags.of(backfill).add('Environment', environment);
    cdk.Tags.of(backfill).add('ManagedBy', 'cdk');

    // The invocation deliberately lives in FrontendStackEcs. That stack
    // deploys after AgentPlatformStack and makes the trigger depend on the ECS
    // service update, guaranteeing every live owner-mutation path understands
    // the shared DynamoDB lock before this full Scheduler-target replacement
    // can start.
    return backfill;
  }

  private scheduleTargetBackfillCode(): lambda.Code {
    const inputDir = path.join(
      __dirname,
      '..',
      'lambdas',
      'agent-schedule-target-backfill',
    );
    return lambda.Code.fromAsset(inputDir, {
      assetHashType: cdk.AssetHashType.SOURCE,
      bundling: {
        image: AGENT_LAMBDA_RUNTIME.bundlingImage,
        local: {
          tryBundle(outputDir: string): boolean {
            try {
              execSync('bun install && bunx tsc', {
                cwd: inputDir,
                stdio: 'inherit',
              });
              execSync(`cp -r dist/* ${outputDir}/`, {
                cwd: inputDir,
                stdio: 'inherit',
              });
              execSync(`cp package.json ${outputDir}/`, {
                cwd: inputDir,
                stdio: 'inherit',
              });
              execSync('bun install --production', {
                cwd: outputDir,
                stdio: 'inherit',
              });
              return true;
            } catch {
              return false;
            }
          },
        },
        command: [
          'bash',
          '-c',
          [
            'npm install',
            'npm run build',
            'cp -r dist/* /asset-output/',
            'cp package.json /asset-output/',
            'cd /asset-output && npm install --production',
          ].join(' && '),
        ],
      },
    });
  }

  private createTriageFoundation(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 7d. Email Triage fanout — dispatcher + worker + FIFO work queue (#1172)
    // =====================================================================
    // Replaces the old single psd-agent-triage-poll Lambda's in-process
    // serial user loop (#996 item 6). Flow:
    //   EventBridge (5-min "poll" / daily "learn") → DISPATCHER Lambda lists
    //   enabled users → one SQS FIFO message per user → WORKER Lambda does the
    //   per-user work (live triage / initial-inbox sweep slice / nightly
    //   learning). FIFO MessageGroupId = userEmail gives per-user
    //   single-flight (the cursor-safety invariant the old
    //   reservedConcurrency=1 provided) while users run in parallel. A DLQ
    //   captures poison users so one bad row can't wedge the queue.
    // See docs/operations/email-triage.md.

    // ---- FIFO work queue + DLQ -------------------------------------------
    resources.triageWorkDlq = new sqs.Queue(this, 'TriageWorkDLQ', {
      queueName: `psd-agent-triage-work-dlq-${environment}.fifo`,
      fifo: true,
      contentBasedDeduplication: false,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    cdk.Tags.of(resources.triageWorkDlq).add('Environment', environment);
    cdk.Tags.of(resources.triageWorkDlq).add('ManagedBy', 'cdk');

    resources.triageWorkQueue = new sqs.Queue(this, 'TriageWorkQueue', {
      queueName: `psd-agent-triage-work-${environment}.fifo`,
      fifo: true,
      // Explicit dedup ids are supplied per message (poll = 5-min bucket,
      // learn = date, sweep = page cursor), so content-based dedup is off.
      contentBasedDeduplication: false,
      // High-throughput FIFO: parallelism scales with distinct groups
      // (users), not a single global rate.
      fifoThroughputLimit: sqs.FifoThroughputLimit.PER_MESSAGE_GROUP_ID,
      deduplicationScope: sqs.DeduplicationScope.MESSAGE_GROUP,
      // Visibility >= 6x worker timeout (240s) → 24 min minimum; 30 min here.
      visibilityTimeout: cdk.Duration.minutes(30),
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: { queue: resources.triageWorkDlq, maxReceiveCount: 3 },
    });
    cdk.Tags.of(resources.triageWorkQueue).add('Environment', environment);
    cdk.Tags.of(resources.triageWorkQueue).add('ManagedBy', 'cdk');

    // ---- Worker role (per-user work: Gmail/Bedrock/AgentCore/Chat) -------
    resources.triageWorkerRole = ServiceRoleFactory.createLambdaRole(this, 'TriageWorkerLambdaRole', {
      functionName: 'psd-agent-triage-worker',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      // ServiceRoleFactory grants base DynamoDB CRUD on the named tables;
      // the additional resources policy below covers per-user OAuth
      // secrets and Bedrock invocation.
      dynamodbTables: [
        { name: resources.usersTable.tableName },
        { name: resources.triageTable.tableName },
      ],
      additionalPolicies: [
        // Per-user OAuth refresh tokens + the shared OAuth client creds.
        // Wildcard on per-user path because we evaluate every opted-in
        // user each tick and don't know the set in advance.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'WorkspaceTokenRead',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [
              `arn:aws:secretsmanager:${this.region}:${this.account}:secret:psd-agent-creds/${environment}/user/*`,
              `arn:aws:secretsmanager:${this.region}:${this.account}:secret:psd-agent/${environment}/google-oauth-client-*`,
            ],
          })],
        }),
        // Bedrock Nova Micro for the LLM fallback path.
        //
        // Cross-region inference profiles (`us.*` prefix) route the actual
        // model invocation to whichever underlying region has capacity —
        // observed us-west-2 in production (2026-05-22 incident: every
        // call returned 403 because the policy only granted us-east-1).
        // Use wildcard region on the foundation-model resource so the
        // inference profile's downstream invocations are authorised
        // regardless of where AWS routes them. Inference-profile resource
        // stays scoped to this region/account because the profile itself
        // is regional.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'BedrockNovaMicroInvoke',
            effect: iam.Effect.ALLOW,
            actions: ['bedrock:InvokeModel', 'bedrock:Converse'],
            resources: [
              `arn:aws:bedrock:*::foundation-model/amazon.nova-micro-v1:0`,
              `arn:aws:bedrock:*::foundation-model/us.amazon.nova-micro-v1:0`,
              `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.amazon.nova-micro-v1:0`,
              // Haiku as the documented fallback if Nova Micro quality is poor —
              // grant now so swap-in doesn't require an IAM change. Same
              // cross-region wildcard for the same reason as nova-micro.
              `arn:aws:bedrock:*::foundation-model/anthropic.claude-3-5-haiku-20241022-v1:0`,
              `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/us.anthropic.claude-3-5-haiku-20241022-v1:0`,
            ],
          })],
        }),
        // AgentCore Runtime invocation — Phase 1.5 @psd/Task gesture
        // hands off to the user's agent (per their MEMORY.md
        // instructions + skills) to create a task in their preferred
        // task system. Scoped to all runtimes in the account/region;
        // the per-runtime ID is set via env var.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AgentCoreInvokeForTasks',
            effect: iam.Effect.ALLOW,
            actions: [
              'bedrock-agentcore:InvokeAgentRuntime',
              'bedrock-agentcore:InvokeAgentRuntimeForUser',
            ],
            resources: [
              `arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/*`,
            ],
          })],
        }),
        // SSM Parameter Store — same pattern the cron Lambda uses to
        // resolve the AgentCore Runtime ID at runtime rather than
        // pinning at deploy time.
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'SSMParameterReadForRuntimeId',
            effect: iam.Effect.ALLOW,
            actions: ['ssm:GetParameter', 'ssm:GetParameters'],
            resources: [
              `arn:aws:ssm:${this.region}:${this.account}:parameter/aistudio/${environment}/*`,
            ],
          })],
        }),
      ],
    });
  }

  private createTriageWorker(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    const triageWorkerLogGroup = new logs.LogGroup(this, 'TriageWorkerLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-triage-worker-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(triageWorkerLogGroup).add('Environment', environment);
    cdk.Tags.of(triageWorkerLogGroup).add('ManagedBy', 'cdk');

    const triageMetricNamespace = `PSD/AgentPlatform/${environment}`;
    const untrustedLabelMetricName = 'TriageUntrustedLabelMappings';
    new logs.MetricFilter(this, 'TriageUntrustedLabelMappingMetric', {
      logGroup: triageWorkerLogGroup,
      metricNamespace: triageMetricNamespace,
      metricName: untrustedLabelMetricName,
      filterPattern: logs.FilterPattern.stringValue(
        '$.evt',
        '=',
        'untrusted_label_mapping',
      ),
      metricValue: '1',
      defaultValue: 0,
    });

    const untrustedLabelMappingAlarm = new cloudwatch.Alarm(
      this,
      'TriageUntrustedLabelMappingAlarm',
      {
        alarmName:
          `psd-agent-triage-untrusted-label-mapping-${environment}`,
        alarmDescription:
          'Email triage rejected an untrusted label mapping — a user poll is fail-closed',
        metric: new cloudwatch.Metric({
          namespace: triageMetricNamespace,
          metricName: untrustedLabelMetricName,
          period: cdk.Duration.minutes(5),
          statistic: 'Sum',
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      },
    );
    notifyAgentAlarm(untrustedLabelMappingAlarm, resources);

    resources.triageWorkerRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TriageWorkerLogsCorrectArn',
      effect: iam.Effect.ALLOW,
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/psd-agent-triage-worker-${environment}:*`,
      ],
    }));

    // Read MEMORY.md from each user's S3 workspace prefix.
    resources.triageWorkerRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TriageWorkerReadWorkspaceMemory',
      effect: iam.Effect.ALLOW,
      actions: ['s3:GetObject'],
      resources: [`${resources.workspaceBucket.bucketArn}/*/MEMORY.md`],
    }));

    // Shared code asset — the whole agent-triage-poll dir compiles all
    // *.ts to dist; worker + dispatcher select different handlers off the
    // same bundle, so CDK builds/uploads it once.
    resources.triageLambdaCode = lambda.Code.fromAsset(
      path.join(__dirname, '..', 'lambdas', 'agent-triage-poll'),
      {
        assetHashType: cdk.AssetHashType.SOURCE,
        bundling: {
          image: AGENT_LAMBDA_RUNTIME.bundlingImage,
          local: {
            tryBundle(outputDir: string): boolean {
              try {
                const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-triage-poll');
                execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                return true;
              } catch (e) {

                console.error('Local bundling failed, falling back to Docker:', e);
                return false;
              }
            },
          },
          command: [
            'bash', '-c',
            [
              'npm install',
              'npm run build',
              'cp -r dist/* /asset-output/',
              'cp package.json /asset-output/',
              'cd /asset-output && npm install --production',
            ].join(' && '),
          ],
        },
      },
    );

    const triageWorkerLambda = new lambda.Function(this, 'TriageWorkerLambda', {
      functionName: `psd-agent-triage-worker-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'worker.handler',
      code: resources.triageLambdaCode,
      memorySize: 1024,
      // One SQS message = one user's poll / sweep slice / learning run.
      // 4 min covers a slow sweep page (~50 messages × LLM) with headroom
      // under the queue's 30-min visibility timeout (>= 6× this).
      timeout: cdk.Duration.minutes(4),
      role: resources.triageWorkerRole,
      logGroup: triageWorkerLogGroup,
      environment: {
        ENVIRONMENT: environment,
        TRIAGE_TABLE: resources.triageTable.tableName,
        USERS_TABLE: resources.usersTable.tableName,
        ...this.chatAppEnvironment(environment),
        // Lambda reads <prefix>/MEMORY.md from this bucket to extract the
        // user's task-creation instructions and embed them in the
        // AgentCore prompt verbatim.
        WORKSPACE_BUCKET: resources.workspaceBucket.bucketName,
        // Sweep continuations re-enqueue onto this queue (worker → worker).
        TRIAGE_WORK_QUEUE_URL: resources.triageWorkQueue.queueUrl,
        // Override knob — set to 'us.anthropic.claude-3-5-haiku-...' to
        // fall back from Nova Micro without redeploy.
        TRIAGE_LLM_MODEL_ID: 'us.amazon.nova-micro-v1:0',
        AGENT_INVOCATION_SIGNING_SECRET_ID: resources.agentInvocationSigningSecret.secretName,
        // AGENTCORE_RUNTIME_ID intentionally NOT set — resolved from SSM
        // at runtime (same pattern as router/cron Lambdas).
        AWS_ACCOUNT: this.account,
      },
      architecture: lambda.Architecture.ARM_64,
      // Bounded concurrency across users. Per-user single-flight is
      // enforced by the FIFO MessageGroupId (userEmail), so a per-user
      // cursor is never processed by two invocations at once — this cap
      // just limits total parallelism (and downstream Bedrock/Gmail load).
      reservedConcurrentExecutions: 25,
    });
    cdk.Tags.of(triageWorkerLambda).add('Environment', environment);
    cdk.Tags.of(triageWorkerLambda).add('ManagedBy', 'cdk');
    resources.agentInvocationSigningSecret.grantRead(resources.triageWorkerRole);

    // Worker consumes the FIFO queue (SqsEventSource grants consume) and
    // re-enqueues sweep continuations (needs send).
    triageWorkerLambda.addEventSource(
      new lambdaEventSources.SqsEventSource(resources.triageWorkQueue, {
        // FIFO: no maxBatchingWindow (unsupported). Small batch keeps a
        // poison message's blast radius tiny; partial-batch failures let a
        // good record in the same group succeed.
        batchSize: 5,
        reportBatchItemFailures: true,
      }),
    );
    resources.triageWorkQueue.grantSendMessages(triageWorkerLambda);

    // ---- Dispatcher (fan-out) -------------------------------------------
  }

  private createTriageDispatcher(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // Lists enabled users and enqueues one message per user. Minimal perms:
    // scan the triage table (via ServiceRoleFactory) + send to the queue.
    const triageDispatcherRole = ServiceRoleFactory.createLambdaRole(this, 'TriageDispatcherLambdaRole', {
      functionName: 'psd-agent-triage-dispatcher',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      dynamodbTables: [{ name: resources.triageTable.tableName }],
    });

    const triageDispatcherLogGroup = new logs.LogGroup(this, 'TriageDispatcherLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-triage-dispatcher-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(triageDispatcherLogGroup).add('Environment', environment);
    cdk.Tags.of(triageDispatcherLogGroup).add('ManagedBy', 'cdk');

    triageDispatcherRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TriageDispatcherLogsCorrectArn',
      effect: iam.Effect.ALLOW,
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/psd-agent-triage-dispatcher-${environment}:*`,
      ],
    }));

    const triageDispatcherLambda = new lambda.Function(this, 'TriageDispatcherLambda', {
      functionName: `psd-agent-triage-dispatcher-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'dispatcher.handler',
      code: resources.triageLambdaCode,
      memorySize: 512,
      timeout: cdk.Duration.minutes(2),
      role: triageDispatcherRole,
      logGroup: triageDispatcherLogGroup,
      environment: {
        ENVIRONMENT: environment,
        TRIAGE_TABLE: resources.triageTable.tableName,
        TRIAGE_WORK_QUEUE_URL: resources.triageWorkQueue.queueUrl,
      },
      architecture: lambda.Architecture.ARM_64,
    });
    cdk.Tags.of(triageDispatcherLambda).add('Environment', environment);
    cdk.Tags.of(triageDispatcherLambda).add('ManagedBy', 'cdk');
    resources.triageWorkQueue.grantSendMessages(triageDispatcherLambda);

    // EventBridge Rule fires the dispatcher every 5 minutes for the live
    // poll (+ sweep kicks). Rule (not Scheduler) is the right primitive for
    // a global fixed cadence — simpler IAM + a constant payload.
    const triagePollRule = new events.Rule(this, 'TriagePollRule', {
      ruleName: `psd-agent-triage-poll-${environment}`,
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      description: 'Every-5-minute triage dispatch (poll + sweep kicks)',
    });
    triagePollRule.addTarget(
      new eventsTargets.LambdaFunction(triageDispatcherLambda, {
        event: events.RuleTargetInput.fromObject({ job: 'poll' }),
      }),
    );
    cdk.Tags.of(triagePollRule).add('Environment', environment);
    cdk.Tags.of(triagePollRule).add('ManagedBy', 'cdk');

    // Daily rule fires the dispatcher for the nightly correction-driven
    // learning job. 09:00 UTC ≈ 01:00-02:00 America/Los_Angeles.
    const triageLearnRule = new events.Rule(this, 'TriageLearnRule', {
      ruleName: `psd-agent-triage-learn-${environment}`,
      schedule: events.Schedule.cron({ minute: '0', hour: '9' }),
      description: 'Nightly correction-driven learning dispatch',
    });
    triageLearnRule.addTarget(
      new eventsTargets.LambdaFunction(triageDispatcherLambda, {
        event: events.RuleTargetInput.fromObject({ job: 'learn' }),
      }),
    );
    cdk.Tags.of(triageLearnRule).add('Environment', environment);
    cdk.Tags.of(triageLearnRule).add('ManagedBy', 'cdk');

    // DLQ alarm — a user landing in the DLQ (3 failed receives) needs
    // investigation; their triage is stalled until resolved.
    const triageWorkDlqAlarm = new cloudwatch.Alarm(this, 'TriageWorkDlqAlarm', {
      alarmName: `psd-agent-triage-work-dlq-${environment}`,
      alarmDescription:
        'Email triage work DLQ received messages — a user\'s poll/sweep/learn failed repeatedly',
      metric: resources.triageWorkDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    notifyAgentAlarm(triageWorkDlqAlarm, resources);
  }

  private createTriageDigest(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 7e. Triage Digest Lambda — psd-agent-triage-digest
    // =====================================================================
    // Per-user, invoked by EventBridge Scheduler at the user's configured
    // digestTime. Renders a Chat card summarising last 24h of decisions.
    // No LLM call — templated. Failure does not cascade.
    const triageDigestRole = ServiceRoleFactory.createLambdaRole(this, 'TriageDigestLambdaRole', {
      functionName: 'psd-agent-triage-digest',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      dynamodbTables: [{ name: resources.triageTable.tableName }],
    });

    const triageDigestLogGroup = new logs.LogGroup(this, 'TriageDigestLogGroup', {
      logGroupName: `/aws/lambda/${resources.triageDigestFunctionName}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(triageDigestLogGroup).add('Environment', environment);
    cdk.Tags.of(triageDigestLogGroup).add('ManagedBy', 'cdk');

    triageDigestRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TriageDigestLogsCorrectArn',
      effect: iam.Effect.ALLOW,
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [
        `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/lambda/${resources.triageDigestFunctionName}:*`,
      ],
    }));

    const triageDigestLambda = new lambda.Function(this, 'TriageDigestLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      functionName: resources.triageDigestFunctionName,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-triage-digest'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-triage-digest');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install',
                'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 512,
      timeout: cdk.Duration.minutes(2),
      role: triageDigestRole,
      logGroup: triageDigestLogGroup,
      environment: {
        ENVIRONMENT: environment,
        TRIAGE_TABLE: resources.triageTable.tableName,
        ...this.chatAppEnvironment(environment),
      },
      architecture: lambda.Architecture.ARM_64,
    });
    cdk.Tags.of(triageDigestLambda).add('Environment', environment);
    cdk.Tags.of(triageDigestLambda).add('ManagedBy', 'cdk');

    // The digest Lambda is invoked by per-user EventBridge Scheduler
    // entries created by the agent skill. Grant the scheduler invoke
    // role permission to call this Lambda (same role already covers
    // the cron Lambda) so the skill's CreateSchedule calls succeed.
    triageDigestLambda.grantInvoke(resources.schedulerInvokeRole);
  }

  private createRouterQueues(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 8. SQS Queue — Google Chat Pub/Sub Inbound
    // =====================================================================
    // Messages flow: Google Chat → GCP Pub/Sub → (push subscription to SQS) → Lambda
    // Dead-letter queue captures messages that fail processing after retries.
    //
    // PREREQUISITE: The GCP Pub/Sub → SQS bridge requires an SQS queue policy
    // granting sqs:SendMessage to the GCP push subscription's IAM principal.
    // This is configured outside CDK as part of the cross-cloud bridge setup.
    // See PR #902 prerequisites in the README for setup instructions.

    resources.routerDlq = new sqs.Queue(this, 'RouterDLQ', {
      queueName: `psd-agent-router-dlq-${environment}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    cdk.Tags.of(resources.routerDlq).add('Environment', environment);
    cdk.Tags.of(resources.routerDlq).add('ManagedBy', 'cdk');

    resources.routerQueue = new sqs.Queue(this, 'RouterQueue', {
      queueName: `psd-agent-router-${environment}`,
      // AWS recommends visibility timeout >= 6x Lambda timeout to prevent
      // duplicate processing. Router Lambda timeout is 15 min, so 90 min
      // minimum. If the agent genuinely takes longer than the Lambda max
      // and SQS redelivers, the dedup table (psd-agent-message-dedup-{env})
      // still blocks the duplicate from double-invoking AgentCore.
      visibilityTimeout: cdk.Duration.minutes(90),
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: {
        queue: resources.routerDlq,
        // Workspace contention is transferred to a fresh, bounded delayed
        // record by the router. Keep ordinary malformed/permanent failures on
        // the standard three-receive path so they reach the DLQ before the
        // four-day source retention expires.
        maxReceiveCount: ROUTER_QUEUE_MAX_RECEIVE_COUNT,
      },
    });
    cdk.Tags.of(resources.routerQueue).add('Environment', environment);
    cdk.Tags.of(resources.routerQueue).add('ManagedBy', 'cdk');

    // GCP Pub/Sub → SQS bridge is implemented as an HTTP API with a Google JWT
    // authorizer and a small Lambda forwarder (see Section 9b below). The earlier
    // Workload-Identity-Federation approach in agent-platform-setup.md is a
    // dead-end: GCP Pub/Sub push only sends a Google OIDC JWT, it does not
    // perform AWS SigV4 signing, so no IAM role swap can authorize it to call
    // SQS directly.
  }

  private createRouterLambda(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9. Router Lambda Function
    // =====================================================================

    resources.routerLogGroup = new logs.LogGroup(this, 'RouterLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-router-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(resources.routerLogGroup).add('Environment', environment);
    cdk.Tags.of(resources.routerLogGroup).add('ManagedBy', 'cdk');

    // Pre-build the Router Lambda locally using bun (consistent with build-lambdas.sh).
    // The bundling.local command runs first; Docker is the fallback. Since the project
    // uses bun (not npm), and the Docker bundling image doesn't have bun, local bundling
    // is the primary path. CI/CD should run build-lambdas.sh before cdk synth.
    resources.routerLambda = new lambda.Function(this, 'RouterLambda', {
      functionName: `psd-agent-router-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-router'),
        {
          // Force asset hash from source files so CDK detects code changes.
          // Without this, CDK caches the bundled output hash and may skip
          // Lambda code updates when only TypeScript source changes.
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-router');
                  // Build with all deps (including devDependencies for tsc)
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  // Copy compiled JS to output
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  // Copy package.json and install production-only deps in output
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {
                  // Log the error so build failures aren't silently swallowed.
                  // Docker fallback may use a different TS version, producing
                  // subtle bundle differences — surface the root cause here.

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                // Docker fallback: use npm since it's available in the bundling image
                'npm install',
                'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: props.config.compute.lambdaMemory,
      // Agent responses can take time: AgentCore microVM cold starts run
      // ~60s on their own; real research-heavy turns stream content for
      // another 3-5 min. 5 min was cutting it razor-thin — observed a
      // 848-char morning-brief reply arrive at the router 19s AFTER a
      // 5-min timeout, with the answer orphaned in the agent's memory
      // and Chat never seeing anything. 15 min is Lambda's hard ceiling
      // and is not user-visible; it only governs how long the Lambda
      // stays alive waiting on AgentCore. The agent still ends when it
      // ends — we just stop killing the request prematurely.
      // SQS visibilityTimeout below MUST stay >= 6x this value.
      timeout: cdk.Duration.minutes(15),
      // The router intentionally re-enqueues to its OWN trigger queue: a
      // Chat turn whose workspace is busy is deferred and retried
      // (deferWorkspaceTurn, bounded by WORKSPACE_DEFER_MAX_ATTEMPTS=180 /
      // 3 h), then a failed post becomes one delayed delivery record and
      // one settlement record, neither of which requeues again. Lambda's
      // default loop detection (TERMINATE) cuts any SQS→Lambda→SQS chain
      // at ~16 hops — far below the code's own budget — and silently drops
      // the user's turn (prod RecursiveInvocationsDropped since 11-09; AWS
      // Health notice 2026-11-23). The code-level bounds are the guard.
      recursiveLoop: lambda.RecursiveLoop.ALLOW,
      architecture: lambda.Architecture.ARM_64,
      role: resources.routerLambdaRole,
      logGroup: resources.routerLogGroup,
      tracing: props.config.monitoring.tracingEnabled
        ? lambda.Tracing.ACTIVE
        : lambda.Tracing.DISABLED,
      environment: {
        ENVIRONMENT: environment,
        USERS_TABLE: resources.usersTable.tableName,
        SIGNALS_TABLE: resources.signalsTable.tableName,
        // Chat-uploaded attachment bytes are delivered to the agent via
        // s3://<workspace-bucket>/<workspacePrefix>/attachments/ (#1138 F1).
        // The role already has PutObject via ServiceRoleFactory s3Buckets.
        WORKSPACE_BUCKET: resources.workspaceBucket.bucketName,
        MESSAGE_DEDUP_TABLE: resources.messageDedupTable.tableName,
        ROUTER_QUEUE_URL: resources.routerQueue.queueUrl,
        SESSION_LOCKS_TABLE: resources.sessionLocksTable.tableName,
        // Live message with a Stop button while a turn runs.
        CHAT_LIVE_PROGRESS: 'true',
        // Replies Chat renders as Markdown itself, tables included.
        CHAT_NATIVE_MARKDOWN: 'true',
        // Up to three of a person's chats at once. The agent image must support
        // it (turn_group.py), so an older image needs this turned off.
        CHATS_SIDE_BY_SIDE: 'true',
        // The one-time "New:" note (whats-new.ts).
        WHATS_NEW_NOTE: 'true',
        // Read-only here: the router resolves a reply in a scheduled post's
        // thread to that run's conversation (#1891). Cron owns the writes.
        THREAD_SESSIONS_TABLE: resources.threadSessionsTable.tableName,
        INTERAGENT_TABLE: resources.interAgentTable.tableName,
        MAX_INTERAGENT_MESSAGES_PER_HOUR: '5',
        GUARDRAIL_ID: props.guardrailId,
        GUARDRAIL_VERSION: props.guardrailVersion || 'DRAFT',
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName || 'aistudio',
        ...this.chatAppEnvironment(environment),
        TOKEN_LIMIT_PER_INTERACTION: '100000',
        // The Lambda decides whether an attempt is the one that dead-letters a
        // record; it must read that limit from the queue that enforces it
        // rather than keep its own copy.
        ROUTER_QUEUE_MAX_RECEIVE_COUNT: String(ROUTER_QUEUE_MAX_RECEIVE_COUNT),
        // Pass the runtime id directly rather than making every cold start pay
        // an SSM GetParameter. The router's own comment claimed the id "is not
        // known at CDK deploy time", but the SSM parameter a few hundred lines
        // below is populated from this very token at deploy time, so it plainly
        // is. 1,345 cold starts in 30 days each did a lookup they did not need.
        // The SSM fallback stays in the Lambda for out-of-band overrides.
        ...(resources.runtime
          ? { AGENTCORE_RUNTIME_ID: resources.runtime.agentRuntimeId }
          : {}),
        // K-12 safety: fail closed when guardrails are unavailable
        // Only allow messages from configured domain emails
        ALLOWED_DOMAINS: props.allowedDomains || 'psd401.net',
        // #1233 agnt_ auto-provisioning: the router calls the Next.js app's
        // account-request endpoint (Bearer shared secret) to ensure each staff
        // member's agnt_ Workspace account is provisioned via the OneSync sheet.
        // Empty APP_BASE_URL → the router hook is a no-op (fails closed).
        APP_BASE_URL: props.appBaseUrl ?? '',
        AGENT_INTERNAL_API_KEY_SECRET_ID: resources.agentInternalApiKeySecret.secretName,
        AGENT_INVOCATION_SIGNING_SECRET_ID: resources.agentInvocationSigningSecret.secretName,
        // Account ID needed to construct AgentCore Runtime ARN from the runtime ID
        AWS_ACCOUNT_ID: this.account,
        NODE_ENV: 'production',
        // AGENTCORE_RUNTIME_ID is intentionally NOT set here — it is resolved
        // from SSM at runtime because the Runtime resource is conditionally
        // created only when an image tag is provided via CDK context.
        //
        // AGENT_BUILD_TAG — identifier mixed into the AgentCore session ID
        // so deploys invalidate sticky-routed microVMs. Composed of:
        //   - imageDigest (or tag) — rotates on image change
        //   - configHash — rotates on env-var change (computed above)
        // Either kind of change forces the next user message to spawn a
        // fresh microVM with the current env snapshot. Without the
        // configHash component, an env-only deploy leaves users pinned to
        // the OLD microVM until idleRuntimeSessionTimeout (hours for an
        // active user).
        AGENT_BUILD_TAG: resources.agentBuildTag,
      },
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });

    cdk.Tags.of(resources.routerLambda).add('Environment', environment);
    cdk.Tags.of(resources.routerLambda).add('ManagedBy', 'cdk');

    // Update the CONSUMER of the Chat-delivery envelope before its PRODUCER.
    //
    // The cron queues that envelope and the router parses it with a strict key
    // allowlist, so any field the cron adds is a field the router must already
    // accept. Both functions live in this stack and a code-only update to two
    // Lambdas is otherwise unordered: in the window where the new cron has
    // shipped and the old router has not, a scheduled post whose primary Chat
    // delivery failed would be REJECTED by the old parser as malformed and
    // dead-lettered — the owner silently loses the brief this very issue
    // (#1890) exists to stop losing. CloudFormation processes updates in
    // dependency order, so this closes that window.
    //
    // Direction matters and must not be reversed: the router does not
    // reference the cron, and a dependency the other way would be a cycle.
    resources.cronLambda.node.addDependency(resources.routerLambda);

    // Thread → conversation map (#1891). The router only ever reads it, so it
    // is granted here instead of in the role factory's read/write table list.
    // Tag conditions kept so a dev router still cannot read the prod table.
    resources.routerLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ThreadSessionMapRead',
      effect: iam.Effect.ALLOW,
      actions: ['dynamodb:GetItem'],
      resources: [resources.threadSessionsTable.tableArn],
      conditions: {
        StringEquals: {
          'aws:ResourceTag/Environment': environment,
          'aws:ResourceTag/ManagedBy': 'cdk',
        },
      },
    }));

    // #1233: the router reads the internal API key to authenticate its
    // account-request call to the Next.js app. (The router role's `secrets: []`
    // means this explicit grant is required.)
    resources.agentInternalApiKeySecret.grantRead(resources.routerLambdaRole);
    resources.agentInvocationSigningSecret.grantRead(resources.routerLambdaRole);
  }

  private createMintLambda(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9b. Agent Mint Lambda — confused-deputy isolation (#1232 hardening)
    // =====================================================================
    // SECURITY BOUNDARY: this Lambda is the ONLY AWS principal the Google
    // Workload-Identity-Federation provider `mint-service` trusts. It houses
    // BOTH WIF consumers — the DWD token broker (mintAgentWorkspaceToken) and
    // the OneSync provisioning-sheet writer — so the Next.js frontend NO LONGER
    // holds the WIF credential. A frontend RCE/SSRF can at most
    // `lambda:InvokeFunction` this function, whose handler ALWAYS derives
    // `agnt_<owner>` server-side (deriveAgentEmail) and can never
    // `signJwt(sub=<arbitrary human>)`. Blast radius shrinks from "any
    // psd401.net mailbox (incl. staff gmail/drive)" to "any agnt_ account".
    //
    // The role name is STABLE + DETERMINISTIC (`psd-agent-mint-execution-role-
    // ${environment}` via ServiceRoleFactory) so its ARN is known pre-deploy and
    // survives redeploys — IT (the Server Systems Engineer) points the Google-side WIF provider
    // condition + SA principalSet bindings at this exact ARN.
    //
    // Least privilege: the role gets ONLY Secrets Manager read on
    // `psd-agent/${environment}/*` (the gcp-dwd-config secret) + CloudWatch Logs
    // + VPC ENI (AWSLambdaVPCAccessExecutionRole). WIF itself needs NO extra AWS
    // grant — it uses the role's ambient credentials via an implicit
    // GetCallerIdentity that Google's STS verifies.
    const mintSecretsArn = `arn:aws:secretsmanager:${this.region}:${this.account}:secret:psd-agent/${environment}/*`;
    resources.mintLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'AgentMintLambdaRole', {
      functionName: 'psd-agent-mint',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      // Grant the one constructed-secret read directly below so the KMS-aware
      // CDK grant remains colocated with the Lambda grantee.
      secrets: [],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              sid: 'ReadGcpDwdConfigSecret',
              effect: iam.Effect.ALLOW,
              actions: ['secretsmanager:GetSecretValue'],
              resources: [mintSecretsArn],
            }),
          ],
        }),
      ],
    });
    // ENI operations (VPC) + CloudWatch Logs via the AWS managed policy — the
    // same pattern the router uses (the ServiceRoleFactory policy validator
    // rejects the ENI wildcard resources, so they come from the managed policy).
    resources.mintLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const mintLogGroup = new logs.LogGroup(this, 'AgentMintLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-mint-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(mintLogGroup).add('Environment', environment);
    cdk.Tags.of(mintLogGroup).add('ManagedBy', 'cdk');

    // The handler lives in the APP tree (lib/agent-workspace/mint-lambda-handler.ts)
    // so it shares the exact broker/sheet modules + their unit tests. esbuild
    // bundles it at synth: `@/*` resolved via the repo tsconfig, `@aws-sdk/*`
    // left external (present in the Node 22 runtime), google-auth-library/winston
    // bundled inline.
    //
    // assetHashType=SOURCE over `lib/agent-workspace` (repo convention — every
    // other agent Lambda hashes its own source dir): any change to the broker,
    // sheet writer, WIF, config, contract, or handler re-hashes and redeploys the
    // function. (A change to `lib/logger` alone — the one dependency outside this
    // dir — won't retrigger; it's stable and behaviourally inert here.) SOURCE
    // also keeps the CDK assertion tests synthesizable with bundling disabled
    // (`aws:cdk:bundling-stacks: []`) — the dir stages as-is without esbuild.
    resources.mintLambda = new lambda.Function(this, 'AgentMintLambda', {
      functionName: `psd-agent-mint-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      role: resources.mintLambdaRole,
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', '..', 'lib', 'agent-workspace'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const repoRoot = path.join(__dirname, '..', '..');
                  const esbuildBin = path.join(repoRoot, 'node_modules', '.bin', 'esbuild');
                  const entry = path.join(repoRoot, 'lib', 'agent-workspace', 'mint-lambda-handler.ts');
                  const tsconfig = path.join(repoRoot, 'tsconfig.json');
                  const outfile = path.join(outputDir, 'index.js');
                  execSync(
                    `'${esbuildBin}' '${entry}' --bundle --platform=node ` +
                    `--target=node22 --format=cjs '--outfile=${outfile}' ` +
                    `'--tsconfig=${tsconfig}' '--external:@aws-sdk/*' --log-level=warning`,
                    { cwd: repoRoot, stdio: 'inherit' },
                  );
                  return true;
                } catch (e) {

                  console.error('psd-agent-mint esbuild bundling failed:', e);
                  return false;
                }
              },
            },
            // The app handler + esbuild are NOT in this small asset dir, so the
            // Docker fallback cannot produce a correct bundle. Fail LOUD rather
            // than ship an empty asset — local esbuild bundling is the primary
            // (and required) path, consistent with the other agent Lambdas.
            command: [
              'bash', '-c',
              'echo "psd-agent-mint requires local esbuild bundling from the repo root." >&2; exit 1',
            ],
          },
        },
      ),
      // Lightweight: a few sequential Google HTTPS calls (STS → impersonation →
      // signJwt → token exchange) + google-auth-library crypto. 512 MB / 30 s is
      // generous for that path.
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      architecture: lambda.Architecture.ARM_64,
      logGroup: mintLogGroup,
      tracing: props.config.monitoring.tracingEnabled
        ? lambda.Tracing.ACTIVE
        : lambda.Tracing.DISABLED,
      environment: {
        ENVIRONMENT: environment,
        NODE_ENV: 'production',
        // The broker + sheet writer read the consolidated GCP DWD config secret
        // lazily (5-min cached) and fail CLOSED until IT populates it — same
        // deploy-cleanly-before-values pattern as the ECS task.
        GCP_DWD_CONFIG_SECRET_ID: `psd-agent/${environment}/gcp-dwd-config`,
      },
      vpc: resources.vpc,
      // Private-with-egress so the Lambda can reach Google's public endpoints
      // (sts / iamcredentials / oauth2 / sheets.googleapis.com) via NAT and
      // Secrets Manager via its VPC interface endpoint — matches the router.
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });
    cdk.Tags.of(resources.mintLambda).add('Environment', environment);
    cdk.Tags.of(resources.mintLambda).add('ManagedBy', 'cdk');
  }

  private createJobRunner(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // -------------------------------------------------------------------------
    // Async job-runner (issue #1138 — "the 14-minute wall")
    //
    // A multi-step agent turn that hits the router's 14-minute deadline is
    // promoted ONCE to an on-demand Fargate task (promoteToJob in the router).
    // The task runs the SAME compiled agent-router package with a different
    // entrypoint (dist/job-main.js), resumes the same AgentCore session with a
    // 2-hour deadline (AgentCore invocations may run up to 8h — only the
    // Lambda caller was capped at 15 min), and posts the final answer to the
    // originating Chat space. No always-on compute: the cluster is free and
    // tasks exist only while a job runs.
    // -------------------------------------------------------------------------
    const jobCluster = new ecs.Cluster(this, 'JobRunnerCluster', {
      clusterName: `psd-agent-jobs-${environment}`,
      vpc: resources.vpc,
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
    });

    resources.jobLogGroup = new logs.LogGroup(this, 'JobRunnerLogGroup', {
      logGroupName: `/ecs/psd-agent-job-runner-${environment}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Named task role: the Google Chat WIF provider (#1989) trusts this exact
    // role name, so it cannot be the CDK auto-generated one.
    const jobTaskRole = ServiceRoleFactory.createECSTaskRole(this, 'JobRunnerTaskRole', {
      taskName: 'psd-agent-job-runner',
      environment,
      region: this.region,
      account: this.account,
    });

    const jobTaskDef = new ecs.FargateTaskDefinition(this, 'JobRunnerTaskDef', {
      family: `psd-agent-job-runner-${environment}`,
      taskRole: jobTaskRole,
      // I/O-bound: the task mostly holds an SSE stream open while the
      // AgentCore microVM does the work. 512/1024 is generous headroom.
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    jobTaskDef.addContainer('job-runner', {
      containerName: 'job-runner',
      image: ecs.ContainerImage.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-router'),
        { file: 'Dockerfile', platform: ecrAssets.Platform.LINUX_ARM64 },
      ),
      logging: ecs.LogDrivers.awsLogs({
        logGroup: resources.jobLogGroup,
        streamPrefix: 'job',
      }),
      environment: {
        ENVIRONMENT: environment,
        // Region for the SDK clients the shared router module constructs.
        AWS_REGION: this.region,
        AWS_ACCOUNT_ID: this.account,
        NODE_ENV: 'production',
        SESSION_LOCKS_TABLE: resources.sessionLocksTable.tableName,
        ROUTER_QUEUE_URL: resources.routerQueue.queueUrl,
        ...this.chatAppEnvironment(environment),
        AGENT_INVOCATION_SIGNING_SECRET_ID: resources.agentInvocationSigningSecret.secretName,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName || 'aistudio',
        // The undici dispatcher must outlive the 2h job deadline: 2h05m.
        AGENTCORE_TIMEOUT_MS_OVERRIDE: String((2 * 60 + 5) * 60 * 1000),
        // JOB_PAYLOAD is injected per-run via RunTask containerOverrides.
      },
    });

    // Task role — mirrors ONLY what job-main.ts touches: AgentCore invoke,
    // the invocation-signing and DB secrets, the session-locks table, the
    // router queue, and (via awslogs) the log group on the execution role.
    // Google Chat needs no AWS grant: WIF signs sts:GetCallerIdentity, which
    // every principal may call.
    jobTaskDef.addToTaskRolePolicy(new iam.PolicyStatement({
      sid: 'AgentCoreInvoke',
      effect: iam.Effect.ALLOW,
      // Stop: replaces a broken or old container.
      actions: ['bedrock-agentcore:InvokeAgentRuntime', 'bedrock-agentcore:InvokeAgentRuntimeForUser', 'bedrock-agentcore:StopRuntimeSession'],
      resources: [`arn:aws:bedrock-agentcore:${this.region}:${this.account}:runtime/*`],
    }));
    resources.agentInvocationSigningSecret.grantRead(jobTaskDef.taskRole);
    resources.dbSecret.grantRead(jobTaskDef.taskRole);
    resources.sessionLocksTable.grantReadWriteData(jobTaskDef.taskRole);
    resources.routerQueue.grantSendMessages(jobTaskDef.taskRole);

    const jobRunnerSg = new ec2.SecurityGroup(this, 'JobRunnerSg', {
      vpc: resources.vpc,
      // EC2 GroupDescription is ASCII-only — a unicode dash here failed the
      // whole 2026-07-07 deploy (CREATE_FAILED: "Character sets beyond ASCII
      // are not supported"). Keep this string plain ASCII.
      description:
        'psd-agent job-runner Fargate tasks - egress only (Aurora ingress is VPC-CIDR-wide)',
      allowAllOutbound: true,
    });

    // Router promotes turns by launching the task. RunTask needs the task-def
    // ARN and PassRole on both roles the task assumes.
    resources.routerLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'JobRunnerLaunch',
      effect: iam.Effect.ALLOW,
      actions: ['ecs:RunTask'],
      resources: [jobTaskDef.taskDefinitionArn],
    }));
    resources.routerLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'JobRunnerPassRole',
      effect: iam.Effect.ALLOW,
      actions: ['iam:PassRole'],
      resources: [
        jobTaskDef.taskRole.roleArn,
        jobTaskDef.obtainExecutionRole().roleArn,
      ],
      conditions: {
        StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' },
      },
    }));

    resources.routerLambda.addEnvironment('JOB_CLUSTER_ARN', jobCluster.clusterArn);
    resources.routerLambda.addEnvironment('JOB_TASK_DEF_ARN', jobTaskDef.taskDefinitionArn);
    resources.routerLambda.addEnvironment(
      'JOB_SUBNETS',
      resources.vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS })
        .subnetIds.join(','),
    );
    resources.routerLambda.addEnvironment('JOB_SECURITY_GROUP', jobRunnerSg.securityGroupId);
    resources.routerLambda.addEnvironment('JOB_CONTAINER_NAME', 'job-runner');

    // The cron Lambda promotes long SCHEDULED turns into the SAME job-runner.
    // Lambda's 15-minute ceiling is an AWS hard limit, so without this a
    // scheduled task that legitimately needs longer can never finish — it gets
    // truncated every single run, with no configuration that helps.
    //
    // Same task definition, same payload contract, same delivery path as the
    // router's interactive promotion; only the trigger differs. The runner does
    // not need to know which Lambda launched it.
    const jobSubnetIds = resources.vpc
      .selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS })
      .subnetIds.join(',');
    resources.cronLambda.addEnvironment('JOB_CLUSTER_ARN', jobCluster.clusterArn);
    resources.cronLambda.addEnvironment('JOB_TASK_DEF_ARN', jobTaskDef.taskDefinitionArn);
    resources.cronLambda.addEnvironment('JOB_SUBNETS', jobSubnetIds);
    resources.cronLambda.addEnvironment('JOB_SECURITY_GROUP', jobRunnerSg.securityGroupId);
    resources.cronLambda.addEnvironment('JOB_CONTAINER_NAME', 'job-runner');
    // Cron pre-acquires the kind='job' session lock so nothing else touches the
    // session during the ~60s of Fargate cold start before the runner's first
    // renewal. Without the table the cron code declines to promote rather than
    // launching an unlockable job.
    resources.cronLambda.addEnvironment(
      'SESSION_LOCKS_TABLE',
      resources.sessionLocksTable.tableName,
    );
    resources.sessionLocksTable.grantReadWriteData(resources.cronLambdaRole);

    resources.cronLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'JobRunnerLaunch',
      effect: iam.Effect.ALLOW,
      actions: ['ecs:RunTask'],
      resources: [jobTaskDef.taskDefinitionArn],
    }));
    // RunTask needs PassRole on BOTH roles the task assumes; granting only the
    // task role fails at launch with an opaque AccessDenied.
    resources.cronLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'JobRunnerPassRole',
      effect: iam.Effect.ALLOW,
      actions: ['iam:PassRole'],
      resources: [
        jobTaskDef.taskRole.roleArn,
        jobTaskDef.obtainExecutionRole().roleArn,
      ],
      conditions: {
        StringEquals: { 'iam:PassedToService': 'ecs-tasks.amazonaws.com' },
      },
    }));

    const jobRunnerStoppedRule = this.createJobRunnerStoppedRule(
      resources,
      jobCluster,
      jobTaskDef,
    );

    cdk.Tags.of(jobCluster).add('Environment', environment);
    cdk.Tags.of(jobCluster).add('ManagedBy', 'cdk');
    cdk.Tags.of(resources.jobLogGroup).add('Environment', environment);
    cdk.Tags.of(resources.jobLogGroup).add('ManagedBy', 'cdk');
    cdk.Tags.of(jobRunnerStoppedRule).add('Environment', environment);
    cdk.Tags.of(jobRunnerStoppedRule).add('ManagedBy', 'cdk');

    // Wire SQS → Lambda trigger
    // NOTE on duplicate processing: With batchSize=1 and 18-min visibility timeout
    // (6x Lambda timeout), duplicates are unlikely but possible if the Lambda times
    // out after invoking AgentCore but before completing (e.g., Google Chat API slow).
    // The blast radius is one duplicate response per affected message. If this occurs
    // in production, add SQS messageId-keyed dedup (e.g., DynamoDB conditional write
    // before calling Google Chat) as a follow-up optimization.
    resources.routerLambda.addEventSource(
      new lambdaEventSources.SqsEventSource(resources.routerQueue, {
        batchSize: 1, // Process one message at a time for reliable error handling
        maxBatchingWindow: cdk.Duration.seconds(0), // No batching delay — respond ASAP
        // Enable partial batch failure reporting — Lambda returns which records
        // failed so only those are retried. Prevents duplicate Google Chat messages
        // for records that already succeeded. Safe at any batch size.
        reportBatchItemFailures: true,
      }),
    );
    resources.routerQueue.grantSendMessages(resources.routerLambdaRole);
  }

  private createJobRunnerStoppedRule(
    resources: AgentPlatformBuildResources,
    jobCluster: ecs.Cluster,
    jobTaskDef: ecs.FargateTaskDefinition,
  ): events.Rule {
    resources.cronLambdaRole.addToPolicy(new iam.PolicyStatement({
      sid: 'JobRunnerTaskRead',
      effect: iam.Effect.ALLOW,
      actions: ['ecs:DescribeTasks', 'ecs:ListTasks'],
      // Neither DescribeTasks nor ListTasks supports resource-level IAM
      // permissions. Scope the wildcard grant to the one job cluster with
      // ECS's request condition; runtime lookups additionally bind the exact
      // per-fire startedBy value.
      resources: ['*'],
      conditions: {
        ArnEquals: {
          'ecs:cluster': jobCluster.clusterArn,
        },
      },
    }));

    // RunTask acceptance is not a terminal guarantee: image pulls,
    // provisioning, OOM, and hard process exits can stop the task before the
    // runner writes telemetry. Feed every STOPPED task in this one family back
    // to the cron handler, which recovers JOB_PAYLOAD via DescribeTasks and
    // appends an authoritative terminal schedule row. Its strict DB write
    // rejects on failure so Lambda's async retry policy runs, then uses the
    // existing agent DLQ instead of leaving the schedule "promoted".
    return new events.Rule(this, 'JobRunnerStoppedRule', {
      description: 'Persist terminal scheduled-run state for stopped agent jobs',
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: {
          clusterArn: [jobCluster.clusterArn],
          group: [`family:${jobTaskDef.family}`],
          lastStatus: ['STOPPED'],
        },
      },
      targets: [
        new eventsTargets.LambdaFunction(resources.cronLambda, {
          deadLetterQueue: resources.agentAsyncDlq,
          maxEventAge: cdk.Duration.hours(1),
          retryAttempts: 12,
        }),
      ],
    });
  }

  private createChatIngress(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9b. GCP Pub/Sub → SQS Bridge (HTTP API + JWT Authorizer + Lambda)
    // =====================================================================
    // GCP Pub/Sub push subscriptions deliver messages over HTTPS with a Google
    // OIDC ID token in the Authorization header. They cannot SigV4-sign for
    // SQS, so we expose a public HTTPS endpoint that:
    //   1. Validates the JWT via API Gateway's built-in authorizer
    //      (issuer = https://accounts.google.com, audience = the API URL)
    //   2. Forwards the raw Pub/Sub envelope to the Router SQS queue via a
    //      tiny Lambda (HTTP API has no native SQS service integration)
    //
    // To enable: pass --context gcpPubsubAudience=<url> (the URL the Pub/Sub
    // push subscription is configured to call). Setting this to the API URL
    // itself is the simplest correct value.

    const chatIngressConfig = this.resolveChatIngressConfig(environment);

    const bridgeLogGroup = new logs.LogGroup(this, 'ChatBridgeLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-chat-bridge-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const bridgeLambda = new lambda.Function(this, 'ChatBridgeLambda', {
      functionName: `psd-agent-chat-bridge-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-chat-bridge'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-chat-bridge');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install',
                'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      architecture: lambda.Architecture.ARM_64,
      logGroup: bridgeLogGroup,
      environment: {
        ROUTER_QUEUE_URL: resources.routerQueue.queueUrl,
        EXPECTED_OIDC_SUBJECT: chatIngressConfig.serviceAccountSubject ?? '',
        EXPECTED_OIDC_EMAIL: chatIngressConfig.serviceAccountEmail ?? '',
        EXPECTED_PUBSUB_SUBSCRIPTION: chatIngressConfig.subscription ?? '',
      },
    });
    resources.routerQueue.grantSendMessages(bridgeLambda);
    cdk.Tags.of(bridgeLambda).add('Environment', environment);
    cdk.Tags.of(bridgeLambda).add('ManagedBy', 'cdk');

    const chatHttpApi = new apigwv2.HttpApi(this, 'ChatBridgeApi', {
      apiName: `psd-agent-chat-bridge-${environment}`,
      description: 'Receives Google Chat Pub/Sub push deliveries and forwards them to SQS',
    });

    this.configureChatIngressRoute(
      chatHttpApi,
      bridgeLambda,
      chatIngressConfig,
    );

    new cdk.CfnOutput(this, 'ChatBridgeEndpoint', {
      value: chatIngressConfig.configured
        ? `${chatHttpApi.apiEndpoint}/chat`
        : 'NOT CONFIGURED — set gcpPubsubAudience, gcpPubsubServiceAccountEmail, gcpPubsubServiceAccountSubject, and gcpPubsubSubscription, then redeploy.',
      description: 'Google Chat Pub/Sub push endpoint URL',
    });

    // Alarm topic is created in section 4d (needed early for the Bedrock
    // key manager's watchdog). Reuse it here for Router/DLQ alerts.
  }

  /** What every function that posts as the Chat app needs. */
  private chatAppEnvironment(
    environment: 'dev' | 'staging' | 'prod',
  ): Record<string, string> {
    return {
      ...googleChatAuthEnvironment(this, environment),
      // Buttons name this topic, or an add-on Chat app never sends the click.
      CHAT_CLICK_TOPIC: this.resolveChatIngressConfig(environment).clickTopic,
    };
  }

  private resolveChatIngressConfig(environment: string): ChatIngressConfig {
    // Resolution order: --context flag, then the per-environment defaults in
    // git-ignored infra/cdk.local.json (chatIngress.<env>; loaded by
    // bin/infra.ts). These identifiers gate the route's
    // existence, so a partial configuration must fail before synthesis can
    // remove the live ingress resources.
    const defaults =
      (this.node.tryGetContext('chatIngress') as
        | Record<string, Record<string, string>>
        | undefined)?.[environment] ?? {};
    const fromContext = (key: string): string | undefined =>
      (this.node.tryGetContext(key) as string | undefined) ?? defaults[key];
    const values = {
      audience: fromContext('gcpPubsubAudience'),
      serviceAccountEmail: fromContext('gcpPubsubServiceAccountEmail'),
      serviceAccountSubject: fromContext('gcpPubsubServiceAccountSubject'),
      subscription: fromContext('gcpPubsubSubscription'),
    };
    const missing = Object.entries(values)
      .filter(([, value]) => !value)
      .map(([key]) => key);

    // A partial deploy deleted live ingress on 2026-07-27 while Pub/Sub kept
    // posting to a routeless API. Name every missing value and fail loudly.
    if (missing.length > 0 && missing.length < Object.keys(values).length) {
      const contextKeys: Record<keyof typeof values, string> = {
        audience: 'gcpPubsubAudience',
        serviceAccountEmail: 'gcpPubsubServiceAccountEmail',
        serviceAccountSubject: 'gcpPubsubServiceAccountSubject',
        subscription: 'gcpPubsubSubscription',
      };
      const missingContextKeys = missing
        .map((key) => contextKeys[key as keyof typeof values])
        .join(', ');
      throw new Error(
        `Google Chat ingress is partially configured for "${environment}": missing ` +
          `${missingContextKeys}. Deploying now would DELETE the live /chat route, ` +
          `its integration, the JWT authorizer and the Lambda invoke permission, ` +
          `and the agent would stop receiving messages with no error in any Lambda ` +
          `log. Add the missing --context values, or add them under ` +
          `chatIngress.${environment} in infra/cdk.local.json. To intentionally stand up ` +
          `an environment with NO Chat ingress, omit all four.`,
      );
    }

    return {
      ...values,
      clickTopic:
        fromContext('gcpPubsubTopic') ??
        values.subscription?.replace(
          /\/subscriptions\/[^/]+$/,
          '/topics/agent-chat-messages',
        ) ??
        '',
      configured: missing.length === 0,
    };
  }

  private configureChatIngressRoute(
    chatHttpApi: apigwv2.HttpApi,
    bridgeLambda: lambda.Function,
    config: ChatIngressConfig,
  ): void {
    if (!config.configured || !config.audience) {
      return;
    }

    // Accept both the API origin and full /chat URL. Pub/Sub may use either as
    // its OIDC audience, and narrowing this list caused an outage in 2026.
    const strippedAudience = config.audience.replace(/\/chat\/*$/, '');
    const audienceWithPath = strippedAudience.endsWith('/chat')
      ? strippedAudience
      : `${strippedAudience.replace(/\/$/, '')}/chat`;
    const acceptedAudiences = Array.from(new Set([
      config.audience,
      strippedAudience,
      audienceWithPath,
    ]));
    const jwtAuthorizer = new apigwv2Authorizers.HttpJwtAuthorizer(
      'ChatBridgeJwtAuthorizer',
      'https://accounts.google.com',
      {
        jwtAudience: acceptedAudiences,
        identitySource: ['$request.header.Authorization'],
      },
    );

    chatHttpApi.addRoutes({
      path: '/chat',
      methods: [apigwv2.HttpMethod.POST],
      integration: new apigwv2Integrations.HttpLambdaIntegration(
        'ChatBridgeIntegration',
        bridgeLambda,
      ),
      authorizer: jwtAuthorizer,
    });
  }

  /**
   * Cron alarms. Split out of createBaseMonitoring purely to keep that
   * method within the max-lines-per-function budget; these alarms and the
   * metric filters they consume are one logical unit and must stay in sync.
   */
  private createCronAlarms(
    environment: string,
    resources: AgentPlatformBuildResources,
  ): void {
    const cronErrorAlarm = new cloudwatch.Alarm(this, 'CronLambdaErrorAlarm', {
      alarmName: `psd-agent-cron-errors-${environment}`,
      alarmDescription:
        'Agent cron Lambda failed for a reason that is NOT the expected ' +
        'workspace lock-contention retry — scheduled work may be stuck or ' +
        'headed to the DLQ',
      metric: new cloudwatch.Metric({
        namespace: resources.failureMetricNamespace,
        metricName: 'CronUnexpectedInvokeError',
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const cronThrottleAlarm = new cloudwatch.Alarm(this, 'CronLambdaThrottleAlarm', {
      alarmName: `psd-agent-cron-throttles-${environment}`,
      alarmDescription:
        'Agent cron Lambda throttled — fleet-sized schedule bursts are exceeding reserved capacity',
      metric: resources.cronLambda.metricThrottles({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const scheduleReferenceRejectionMetricName =
      'ScheduleReferenceRejections';
    new logs.MetricFilter(this, 'CronScheduleReferenceRejectionMetric', {
      logGroup: resources.cronLogGroup,
      metricNamespace: resources.failureMetricNamespace,
      metricName: scheduleReferenceRejectionMetricName,
      filterPattern: logs.FilterPattern.stringValue(
        '$.marker',
        '=',
        'SCHEDULE_REFERENCE_REJECTION',
      ),
      metricValue: '1',
      defaultValue: 0,
    });
    const scheduleReferenceRejectionAlarm = new cloudwatch.Alarm(
      this,
      'CronScheduleReferenceRejectionAlarm',
      {
        alarmName: `psd-agent-schedule-reference-rejections-${environment}`,
        alarmDescription:
          'Agent schedule references were rejected before invocation — scheduled work is silently unavailable',
        metric: new cloudwatch.Metric({
          namespace: resources.failureMetricNamespace,
          metricName: scheduleReferenceRejectionMetricName,
          period: cdk.Duration.minutes(5),
          statistic: 'Sum',
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      },
    );

    notifyAgentAlarm(cronErrorAlarm, resources);
    notifyAgentAlarm(cronThrottleAlarm, resources);
    notifyAgentAlarm(scheduleReferenceRejectionAlarm, resources);
  }

  private createBaseMonitoring(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // Per-environment admin UI link for alarm descriptions (dev.<baseDomain> vs
    // <baseDomain>). Falls back to a relative path when no base URL is set.
    const agentsTriageUrl = `${props.appBaseUrl ?? ''}/admin/agents`;
    // Set BEFORE anything that builds a Metric from it, including the cron
    // alarms this method delegates to. It used to be assigned midway through
    // the alarm block, so a Metric created above that line got `undefined` and
    // synthesized with NO Namespace property at all. CloudFormation rejects
    // that only at deploy time — "Namespace must not be blank" — so synth and
    // every unit test passed and the stack failed in front of a deploy.
    resources.failureMetricNamespace = `PSD/AgentPlatform/${environment}`;
    // Legacy alias. NOT the notification path any more — notifyAgentAlarm is.
    resources.alarmTopic = resources.agentAlarmTopic;

    // CloudWatch alarm on the DLQ — fires when any message exhausts the Router
    // retry budget. Workspace-contention retries are intentionally long-lived
    // so independent Chat threads are queued instead of dropped.
    const dlqAlarm = new cloudwatch.Alarm(this, 'RouterDlqAlarm', {
      alarmName: `psd-agent-router-dlq-${environment}`,
      alarmDescription: 'Agent Router DLQ received messages — investigate dropped messages',
      metric: resources.routerDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(1),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Lambda error rate alarm — catches transient errors (e.g., Google Chat API 5xx)
    // that succeed on retry and never reach the DLQ. Without this, invisible failures
    // go undetected. Fires if ≥5 errors in a 5-minute window.
    const errorAlarm = new cloudwatch.Alarm(this, 'RouterLambdaErrorAlarm', {
      alarmName: `psd-agent-router-errors-${environment}`,
      alarmDescription: 'Agent Router Lambda error rate elevated — investigate transient failures',
      metric: resources.routerLambda.metricErrors({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.createCronAlarms(environment, resources);

    // CloudWatch metric filter — emit a metric every time an
    // AGENT_FAILURE_RECORD line lands in the router Lambda log. Combined with
    // the harness-image structured log line of the same shape, this gives us
    // a single "agent failures per period" metric across all chokepoints.
    const failureMetricName = 'AgentFailures';

    // Both router and cron filters intentionally write to the same metric name.
    // They accumulate into one `AgentFailures` metric; per-source breakdown
    // requires querying agent_failures.source in the DB.
    new logs.MetricFilter(this, 'RouterAgentFailureMetric', {
      logGroup: resources.routerLambda.logGroup,
      metricNamespace: resources.failureMetricNamespace,
      metricName: failureMetricName,
      filterPattern: logs.FilterPattern.literal('AGENT_FAILURE_RECORD'),
      metricValue: '1',
      defaultValue: 0,
    });

    // Cron invoke errors that are NOT the deliberate lock-contention retry.
    //
    // The alarm used to watch the Lambda's raw Errors metric, but the cron
    // handler THROWS JobLockAcquisitionError on purpose so Lambda re-invokes
    // the fire — it is control flow, severity "warn", and the run succeeds on
    // a later attempt. Measured over 24h of prod: 100% of cron invoke errors
    // were that throw and zero were genuine, while the alarm fired every five
    // minutes. Three of one owner's schedules share a `*/15` cron and
    // serialize through a single workspace lock, so the collisions are
    // continuous and expected.
    //
    // Excluding the one known-benign errorType keeps every other failure —
    // including a NEW error type — alarming immediately.
    new logs.MetricFilter(this, 'CronUnexpectedInvokeErrorMetric', {
      logGroup: resources.cronLogGroup,
      metricNamespace: resources.failureMetricNamespace,
      metricName: 'CronUnexpectedInvokeError',
      filterPattern: logs.FilterPattern.literal(
        '"Invoke Error" -JobLockAcquisitionError',
      ),
      metricValue: '1',
      defaultValue: 0,
    });

    new logs.MetricFilter(this, 'CronAgentFailureMetric', {
      logGroup: resources.cronLogGroup,
      metricNamespace: resources.failureMetricNamespace,
      metricName: failureMetricName,
      filterPattern: logs.FilterPattern.literal('AGENT_FAILURE_RECORD'),
      metricValue: '1',
      defaultValue: 0,
    });

    // Harness adapter emits the `AgentFailuresHarness` metric directly via
    // boto3 cloudwatch.put_metric_data() from inside the AgentCore container
    // (see infra/agent-image/agent_failures.py). We can't use a CloudWatch
    // MetricFilter the way router/cron do because the AgentCore log group
    // name has a runtime-generated suffix (`psd_agent_<env>-<random>-DEFAULT`)
    // that isn't predictable at CDK synth time, and CFN won't import a
    // non-existent log group.

    // CloudWatch alarm on agent failure rate. Fires when failures exceed 10
    // per 5-minute window — same threshold as the router error alarm so the
    // pager doesn't differentiate the two except by which alarm fired. Tune
    // via the env-specific config if dev noise becomes a problem.
    //
    // Aggregates router/cron (shared `AgentFailures` metric, separate log
    // groups so no double-counting) with the harness metric.
    const period = cdk.Duration.minutes(5);
    const failureRateAlarm = new cloudwatch.Alarm(this, 'AgentFailureRateAlarm', {
      alarmName: `psd-agent-failures-${environment}`,
      alarmDescription:
        `Agent failures >= 10 in 5 min. Triage: ${agentsTriageUrl} (Failures tab)`,
      metric: new cloudwatch.MathExpression({
        expression: 'routerCron + harness',
        usingMetrics: {
          routerCron: new cloudwatch.Metric({
            namespace: resources.failureMetricNamespace,
            metricName: failureMetricName,
            period,
            statistic: 'Sum',
          }),
          harness: new cloudwatch.Metric({
            namespace: resources.failureMetricNamespace,
            metricName: 'AgentFailuresHarness',
            period,
            statistic: 'Sum',
          }),
        },
        period,
      }),
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // The router DLQ alarm is the one that sat in ALARM for 36 days telling
    // nobody. It goes through notifyAgentAlarm like everything else now.
    notifyAgentAlarm(dlqAlarm, resources);
    notifyAgentAlarm(errorAlarm, resources);
    notifyAgentAlarm(failureRateAlarm, resources);
  }

  private createIterationMonitoring(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    const agentsTriageUrl = `${props.appBaseUrl ?? ''}/admin/agents`;
    // =====================================================================
    // 9b-2. Degradation alarms + iteration metrics (issue #1161)
    // =====================================================================
    // The #1138 incident's defining failure was that "nothing measured the
    // thing that broke": guardrail screening ran dead for days and SOUL.md was
    // truncated every boot, both invisible because the ERROR/WARN lines just
    // scrolled past for weeks. This block turns each of those silent-degradation
    // classes into a paged metric, extending the AGENT_FAILURE_RECORD filter
    // pattern above.
    //
    // Router / cron / job log groups are importable at synth, so their signals
    // are log MetricFilters keyed off stable marker tokens (GUARDRAIL_DENIAL,
    // AGENT_ERROR_TURN, BACKGROUND_PROMOTION, JOB_RUNNER_FAILED_TURN) plus the
    // PascalCase EmptyAgentResponse errorClass. Container-origin signals
    // (BootTruncationWarn, BuildMarkerBoot/BootOk, AgentNudgeFired) can't use a
    // MetricFilter — the AgentCore log group name has a runtime-generated
    // suffix — so the wrapper/harness emit them directly via put_metric_data
    // (see agent_failures.emit_agent_metric); here we only alarm on them.
    const alarmPeriod = cdk.Duration.minutes(5);
    const iterationAlarms: cloudwatch.Alarm[] = [];

    const sumMetric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: resources.failureMetricNamespace,
        metricName,
        period: alarmPeriod,
        statistic: 'Sum',
      });

    this.createIterationMetricFilters(resources);

    // -- Alarms (7). Thresholds mirror the existing operational style
    //    (DLQ >= 1, errors >= 5, failures >= 10). --
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'GuardrailDenialRateAlarm', {
        alarmName: `psd-agent-guardrail-denials-${environment}`,
        alarmDescription:
          'Guardrail would-have-blocked rate elevated (>= 10 in 5 min). ' +
          'Screening runs detect-only; a spike means either abuse or a broken policy.',
        metric: sumMetric('GuardrailDenials'),
        threshold: 10,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'ErrorTurnRateAlarm', {
        alarmName: `psd-agent-error-turns-${environment}`,
        alarmDescription:
          'Agent error-turn rate elevated (>= 10 in 5 min). Triage: ' +
          `${agentsTriageUrl} (Failures tab).`,
        metric: sumMetric('ErrorTurns'),
        threshold: 10,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'EmptyAgentResponseAlarm', {
        alarmName: `psd-agent-empty-responses-${environment}`,
        alarmDescription:
          'EmptyAgentResponse rate elevated (>= 5 in 5 min) — users are getting ' +
          'the canned no-response fallback. Often a provider timeout or a prompt regression.',
        metric: sumMetric('EmptyAgentResponses'),
        threshold: 5,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'JobRunnerFailureAlarm', {
        alarmName: `psd-agent-job-runner-failures-${environment}`,
        alarmDescription:
          'Background job-runner failed-turn rate elevated (>= 5 in 5 min).',
        metric: sumMetric('JobRunnerFailures'),
        threshold: 5,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    // Boot-truncation: any live image whose bootstrap files exceed the
    // openclaw.json budget (the SOUL.md-truncation-for-weeks signature). The
    // wrapper emits BootTruncationWarn at boot; any occurrence pages.
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'BootTruncationAlarm', {
        alarmName: `psd-agent-boot-truncation-${environment}`,
        alarmDescription:
          'A live agent image truncated its bootstrap instructions at boot ' +
          '(over openclaw.json budget). The build gate should have caught this — ' +
          'investigate how it shipped.',
        metric: sumMetric('BootTruncationWarn'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    // Zero-usage capture: a SUCCESSFUL turn that made model calls but reported
    // no tokens at all. That is arithmetically impossible for a real turn, so it
    // means the usage-capture path is broken rather than the numbers being
    // small. This is the alarm that was missing on 2026-07-31, when OpenClaw
    // moved transcripts from JSONL into SQLite: the adapter kept reading the
    // deleted path and every turn recorded zeros for TEN DAYS with no error
    // anywhere, because a zero read is indistinguishable from an honest zero
    // once it lands in agent_messages. The wrapper emits UsageCaptureZero
    // (see agentcore_wrapper.usage_capture_looks_broken).
    //
    // Threshold 5-in-5-min rather than 1: a rare edge turn can legitimately
    // trip the heuristic, but a BROKEN capture path trips it on every single
    // turn, so a real regression clears this in one period while noise does not.
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'UsageCaptureZeroAlarm', {
        alarmName: `psd-agent-usage-capture-zero-${environment}`,
        alarmDescription:
          'Successful agent turns are reporting ZERO tokens (>= 5 in 5 min) — ' +
          'token/cache telemetry capture is broken, not merely low. Cost and ' +
          'usage reporting is silently wrong while this fires. Most likely a ' +
          'pinned-host upgrade moved the transcript store again: check ' +
          'harness_adapter._read_turn_usage against the live OpenClaw layout.',
        metric: sumMetric('UsageCaptureZero'),
        threshold: 5,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );
    // Dead-boot detector (the r10 signature): a microVM logged BUILD_MARKER but
    // never reached BOOT_OK. A SUSTAINED positive difference means boots are
    // dying before they serve.
    //
    // The note that used to sit here predicted the boundary straddle — a boot
    // logging BUILD_MARKER in one period and BootOk in the next shows +1 —
    // and called it rare enough to leave at one datapoint. It is not rare.
    // Boots take ~25s against a 300s period at ~57 boots/hour, so over 48h of
    // prod 87 of 440 periods (18%) crossed the old threshold: ~52 pages a day.
    // Over 7 days BuildMarkerBoot and BootOk were 9562 and 9562 — exactly
    // equal, zero real dead boots — and the difference distribution is
    // symmetric about zero (-1:48 vs +1:42, -2:17 vs +2:17), which is what a
    // timing artifact looks like and what a real fault does not.
    //
    // A straddle self-corrects in the next period, so requiring the deficit to
    // persist across three consecutive periods removes it. Simulated against
    // that same 48h, threshold 2 over 3-of-3 gives ZERO false alarms and still
    // catches an injected outage. A genuine r10 dead boot is gateway/provider/
    // model resolution failing outright — every boot in the window, not one.
    iterationAlarms.push(
      new cloudwatch.Alarm(this, 'DeadBootAlarm', {
        alarmName: `psd-agent-dead-boot-${environment}`,
        alarmDescription:
          'Agent microVM booted (BUILD_MARKER) but never reached BOOT_OK ' +
          '(gateway/provider/model resolution failed) — the r10 dead-boot signature.',
        metric: new cloudwatch.MathExpression({
          expression: 'builds - boots',
          usingMetrics: {
            builds: sumMetric('BuildMarkerBoot'),
            boots: sumMetric('BootOk'),
          },
          period: alarmPeriod,
        }),
        threshold: 2,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }),
    );

    for (const a of iterationAlarms) {
      notifyAgentAlarm(a, resources);
    }
  }

  /**
   * Log-derived metrics for the degradation alarms (issue #1161).
   *
   * Split out of createIterationMonitoring purely to keep that method within the
   * max-lines-per-function budget; the filters and the alarms that consume them
   * are one logical unit and must stay in sync.
   *
   * Marker-keyed on purpose: each filter counts a literal marker the router or
   * job runner writes, so the alarm threshold is a count of real events rather
   * than a log-volume proxy. Container-origin signals (BootOk, BootTruncationWarn,
   * UsageCaptureZero) cannot be filtered this way — the AgentCore log group name
   * carries a runtime-generated suffix — so those are emitted directly via
   * put_metric_data and only alarmed on here.
   */
  private createIterationMetricFilters(
    resources: AgentPlatformBuildResources,
  ): void {
    const routerLog = resources.routerLambda.logGroup;
    const routerFilters: Array<{
      id: string;
      metricName: string;
      marker: string;
    }> = [
      {
        id: 'GuardrailDenialMetric',
        metricName: 'GuardrailDenials',
        marker: 'GUARDRAIL_DENIAL',
      },
      {
        id: 'ErrorTurnMetric',
        metricName: 'ErrorTurns',
        marker: 'AGENT_ERROR_TURN',
      },
      {
        id: 'EmptyAgentResponseMetric',
        metricName: 'EmptyAgentResponses',
        marker: 'EmptyAgentResponse',
      },
      // Background-promotion counter — a metric WITHOUT an alarm (the platform
      // compensating for model behavior; its trend feeds Loop-2 tuning, #1161).
      {
        id: 'BackgroundPromotionMetric',
        metricName: 'BackgroundPromotions',
        marker: 'BACKGROUND_PROMOTION',
      },
    ];
    for (const { id, metricName, marker } of routerFilters) {
      new logs.MetricFilter(this, id, {
        logGroup: routerLog,
        metricNamespace: resources.failureMetricNamespace,
        metricName,
        filterPattern: logs.FilterPattern.literal(marker),
        metricValue: '1',
        defaultValue: 0,
      });
    }

    // -- Job-runner (ECS) task-failure filter (different log group) --
    new logs.MetricFilter(this, 'JobRunnerFailureMetric', {
      logGroup: resources.jobLogGroup,
      metricNamespace: resources.failureMetricNamespace,
      metricName: 'JobRunnerFailures',
      filterPattern: logs.FilterPattern.literal('JOB_RUNNER_FAILED_TURN'),
      metricValue: '1',
      defaultValue: 0,
    });
  }

  private createHealthMonitor(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9c. Agent Health Daily Lambda (issue #890)
    // =====================================================================
    // Scans S3 workspaces once per day and writes per-user health snapshots
    // into Aurora agent_health_snapshots. Surfaces abandoned agents
    // (no activity in 7+ days) and workspace growth trends in the admin
    // dashboard Health tab.

    const healthLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'AgentHealthDailyRole', {
      functionName: 'psd-agent-health-daily',
      environment,
      region: this.region,
      account: this.account,
      // vpcEnabled: false — VPC access added manually via managed policy below
      // to avoid ServiceRoleFactory's policy validator flagging ENI wildcard resources.
      vpcEnabled: false,
      dynamodbTables: [{ name: resources.usersTable.tableName }],
      s3Buckets: [{ name: resources.workspaceBucket.bucketName }],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraConnect',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });
    // Aurora via VPC — same managed policy as the Router.
    healthLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const healthLogGroup = new logs.LogGroup(this, 'AgentHealthDailyLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-health-daily-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const healthLambda = new lambda.Function(this, 'AgentHealthDailyLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      reservedConcurrentExecutions: 1, // singleton daily scan (REV-INFRA-128)
      functionName: `psd-agent-health-daily-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-health-daily'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-health-daily');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 512,
      timeout: cdk.Duration.minutes(10),
      architecture: lambda.Architecture.ARM_64,
      role: healthLambdaRole,
      logGroup: healthLogGroup,
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      environment: {
        ENVIRONMENT: environment,
        WORKSPACE_BUCKET: resources.workspaceBucket.bucketName,
        USERS_TABLE: resources.usersTable.tableName,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
        ABANDONED_DAYS: '7',
      },
    });
    cdk.Tags.of(healthLambda).add('Environment', environment);
    cdk.Tags.of(healthLambda).add('ManagedBy', 'cdk');

    new events.Rule(this, 'AgentHealthDailySchedule', {
      description: 'Daily S3 workspace scan to agent_health_snapshots',
      schedule: events.Schedule.rate(cdk.Duration.days(1)),
      targets: [new eventsTargets.LambdaFunction(healthLambda)],
    });
  }

  private createNonceCleanup(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9c-bis. Agent Workspace Nonce Cleanup Lambda (#912)
    // =====================================================================
    // Daily DELETE of consent nonces older than RETENTION_DAYS. Without
    // this, psd_agent_workspace_consent_nonces grows unbounded — every
    // consent link burns one row, and abandoned consent attempts (clicked
    // link, never finished OAuth) never get cleaned. The cleanup index
    // makes the range delete efficient.

    const nonceCleanupRole = ServiceRoleFactory.createLambdaRole(this, 'AgentWorkspaceNonceCleanupRole', {
      functionName: 'psd-agent-workspace-nonce-cleanup',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraConnect',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });
    nonceCleanupRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const nonceCleanupLogGroup = new logs.LogGroup(this, 'AgentWorkspaceNonceCleanupLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-workspace-nonce-cleanup-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const nonceCleanupLambda = new lambda.Function(this, 'AgentWorkspaceNonceCleanupLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      reservedConcurrentExecutions: 1, // singleton cleanup sweep (REV-INFRA-128)
      functionName: `psd-agent-workspace-nonce-cleanup-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-workspace-nonce-cleanup'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-workspace-nonce-cleanup');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 256,
      timeout: cdk.Duration.minutes(5),
      architecture: lambda.Architecture.ARM_64,
      role: nonceCleanupRole,
      logGroup: nonceCleanupLogGroup,
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      environment: {
        ENVIRONMENT: environment,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
        RETENTION_DAYS: '7',
      },
    });
    cdk.Tags.of(nonceCleanupLambda).add('Environment', environment);
    cdk.Tags.of(nonceCleanupLambda).add('ManagedBy', 'cdk');

    new events.Rule(this, 'AgentWorkspaceNonceCleanupSchedule', {
      description: 'Daily DELETE of expired consent nonces (#912)',
      schedule: events.Schedule.rate(cdk.Duration.days(1)),
      targets: [new eventsTargets.LambdaFunction(nonceCleanupLambda)],
    });
  }

  private createPatternScanner(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9d. Agent Pattern Scanner Weekly Lambda (issue #890, Component 3)
    // =====================================================================
    // Scans the DynamoDB signal store and writes cross-building topic
    // convergence patterns into Aurora agent_patterns. Suppressed below
    // 3-signal / 2-building threshold. See pattern-scanner index.ts.

    const patternLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'AgentPatternScannerRole', {
      functionName: 'psd-agent-pattern-scanner',
      environment,
      region: this.region,
      account: this.account,
      // vpcEnabled: false — VPC access added manually via managed policy below
      // to avoid ServiceRoleFactory's policy validator flagging ENI wildcard resources.
      vpcEnabled: false,
      dynamodbTables: [{ name: resources.signalsTable.tableName }],
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraConnect',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });
    patternLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const patternLogGroup = new logs.LogGroup(this, 'AgentPatternScannerLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-pattern-scanner-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const patternLambda = new lambda.Function(this, 'AgentPatternScannerLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      reservedConcurrentExecutions: 1, // singleton weekly scan (REV-INFRA-128)
      functionName: `psd-agent-pattern-scanner-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-pattern-scanner'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-pattern-scanner');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 512,
      timeout: cdk.Duration.minutes(5),
      architecture: lambda.Architecture.ARM_64,
      role: patternLambdaRole,
      logGroup: patternLogGroup,
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      environment: {
        ENVIRONMENT: environment,
        SIGNALS_TABLE: resources.signalsTable.tableName,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
        // Privacy suppression thresholds — patterns are only emitted when
        // they meet these floors. Production keeps the privacy floor at
        // 3 signals across 2 buildings; dev drops it to 1/1 so every
        // classified signal surfaces immediately for development.
        MIN_SIGNALS: environment === 'prod' ? '3' : '1',
        MIN_BUILDINGS: environment === 'prod' ? '2' : '1',
        SPIKE_RATIO: '2.0',
        ROLLING_WEEKS: '4',
      },
    });
    cdk.Tags.of(patternLambda).add('Environment', environment);
    cdk.Tags.of(patternLambda).add('ManagedBy', 'cdk');

    // Weekly — Sunday 23:00 UTC (evening after Kaizen scan, per issue #890).
    new events.Rule(this, 'AgentPatternScannerSchedule', {
      description: 'Weekly cross-building topic convergence scan',
      schedule: events.Schedule.cron({ minute: '0', hour: '23', weekDay: 'SUN' }),
      targets: [new eventsTargets.LambdaFunction(patternLambda)],
    });
  }

  private createTelemetryPruner(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9b. Telemetry Retention Sweep Lambda — agent-telemetry-prune
    // =====================================================================
    // Deletes rows from agent_message_content + agent_tool_invocations older
    // than RETENTION_DAYS (default 90) to bound the privacy + disk blast
    // radius of the deep-telemetry tables. Aggregated summaries in
    // agent_messages stay forever — only the bulky content/tool-call data
    // is pruned. Daily, 04:00 UTC.
    // vpcEnabled: false — VPC access added manually via managed policy below
    // to avoid ServiceRoleFactory's policy validator flagging the ec2 ENI
    // wildcard resources required for VPC-attached Lambdas. Same workaround
    // as the pattern-scanner Lambda above.
    const pruneLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'AgentTelemetryPruneRole', {
      functionName: 'psd-agent-telemetry-prune',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraConnect',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });
    pruneLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const pruneLogGroup = new logs.LogGroup(this, 'AgentTelemetryPruneLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-telemetry-prune-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const pruneLambda = new lambda.Function(this, 'AgentTelemetryPruneLambda', {
      deadLetterQueue: resources.agentAsyncDlq, // async-invoke failures → DLQ + alarm (REV-INFRA-128)
      reservedConcurrentExecutions: 1, // singleton prune job (REV-INFRA-128)
      functionName: `psd-agent-telemetry-prune-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-telemetry-prune'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-telemetry-prune');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 512,
      timeout: cdk.Duration.minutes(10),
      architecture: lambda.Architecture.ARM_64,
      role: pruneLambdaRole,
      logGroup: pruneLogGroup,
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      environment: {
        ENVIRONMENT: environment,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
        RETENTION_DAYS: '90',
        PRUNE_BATCH: '5000',
      },
    });
    cdk.Tags.of(pruneLambda).add('Environment', environment);
    cdk.Tags.of(pruneLambda).add('ManagedBy', 'cdk');

    const pruneSchedule = new events.Rule(this, 'AgentTelemetryPruneSchedule', {
      description: 'Daily 04:00 UTC - prune agent_message_content + agent_tool_invocations older than 90 days',
      schedule: events.Schedule.cron({ minute: '0', hour: '4' }),
      targets: [new eventsTargets.LambdaFunction(pruneLambda)],
    });
    cdk.Tags.of(pruneSchedule).add('Environment', environment);
    cdk.Tags.of(pruneSchedule).add('ManagedBy', 'cdk');
  }

  private createBundledSkillInitializer(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 9c. Bundled-Skill Initializer Lambda + Custom Resource
    // =====================================================================
    // On every deploy, walk infra/agent-image/skills/* SKILL.md frontmatter
    // and UPSERT each skill into psd_agent_skills with scope=shared so the
    // /admin/agents Skills tab shows the real bundled skills, not just
    // greetings-demo. Idempotent: same manifest = no DB churn; image
    // updates bump the s3_key → version increments.

    const agentImageTagContext = this.node.tryGetContext('agentImageTag') ?? 'unset';
    if (
      typeof agentImageTagContext !== 'string' ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(agentImageTagContext)
    ) {
      throw new Error(
        'agentImageTag must be a valid ECR tag before it can be used in the bundled-skill S3 prefix',
      );
    }
    const bundledSkillsManifest = this.loadBundledSkillsManifest();

    const bundledSkillsDeployment = this.createBundledSkillsDeployment(
      resources,
      agentImageTagContext,
    );

    // vpcEnabled: false — VPC access added manually via managed policy below
    // to avoid ServiceRoleFactory's wildcard-ENI policy validator. Same
    // pattern as the pattern-scanner + telemetry-prune Lambdas.
    const skillInitLambdaRole = ServiceRoleFactory.createLambdaRole(this, 'AgentSkillInitializerRole', {
      functionName: 'psd-agent-skill-initializer',
      environment,
      region: this.region,
      account: this.account,
      vpcEnabled: false,
      additionalPolicies: [
        new iam.PolicyDocument({
          statements: [new iam.PolicyStatement({
            sid: 'AuroraConnect',
            effect: iam.Effect.ALLOW,
            actions: ['secretsmanager:GetSecretValue'],
            resources: [props.databaseSecretArn],
          })],
        }),
      ],
    });
    skillInitLambdaRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
    );

    const skillInitLogGroup = new logs.LogGroup(this, 'AgentSkillInitializerLogGroup', {
      logGroupName: `/aws/lambda/psd-agent-skill-initializer-${environment}`,
      retention: props.config.monitoring.logRetention,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    const skillInitLambda = new lambda.Function(this, 'AgentSkillInitializerLambda', {
      functionName: `psd-agent-skill-initializer-${environment}`,
      runtime: AGENT_LAMBDA_RUNTIME,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        path.join(__dirname, '..', 'lambdas', 'agent-skill-initializer'),
        {
          assetHashType: cdk.AssetHashType.SOURCE,
          bundling: {
            image: AGENT_LAMBDA_RUNTIME.bundlingImage,
            local: {
              tryBundle(outputDir: string): boolean {
                try {
                  const inputDir = path.join(__dirname, '..', 'lambdas', 'agent-skill-initializer');
                  execSync('bun install && bunx tsc', { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp -r dist/* ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync(`cp package.json ${outputDir}/`, { cwd: inputDir, stdio: 'inherit' });
                  execSync('bun install --production', { cwd: outputDir, stdio: 'inherit' });
                  return true;
                } catch (e) {

                  console.error('Local bundling failed, falling back to Docker:', e);
                  return false;
                }
              },
            },
            command: [
              'bash', '-c',
              [
                'npm install', 'npm run build',
                'cp -r dist/* /asset-output/',
                'cp package.json /asset-output/',
                'cd /asset-output && npm install --production',
              ].join(' && '),
            ],
          },
        },
      ),
      memorySize: 512,
      timeout: cdk.Duration.minutes(2),
      architecture: lambda.Architecture.ARM_64,
      role: skillInitLambdaRole,
      logGroup: skillInitLogGroup,
      vpc: resources.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      environment: {
        ENVIRONMENT: environment,
        DATABASE_HOST: props.databaseHost,
        DATABASE_SECRET_ARN: props.databaseSecretArn,
        DATABASE_NAME: props.databaseName ?? 'aistudio',
      },
    });
    cdk.Tags.of(skillInitLambda).add('Environment', environment);
    cdk.Tags.of(skillInitLambda).add('ManagedBy', 'cdk');

    // Trigger string forces the Custom Resource to re-fire on every deploy
    // so manifest updates land even when the Lambda code hash is unchanged.
    const skillInitTrigger = [
      ...bundledSkillsManifest.map(
        (skill) => `${skill.name}:${skill.sourceHash.slice(0, 8)}`,
      ),
      ...RETIRED_BUNDLED_SKILL_NAMES.map((name) => `retired:${name}`),
    ].sort().join(',');

    const skillInitializerResource = new customResources.AwsCustomResource(this, 'AgentSkillInitializerCR', {
      onCreate: {
        service: 'Lambda',
        action: 'invoke',
        parameters: {
          FunctionName: skillInitLambda.functionName,
          Payload: JSON.stringify({
            RequestType: 'Create',
            ResourceProperties: {
              skills: bundledSkillsManifest,
              retiredSkills: RETIRED_BUNDLED_SKILL_NAMES,
              imageTag: agentImageTagContext,
              trigger: skillInitTrigger,
            },
          }),
        },
        physicalResourceId: customResources.PhysicalResourceId.of('agent-skill-initializer'),
      },
      onUpdate: {
        service: 'Lambda',
        action: 'invoke',
        parameters: {
          FunctionName: skillInitLambda.functionName,
          Payload: JSON.stringify({
            RequestType: 'Update',
            ResourceProperties: {
              skills: bundledSkillsManifest,
              retiredSkills: RETIRED_BUNDLED_SKILL_NAMES,
              imageTag: agentImageTagContext,
              trigger: skillInitTrigger,
            },
          }),
        },
        physicalResourceId: customResources.PhysicalResourceId.of('agent-skill-initializer'),
      },
      // No onDelete — bundled skills stay in the DB if the stack is destroyed.
      // An admin can clean up via the Skills tab if they want a wipe.
      policy: customResources.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['lambda:InvokeFunction'],
          resources: [skillInitLambda.functionArn],
        }),
      ]),
      installLatestAwsSdk: false,
    });
    skillInitializerResource.node.addDependency(bundledSkillsDeployment);
  }

  private createBundledSkillsDeployment(
    resources: AgentPlatformBuildResources,
    agentImageTag: string,
  ): s3deploy.BucketDeployment {
    // The catalog's shared consumers all read skill artifacts through the
    // workspace-bucket contract. Publish the same reviewed source tree that is
    // copied into the agent image so web preview, Nexus injection, internal/MCP
    // execution, and zip export resolve one authoritative artifact. Test files
    // and local build caches are not runtime skill content.
    return new s3deploy.BucketDeployment(this, 'BundledSkillsDeployment', {
      sources: [
        s3deploy.Source.asset(
          path.join(__dirname, '..', 'agent-image', 'skills'),
          {
            exclude: [
              '**/*.test.js',
              '**/*.test.ts',
              '**/test_*.py',
              '**/*_test.py',
              '**/__pycache__/**',
              '**/*.pyc',
              '**/*.pyo',
              '**/node_modules/**',
              '**/.env',
              '**/.env.*',
              '**/.DS_Store',
              '**/*.icloud',
              '**/.vscode/**',
              '**/.idea/**',
              '**/*.swp',
              '**/.build-probes/**',
              '**/.candidate-builds/**',
              '**/mcp-test-support.js',
              // Staged into this tree by build-and-push.sh for the image build
              // only, and gitignored. Without these, a deploy that runs while a
              // build has them staged would hash and upload them, making the
              // asset depend on build timing. Nothing reads them from S3: the
              // readers work per skill prefix, and neither is a skill.
              'validated-fs.cjs',
              '_shared/personal-data-patterns.json',
            ],
          },
        ),
      ],
      destinationBucket: resources.workspaceBucket,
      destinationKeyPrefix: `skills/bundled/${agentImageTag}/`,
      prune: true,
      // Initializer rows deliberately survive stack deletion; retain the
      // matching artifacts as well so those rows never become dangling.
      retainOnDelete: true,
    });
  }

  private loadBundledSkillsManifest(): BundledSkillManifestEntry[] {
    const skillsDirectory = path.join(__dirname, '..', 'agent-image', 'skills');
    if (!fs.existsSync(skillsDirectory)) {
      return [];
    }

    const manifest: BundledSkillManifestEntry[] = [];
    for (const entry of fs.readdirSync(skillsDirectory)) {
      const skillMdPath = path.join(skillsDirectory, entry, 'SKILL.md');
      if (!validatedFs.existsSync(skillMdPath)) {
        continue;
      }
      const raw = validatedFs.readFileSync(skillMdPath, 'utf8');
      const frontmatter = parseBundledSkillFrontmatter(raw);
      if (!frontmatter) {
        continue;
      }
      if (frontmatter.name !== entry) {
        throw new Error(
          `Bundled skill folder "${entry}" must match frontmatter name "${frontmatter.name}"`,
        );
      }

      manifest.push({
        name: frontmatter.name,
        summary: frontmatter.summary,
        description: frontmatter.description,
        allowedTools: frontmatter.allowedTools,
        sourceHash: crypto.createHash('sha256').update(raw).digest('hex'),
        // Resolved by the Lambda at invoke time via its environment.
        imageTag: 'unknown',
      });
    }
    return manifest;
  }

  private createParameters(
    props: AgentPlatformStackProps,
    resources: AgentPlatformBuildResources,
  ): void {
    const { environment } = props;
    // =====================================================================
    // 10. SSM Parameters — Cross-Stack References
    // =====================================================================
    // All SSM parameters tagged for IAM tag-based access control compliance.

    const ssmParams = [
      new ssm.StringParameter(this, 'ECRRepositoryArnParam', {
        parameterName: `/aistudio/${environment}/agent-ecr-repository-arn`,
        stringValue: resources.ecrRepository.repositoryArn,
        description: 'ECR repository ARN for agent base image',
      }),
      new ssm.StringParameter(this, 'ECRRepositoryUriParam', {
        parameterName: `/aistudio/${environment}/agent-ecr-repository-uri`,
        stringValue: resources.ecrRepository.repositoryUri,
        description: 'ECR repository URI for agent base image',
      }),
      new ssm.StringParameter(this, 'WorkspaceBucketNameParam', {
        parameterName: `/aistudio/${environment}/agent-workspace-bucket-name`,
        stringValue: resources.workspaceBucket.bucketName,
        description: 'S3 bucket name for agent workspaces',
      }),
      new ssm.StringParameter(this, 'UsersTableNameParam', {
        parameterName: `/aistudio/${environment}/agent-users-table-name`,
        stringValue: resources.usersTable.tableName,
        description: 'DynamoDB table name for agent user identity mapping',
      }),
      new ssm.StringParameter(this, 'SignalsTableNameParam', {
        parameterName: `/aistudio/${environment}/agent-signals-table-name`,
        stringValue: resources.signalsTable.tableName,
        description: 'DynamoDB table name for organizational signals',
      }),
      ...(resources.runtime ? [new ssm.StringParameter(this, 'AgentCoreRuntimeIdParam', {
        parameterName: `/aistudio/${environment}/agentcore-runtime-id`,
        stringValue: resources.runtime.agentRuntimeId,
        description: 'AgentCore Runtime ID',
      })] : []),
      new ssm.StringParameter(this, 'AgentCoreExecutionRoleArnParam', {
        parameterName: `/aistudio/${environment}/agentcore-execution-role-arn`,
        stringValue: resources.agentCoreExecutionRole.roleArn,
        description: 'AgentCore execution role ARN',
      }),
      new ssm.StringParameter(this, 'RouterLambdaRoleArnParam', {
        parameterName: `/aistudio/${environment}/agent-router-lambda-role-arn`,
        stringValue: resources.routerLambdaRole.roleArn,
        description: 'Router Lambda role ARN',
      }),
      new ssm.StringParameter(this, 'CronLambdaRoleArnParam', {
        parameterName: `/aistudio/${environment}/agent-cron-lambda-role-arn`,
        stringValue: resources.cronLambdaRole.roleArn,
        description: 'Cron Lambda role ARN',
      }),
      new ssm.StringParameter(this, 'RouterQueueUrlParam', {
        parameterName: `/aistudio/${environment}/agent-router-queue-url`,
        stringValue: resources.routerQueue.queueUrl,
        description: 'SQS queue URL for Google Chat Pub/Sub messages',
      }),
      new ssm.StringParameter(this, 'RouterQueueArnParam', {
        parameterName: `/aistudio/${environment}/agent-router-queue-arn`,
        stringValue: resources.routerQueue.queueArn,
        description: 'SQS queue ARN for Google Chat Pub/Sub messages',
      }),
      new ssm.StringParameter(this, 'RouterLambdaArnParam', {
        parameterName: `/aistudio/${environment}/agent-router-lambda-arn`,
        stringValue: resources.routerLambda.functionArn,
        description: 'Router Lambda function ARN',
      }),
      new ssm.StringParameter(this, 'CronLambdaArnParam', {
        parameterName: `/aistudio/${environment}/agent-cron-lambda-arn`,
        stringValue: resources.cronLambda.functionArn,
        description: 'Cron Lambda function ARN',
      }),
      new ssm.StringParameter(this, 'InterAgentTableNameParam', {
        parameterName: `/aistudio/${environment}/agent-interagent-table-name`,
        stringValue: resources.interAgentTable.tableName,
        description: 'DynamoDB table name for inter-agent communication tracking',
      }),
      new ssm.StringParameter(this, 'SchedulesTableNameParam', {
        parameterName: `/aistudio/${environment}/agent-schedules-table-name`,
        stringValue: resources.schedulesTable.tableName,
        description: 'DynamoDB table name for user-defined agent schedules',
      }),
    ];

    for (const param of ssmParams) {
      cdk.Tags.of(param).add('Environment', environment);
      cdk.Tags.of(param).add('ManagedBy', 'cdk');
    }
  }

  private createOutputs(resources: AgentPlatformBuildResources): void {
    // =====================================================================
    // 11. CloudFormation Outputs
    // =====================================================================

    new cdk.CfnOutput(this, 'ECRRepositoryUri', {
      value: resources.ecrRepository.repositoryUri,
      description: 'ECR repository URI for agent base image',
    });

    new cdk.CfnOutput(this, 'WorkspaceBucketName', {
      value: resources.workspaceBucket.bucketName,
      description: 'S3 bucket for agent workspaces',
    });

    new cdk.CfnOutput(this, 'UsersTableName', {
      value: resources.usersTable.tableName,
      description: 'DynamoDB table for agent users',
    });

    new cdk.CfnOutput(this, 'SignalsTableName', {
      value: resources.signalsTable.tableName,
      description: 'DynamoDB table for organizational signals',
    });

    if (resources.runtime) {
      new cdk.CfnOutput(this, 'AgentCoreRuntimeId', {
        value: resources.runtime.agentRuntimeId,
        description: 'AgentCore Runtime ID',
      });

      new cdk.CfnOutput(this, 'AgentCoreRuntimeArn', {
        value: resources.runtime.agentRuntimeArn,
        description: 'AgentCore Runtime ARN',
      });
    }

    new cdk.CfnOutput(this, 'AgentCoreExecutionRoleArn', {
      value: resources.agentCoreExecutionRole.roleArn,
      description: 'AgentCore execution role ARN',
    });

    new cdk.CfnOutput(this, 'RouterLambdaRoleArn', {
      value: resources.routerLambdaRole.roleArn,
      description: 'Router Lambda role ARN',
    });

    new cdk.CfnOutput(this, 'CronLambdaRoleArn', {
      value: resources.cronLambdaRole.roleArn,
      description: 'Cron Lambda role ARN',
    });

    new cdk.CfnOutput(this, 'RouterLambdaArn', {
      value: resources.routerLambda.functionArn,
      description: 'Router Lambda function ARN',
    });

    // Bedrock API key secret ARN — consumed only when build-and-push.sh runs a
    // token-authenticated Mantle candidate. The default native-SigV4 build
    // probe does not read or receive this provider secret.
    new cdk.CfnOutput(this, 'BedrockApiKeySecretArn', {
      value: resources.bedrockApiKeySecret.secretArn,
      description: 'Bedrock API key secret ARN (Mantle candidate probe only)',
    });

    new cdk.CfnOutput(this, 'RouterQueueUrl', {
      value: resources.routerQueue.queueUrl,
      description: 'SQS queue URL for Google Chat messages',
    });

    new cdk.CfnOutput(this, 'RouterQueueArn', {
      value: resources.routerQueue.queueArn,
      description: 'SQS queue ARN for Google Chat messages',
    });

    new cdk.CfnOutput(this, 'CronLambdaArn', {
      value: resources.cronLambda.functionArn,
      description: 'Cron Lambda function ARN',
    });

    new cdk.CfnOutput(this, 'InterAgentTableName', {
      value: resources.interAgentTable.tableName,
      description: 'DynamoDB table for inter-agent communication tracking',
    });
  }

}
