import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatch_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import { googleCloudConfig, wifAudience } from './config/google-cloud';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as autoscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import { RedisCache } from './cache/redis-cache';
import { usGuardrailProfileArns } from './security';
import { DEFAULT_PSD_DATA_MCP_URL } from '../agent-endpoints';

export interface EcsServiceConstructProps {
  vpc: ec2.IVpc;
  environment: 'dev' | 'prod';
  documentsBucketName: string;
  /**
   * Agent workspace bucket name (holds published SKILL.md folders, #925).
   * Passed as a cross-stack prop from AgentPlatformStack — same pattern as
   * documentsBucketName — so the dependency + Export/Import is explicit.
   */
  agentWorkspaceBucketName: string;
  /**
   * Atrium artifact sandbox origin (#1052) — the SEPARATE CloudFront origin that
   * serves the locked-down artifact host page. Passed as a cross-stack prop from
   * AtriumSandboxStack (same pattern as documentsBucketName) so the dependency +
   * Export/Import is explicit. Injected as the `ATRIUM_SANDBOX_ORIGIN` runtime env
   * var; the app resolves the iframe src server-side and the middleware CSP
   * frame-src from it (no build-time NEXT_PUBLIC value required).
   */
  atriumSandboxOrigin: string;
  /**
   * Atrium artifact sandbox CDN allowlist (#1750) — comma-separated origins,
   * the SAME value AtriumSandboxStack bakes into the sandbox CSP
   * `script-src`/`style-src`. Injected as `ATRIUM_ALLOWED_ARTIFACT_CDNS`; the
   * app parses it to build the one-sentence authoring rule the MCP content
   * tools and the Nexus workspace chat hand to the model. Empty string means
   * inline-only artifacts, which is what the guidance then says.
   */
  atriumAllowedArtifactCdns?: string;
  /**
   * Atrium content events SNS topic ARN (#1055). Injected as
   * `ATRIUM_EVENTS_TOPIC_ARN`; the task role is granted `sns:Publish` on it. The
   * app's events publisher is best-effort and no-ops when unset, so this is
   * optional for back-compat with deployments before the events stack lands.
   */
  atriumEventsTopicArn?: string;
  enableContainerInsights?: boolean;
  enableFargateSpot?: boolean;
  /**
   * Percentage of tasks to run on Fargate Spot (0-100).
   * Only applies when enableFargateSpot is true.
   * For production, recommended: 50 (mixed strategy)
   * For dev/staging, recommended: 100 (maximum savings)
   * @default 100 for dev, 50 for prod
   */
  spotRatio?: number;
  /**
   * Enable scheduled scaling for predictable traffic patterns.
   * Scales up during business hours, down after hours.
   * @default true for prod, false for dev
   */
  enableScheduledScaling?: boolean;
  /**
   * If false, HTTP listener will not be created automatically.
   * This allows the parent stack to configure HTTPS and HTTP->HTTPS redirect.
   */
  createHttpListener?: boolean;
  /**
   * Initial desired count for ECS service.
   *
   * With fromAsset (default), this can safely be set to 1 because CDK builds
   * and pushes the Docker image BEFORE creating the ECS service.
   *
   * The DesiredCount property is removed from CloudFormation via escape hatch
   * to prevent resets on updates, allowing auto-scaling to manage task count.
   *
   * @default 1
   */
  initialDesiredCount?: number;
  /**
   * Docker image source strategy for the ECS task.
   *
   * - **fromAsset** (RECOMMENDED): CDK builds Dockerfile and pushes to ECR during deployment
   *   - Solves chicken-and-egg problem (image exists before service creation)
   *   - Single command deployment (no manual Docker steps)
   *   - Production-ready and AWS-recommended
   *   - CI/CD friendly
   *
   * - **fromEcrRepository**: Reference existing ECR image (requires manual push)
   *   - Use when external CI/CD builds images
   *   - Requires image with 'latest' tag exists before deployment
   *
   * @default 'fromAsset'
   */
  dockerImageSource?: 'fromAsset' | 'fromEcrRepository';
  /**
   * Path to directory containing Dockerfile (relative to infra/ directory).
   * Only used when dockerImageSource='fromAsset'.
   *
   * @default '../' (project root directory)
   */
  dockerfilePath?: string;
  /**
   * NextAuth base URL (e.g., "https://dev-ecs.aistudio.psd401.ai")
   */
  authUrl: string;
  /**
   * AWS Cognito User Pool Client ID
   */
  cognitoClientId: string;
  /**
   * AWS Cognito Issuer URL
   */
  cognitoIssuer: string;
  /**
   * RDS Aurora cluster ARN
   */
  rdsResourceArn: string;
  /**
   * RDS database credentials secret ARN
   */
  rdsSecretArn: string;
  /**
   * NextAuth secret ARN from Secrets Manager
   */
  authSecretArn: string;
  /**
   * Atrium collab token signing secret ARN from Secrets Manager (#1051).
   * Dedicated key for collab session tokens that ride in the websocket URL —
   * kept separate from AUTH_SECRET so a session-key leak can't forge collab tokens.
   */
  collabJwtSecretArn: string;
  /**
   * Guardrail violation-log hash secret ARN from Secrets Manager (#727).
   * HMAC key for pseudonymizing session/user ids in guardrail-violation logs;
   * without it the app logs a fixed 'redacted' placeholder (uncorrelatable).
   */
  guardrailHashSecretArn: string;
  /**
   * Dedicated oidc-provider cookie encryption/signing secret ARN.
   * Injected at task startup as OIDC_COOKIE_SECRET.
   */
  oidcCookieSecretArn: string;
  /**
   * Shared private OIDC JWK set in Secrets Manager (#1285). Read lazily by the
   * application task role; never injected as an environment secret value.
   */
  oidcSigningJwksSecretArn: string;
  /**
   * K-12 Content Safety: Bedrock Guardrail ARN (from GuardrailsStack)
   * If provided, enables precise IAM scoping instead of wildcard
   */
  guardrailArn?: string;
  /**
   * K-12 Content Safety: SNS topic ARN for violation notifications (from GuardrailsStack)
   * If provided, enables precise IAM scoping with tag conditions
   */
  violationTopicArn?: string;
}

/**
 * Time zone for the prod scheduled-scaling actions. Application Auto Scaling
 * evaluates the cron in this zone, so the schedules follow PST/PDT on their own.
 * The previous UTC crons assumed PST year-round and were never hand-adjusted
 * for daylight saving, so all of summer they ran an hour late in local time.
 */
export const PROD_SCALING_TIME_ZONE = cdk.TimeZone.AMERICA_LOS_ANGELES;

export interface ScheduledScalingSpec {
  id: string;
  /** Local (Pacific) wall-clock hour and minute; see PROD_SCALING_TIME_ZONE. */
  hour: string;
  minute: string;
  weekDay: string;
  minCapacity: number;
  maxCapacity: number;
}

/**
 * Prod app task-count floors by time of day, in Pacific local time.
 *
 * MorningScaleUp runs at 6:00, before the scheduled agent morning briefs start
 * landing around 6:30. It used to run at 7:30 PST (8:30 PDT), so the brief wave
 * hit the 2-task overnight floor: on 2026-09-23 one task sat at 100% CPU from
 * 6:38 to 6:41 PDT, ALB target response time peaked at 101 s, the third task
 * only started at 6:40, and agent workspace save/restore calls timed out.
 * Most agent workspace timeouts over the prior week fell in that window.
 *
 * Target-tracking (CPU 70% / memory 80%) still scales above these floors.
 */
export const PROD_SCALING_SCHEDULES: readonly ScheduledScalingSpec[] = [
  // Weekday mornings, ahead of the 6:30 agent brief wave.
  { id: 'MorningScaleUp', hour: '6', minute: '0', weekDay: 'MON-FRI', minCapacity: 4, maxCapacity: 20 },
  // Weekday evenings after business hours.
  { id: 'EveningScaleDown', hour: '20', minute: '0', weekDay: 'MON-FRI', minCapacity: 2, maxCapacity: 10 },
  // Weekend floor from Saturday midnight until Monday's MorningScaleUp.
  { id: 'WeekendScaling', hour: '0', minute: '0', weekDay: 'SAT', minCapacity: 1, maxCapacity: 5 },
];

/**
 * ECS Fargate service construct for the AI Studio Next.js application.
 * Provides HTTP/2 streaming support through Application Load Balancer.
 */
export class EcsServiceConstruct extends Construct {
  public readonly cluster: ecs.Cluster;
  public readonly service: ecs.FargateService;
  public readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  public readonly taskRole: iam.Role;
  public readonly repository: ecr.Repository;
  public readonly targetGroup: elbv2.ApplicationTargetGroup;

  constructor(scope: Construct, id: string, props: EcsServiceConstructProps) {
    super(scope, id);

    const { vpc, environment } = props;
    const retireLegacyContent =
      this.node.tryGetContext('retireLegacyContent') === true ||
      this.node.tryGetContext('retireLegacyContent') === 'true';

    this.repository = this.createRepository(environment);
    this.cluster = this.createCluster(vpc, environment, props);
    const { albSecurityGroup, loadBalancer } =
      this.createLoadBalancer(vpc, environment);
    this.loadBalancer = loadBalancer;

    const { logGroup, taskExecutionRole } =
      this.createTaskExecutionResources(props);
    this.taskRole = this.createTaskRole(props);
    const { taskDefinition, container } = this.createTaskRuntime(
      props,
      taskExecutionRole,
      logGroup,
      retireLegacyContent,
    );
    const service = this.createService(
      props,
      taskDefinition,
      container,
      albSecurityGroup,
    );
    this.service = service;
    this.targetGroup = this.createTrafficRouting(props);
    this.configureAutoScaling(props);
    this.configureOutputs(environment, albSecurityGroup);
  }

  private createRepository(environment: EcsServiceConstructProps['environment']): ecr.Repository {
    // ============================================================================
    // ECR Repository for container images
    // ============================================================================
    const repository = new ecr.Repository(this, 'Repository', {
      repositoryName: `aistudio-${environment}`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.MUTABLE,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
      lifecycleRules: [
        {
          description: 'Keep last 10 images',
          maxImageCount: 10,
          rulePriority: 1,
        },
      ],
    });

    return repository;
  }

  private createCluster(
    vpc: ec2.IVpc,
    environment: EcsServiceConstructProps['environment'],
    props: EcsServiceConstructProps,
  ): ecs.Cluster {
    // ============================================================================
    // ECS Cluster with Container Insights
    // ============================================================================
    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `aistudio-${environment}`,
      vpc,
      /**
       * Container Insights V2 for enhanced ECS monitoring
       * Default: ENABLED for comprehensive observability
       * - Provides task-level CPU/memory metrics
       * - Enables AWS Distro for OpenTelemetry (ADOT) integration
       * - Required for CloudWatch Container Insights dashboards
       * Can be disabled via props.enableContainerInsights = false
       */
      containerInsightsV2: (props.enableContainerInsights ?? true)
        ? ecs.ContainerInsights.ENABLED
        : ecs.ContainerInsights.DISABLED,
    });

    return cluster;
  }

  private createLoadBalancer(
    vpc: ec2.IVpc,
    environment: EcsServiceConstructProps['environment'],
  ): {
    albSecurityGroup: ec2.SecurityGroup;
    loadBalancer: elbv2.ApplicationLoadBalancer;
  } {
    // ============================================================================
    // Application Load Balancer
    // ============================================================================
    const albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc,
      description: 'Security group for Application Load Balancer',
      allowAllOutbound: true,
    });

    // Allow HTTPS from internet
    albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Allow HTTPS from internet'
    );

    // Allow HTTP for ALB health checks and redirect
    albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Allow HTTP for redirect to HTTPS'
    );

    const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', {
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: albSecurityGroup,
      http2Enabled: true,
      deletionProtection: environment === 'prod',
      idleTimeout: cdk.Duration.seconds(300), // 5 minutes for long streaming requests
    });

    return { albSecurityGroup, loadBalancer };
  }

  private createTaskExecutionResources(props: EcsServiceConstructProps): {
    logGroup: logs.LogGroup;
    taskExecutionRole: iam.Role;
  } {
    const { environment } = props;
    // ============================================================================
    // ECS Task Definition
    // ============================================================================
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/ecs/aistudio-${environment}`,
      retention: environment === 'prod'
        ? logs.RetentionDays.ONE_MONTH
        : logs.RetentionDays.ONE_WEEK,
      removalPolicy: environment === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
    });

    // Task Execution Role - for pulling images and writing logs
    const taskExecutionRole = new iam.Role(this, 'TaskExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromManagedPolicyArn(
          this,
          'EcsTaskExecutionPolicy',
          'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy'
        ),
      ],
    });

    // Grant ECR pull permissions
    this.repository.grantPull(taskExecutionRole);

    // Grant Secrets Manager access for environment variables
    taskExecutionRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'secretsmanager:GetSecretValue',
        'secretsmanager:DescribeSecret',
      ],
      resources: [
        `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:aistudio-${environment}-*`,
        `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:aistudio/${environment}/*`,
        // Explicit permissions for both secrets
        props.authSecretArn,
        props.collabJwtSecretArn,
        props.guardrailHashSecretArn,
        props.oidcCookieSecretArn,
        props.oidcSigningJwksSecretArn,
      ],
    }));

    return { logGroup, taskExecutionRole };
  }

  private createTaskRole(props: EcsServiceConstructProps): iam.Role {
    const { environment } = props;
    // Task Role - for application permissions (same as current SSR Compute Role)
    const taskRole = new iam.Role(this, 'TaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: `ECS Task role for AI Studio ${environment}`,
      inlinePolicies: {
        'RDSDataAPIAccess': new iam.PolicyDocument({
          statements: [
            ...this.createCredentialAccessStatements(props),
            ...this.createStorageAndProcessingStatements(props),
            ...this.createAgentOperationsStatements(props),
            ...this.createAiAndSafetyStatements(props),
          ],
        }),
      },
    });

    // Atrium content events (#1055): grant the app task role sns:Publish on the
    // content events topic so lib/content/events.ts can emit. Tag-conditioned to
    // the environment, mirroring ServiceRoleFactory.buildSNSAccessPolicy. Only
    // added when a topic ARN is wired (back-compat with pre-events deployments).
    if (props.atriumEventsTopicArn) {
      taskRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sns:Publish'],
          resources: [props.atriumEventsTopicArn],
          conditions: {
            StringEquals: {
              'aws:ResourceTag/Environment': environment,
              'aws:ResourceTag/ManagedBy': 'cdk',
            },
          },
        })
      );
    }

    return taskRole;
  }

  private createCredentialAccessStatements(
    props: EcsServiceConstructProps,
  ): iam.PolicyStatement[] {
    const { environment } = props;

    return [
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'rds-data:ExecuteStatement',
          'rds-data:BatchExecuteStatement',
          'rds-data:BeginTransaction',
          'rds-data:CommitTransaction',
          'rds-data:RollbackTransaction',
        ],
        resources: [
          `arn:aws:rds:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:cluster:*`, // Wildcard to match any cluster name (CDK generates unique names)
        ],
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:GetSecretValue',
          'secretsmanager:DescribeSecret',
        ],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:aistudio-${environment}-*`,
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:aistudio/${environment}/*`,
          props.rdsSecretArn, // Include actual database secret ARN
          props.authSecretArn, // Include auth secret
          props.collabJwtSecretArn, // Include Atrium collab token signing secret (#1051)
          props.guardrailHashSecretArn, // Include guardrail hash secret (#727)
          props.oidcSigningJwksSecretArn, // Shared OIDC-only JWK set (#1285)
        ],
      }),
      // Agent Workspace OAuth secrets — read+update for refresh tokens (#912).
      // Split into two statements: a normal read+write statement that
      // does NOT include CreateSecret, plus a tightly-conditioned
      // CreateSecret statement that only succeeds when the request
      // carries the correct Environment + ManagedBy tags. This blocks
      // an attacker who compromises the ECS task from creating
      // arbitrary tagged secrets that could subvert tag-based access
      // controls in OTHER policies elsewhere in the account.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:GetSecretValue',
          'secretsmanager:DescribeSecret',
          'secretsmanager:PutSecretValue',
          // DeleteSecret with ForceDeleteWithoutRecovery is invoked
          // by the user-deletion path to avoid orphan refresh-token
          // secrets when an account is removed (#912 review).
          'secretsmanager:DeleteSecret',
        ],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:psd-agent-creds/${environment}/*`,
        ],
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:CreateSecret',
          'secretsmanager:TagResource',
        ],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:psd-agent-creds/${environment}/*`,
        ],
        conditions: {
          // The app code in lib/agent-workspace/secrets-manager.ts
          // sets exactly these tags on every CreateSecret call. An
          // attacker who tries to create a secret with different
          // tag values to influence other tag-based policies will
          // fail closed.
          StringEquals: {
            'aws:RequestTag/Environment': environment,
            'aws:RequestTag/ManagedBy': 'aistudio',
          },
          // Lock down which tag keys can be set on these secrets so
          // the attacker can't add arbitrary tags either.
          'ForAllValues:StringEquals': {
            'aws:TagKeys': ['Environment', 'ManagedBy', 'OwnerEmail'],
          },
        },
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'secretsmanager:GetSecretValue',
          'secretsmanager:DescribeSecret',
        ],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:psd-agent/${environment}/*`,
          // Read only in the trusted web model broker. The model-facing
          // AgentCore role is explicitly not granted this credential.
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:psd-agent-bedrock-api-key-${environment}-*`,
        ],
      }),
      // Write ONLY the Plaud OAuth client_id secret. The /agent-connect-plaud
      // flow auto-registers a Plaud OAuth client via Dynamic Client
      // Registration (using the app's own issuer URL as redirect_uri) and
      // stores the client_id here on first use — no manual step. Scoped to
      // just this secret so the app can't overwrite google-oauth-client etc.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['secretsmanager:PutSecretValue'],
        resources: [
          `arn:aws:secretsmanager:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:secret:psd-agent/${environment}/plaud-oauth-client-*`,
        ],
      }),
    ];
  }

  private createStorageAndProcessingStatements(
    props: EcsServiceConstructProps,
  ): iam.PolicyStatement[] {
    const { environment, documentsBucketName, agentWorkspaceBucketName } = props;

    return [
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          's3:GetObject',
          's3:PutObject',
          's3:DeleteObject',
          's3:ListBucket',
          's3:HeadObject',
          's3:HeadBucket',
        ],
        resources: [
          `arn:aws:s3:::${documentsBucketName}`,
          `arn:aws:s3:::${documentsBucketName}/*`,
        ],
      }),
      // Permanent canonical cleanup is restricted to the unified content
      // namespace. Keep legacy document permissions above unchanged while
      // preventing version deletion outside repositories/*.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          's3:PutObjectTagging',
          's3:DeleteObjectVersion',
          's3:AbortMultipartUpload',
        ],
        resources: [
          `arn:aws:s3:::${documentsBucketName}/repositories/*`,
        ],
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucketVersions'],
        resources: [`arn:aws:s3:::${documentsBucketName}`],
        conditions: {
          StringLike: {
            's3:prefix': ['repositories/*'],
          },
        },
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'sqs:SendMessage',
          'sqs:GetQueueAttributes',
          'sqs:GetQueueUrl',
        ],
        resources: [
          `arn:aws:sqs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:aistudio-${environment}-*`,
          `arn:aws:sqs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:AIStudio-*-${environment}`,
        ],
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['lambda:InvokeFunction'],
        resources: [
          // Issue #925: skill-builder scans/promotes published skill drafts
          `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-agent-skill-builder-${environment}`,
          // #1203: admin "Sync now" async-invokes the hourly group-sync Lambda
          `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-group-sync-${environment}`,
          // #1310: admin "Sync now" invokes the nightly OneRoster Lambda.
          `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-oneroster-sync-${environment}`,
          // #1232 confused-deputy isolation: trusted Workspace execution
          // and /api/agent/account-request invoke the isolated mint
          // Lambda instead of running WIF/signJwt in-process. INVOKE-ONLY —
          // the frontend never holds the WIF credential; the mint Lambda's
          // own role is the sole principal the Google WIF provider trusts.
          // Constructed ARN (deterministic function name) to avoid a
          // FrontendStack ↔ AgentPlatformStack circular dependency — the
          // Lambda object is intentionally NOT imported cross-stack.
          `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-agent-mint-${environment}`,
        ],
      }),
      // Issue #925: write SKILL.md draft folders to the agent workspace
      // bucket so the existing scan pipeline can pick them up. Scoped to
      // the skills/ prefix.
      //
      // ListBucket must target the bucket ARN (not the object-prefix ARN);
      // ListObjectsV2 (used by listSkillObjectKeys for the detail-page
      // SKILL.md preview and the zip export) fails with AccessDenied
      // without it. The s3:prefix condition keeps the grant scoped to the
      // skills/ tree.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [`arn:aws:s3:::${agentWorkspaceBucketName}`],
        conditions: {
          StringLike: { 's3:prefix': ['skills/*'] },
        },
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:PutObject', 's3:PutObjectTagging', 's3:GetObject'],
        resources: [
          `arn:aws:s3:::${agentWorkspaceBucketName}/skills/*`,
        ],
      }),
      // Owner-bound agent storage broker. The trusted web route derives
      // the only usable key prefix from a router-signed invocation
      // context before minting a short-lived per-object URL. AgentCore
      // itself has no S3 permission.
      new iam.PolicyStatement({
        sid: 'AgentWorkspaceStorageBrokerList',
        effect: iam.Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [`arn:aws:s3:::${agentWorkspaceBucketName}`],
      }),
      new iam.PolicyStatement({
        sid: 'AgentWorkspaceStorageBrokerObjects',
        effect: iam.Effect.ALLOW,
        // Version-aware HEAD/copy/cleanup and copy-time tag replacement
        // are all performed only after the broker has claimed an
        // owner-bound upload reservation. AgentCore itself has no S3
        // credential and cannot exercise these actions directly.
        actions: [
          's3:GetObject',
          's3:GetObjectVersion',
          's3:PutObject',
          's3:PutObjectTagging',
          // Versionless DeleteObject is used only to create a delete marker
          // when rolling back an uncommitted new workspace path. Historical
          // versions remain intact in the versioned bucket.
          's3:DeleteObject',
          's3:DeleteObjectVersion',
        ],
        resources: [`arn:aws:s3:::${agentWorkspaceBucketName}/*`],
      }),
    ];
  }

  private createAgentOperationsStatements(
    props: EcsServiceConstructProps,
  ): iam.PolicyStatement[] {
    const { environment } = props;

    return [
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:Query',
          'dynamodb:Scan',
        ],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/aistudio-${environment}-*`,
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/AIStudio-*-${environment}`,
        ],
      }),
      // Agent platform tables (psd-agent-*-<env>) — the admin
      // dashboard's Triage tab scans psd-agent-triage-<env>. Other
      // agent platform tables (users, signals, skills) are admin
      // read-only too. Update/Put limited to triage so the admin
      // Pause/Reset actions in /admin/agents/[userEmail]/triage
      // can write back; everything else is read-only.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:GetItem',
          'dynamodb:Query',
          'dynamodb:Scan',
        ],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/psd-agent-*-${environment}`,
        ],
      }),
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
        ],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/psd-agent-triage-${environment}`,
        ],
      }),
      // Owner-bound schedule broker. The web tier verifies the signed
      // owner context, resolves the trusted Chat destination, and is the
      // sole principal allowed to persist/synchronize schedules.
      new iam.PolicyStatement({
        sid: 'AgentScheduleTableWrite',
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
        ],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/psd-agent-schedules-${environment}`,
        ],
      }),
      new iam.PolicyStatement({
        sid: 'AgentUserIdentityLookup',
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:Query'],
        resources: [
          `arn:aws:dynamodb:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:table/psd-agent-users-${environment}/index/email-index`,
        ],
      }),
      new iam.PolicyStatement({
        sid: 'AgentScheduleBrokerCrud',
        effect: iam.Effect.ALLOW,
        actions: [
          'scheduler:CreateSchedule',
          'scheduler:UpdateSchedule',
          'scheduler:DeleteSchedule',
        ],
        resources: [
          `arn:aws:scheduler:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:schedule/psd-agent-${environment}/*`,
          `arn:aws:scheduler:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:schedule-group/psd-agent-${environment}`,
        ],
      }),
      new iam.PolicyStatement({
        sid: 'AgentScheduleBrokerPassRole',
        effect: iam.Effect.ALLOW,
        actions: ['iam:PassRole'],
        resources: [
          `arn:aws:iam::${cdk.Stack.of(this).account}:role/psd-agent-scheduler-invoke-${environment}`,
        ],
        conditions: {
          StringEquals: {
            'iam:PassedToService': 'scheduler.amazonaws.com',
          },
        },
      }),
    ];
  }

  private createAiAndSafetyStatements(
    props: EcsServiceConstructProps,
  ): iam.PolicyStatement[] {
    const { environment } = props;

    return [
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'bedrock:InvokeModel',
          'bedrock:InvokeModelWithResponseStream',
        ],
        resources: [
          'arn:aws:bedrock:*::foundation-model/*',
          'arn:aws:bedrock:*:*:inference-profile/*',
          'arn:aws:bedrock:*:*:provisioned-model/*',
          // OpenAI GPT models on bedrock-runtime's Responses API also authorize
          // InvokeModel against the account's default project.
          'arn:aws:bedrock:*:*:project/default',
        ],
      }),
      // Bedrock does not support resource-level permissions for Rerank.
      // The underlying model invocation remains scoped to the ARNs above.
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['bedrock:Rerank'],
        resources: ['*'],
      }),
      // K-12 Content Safety: Bedrock Guardrails API access.
      // CROSS-REGION-INFERENCE GOTCHA (2026-07-06 prod outage): ApplyGuardrail
      // on a guardrail that uses a cross-region inference PROFILE authorizes
      // against BOTH the guardrail ARN AND the guardrail-PROFILE ARN
      // (e.g. .../guardrail-profile/us.guardrail.v1:0). Granting only the
      // guardrail ARN yields 100% AccessDenied on the profile — which made
      // ContentSafetyService fail and, worse, made Atrium §28.3 agent-write
      // screening fail CLOSED (every workspace/agent content edit rejected).
      // Grant the profile ARNs alongside the guardrail. (See PR #1093 for the
      // agent-router equivalent.)
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'bedrock:ApplyGuardrail',
          'bedrock:GetGuardrail',
        ],
        resources: props.guardrailArn
          ? [
              props.guardrailArn,
              // The system-defined cross-region inference profile the
              // guardrail resolves to at apply time. Pinned to the exact
              // profile id (NOT a wildcard) but granted in every region
              // the profile fans out to — ApplyGuardrail authorizes
              // against the DESTINATION region, so a single-region grant
              // fails whenever routing leaves it (issue #1138 F5).
              ...usGuardrailProfileArns(cdk.Stack.of(this).account),
            ]
          : [
              `arn:aws:bedrock:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:guardrail/*`,
              ...usGuardrailProfileArns(cdk.Stack.of(this).account),
            ],
      }),
      // K-12 Content Safety: Amazon Comprehend for PII detection
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'comprehend:DetectPiiEntities',
          'comprehend:ContainsPiiEntities',
        ],
        resources: ['*'], // Comprehend doesn't support resource-level permissions
      }),
      // Cost Explorer — read-only queries for the admin agent dashboard.
      // ce:* APIs do not support resource-level permissions; scope via
      // AWS API-level (dev ECS can only query the dev account's cost data,
      // cross-account isolation is enforced by account boundary).
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ce:GetCostAndUsage',
          'ce:GetCostAndUsageWithResources',
          'ce:GetDimensionValues',
          'ce:GetTags',
        ],
        resources: ['*'],
      }),
      // K-12 Content Safety: SNS for violation notifications
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['sns:Publish'],
        resources: props.violationTopicArn
          ? [props.violationTopicArn]
          : [`arn:aws:sns:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:aistudio-${environment}-guardrail-violations`],
        ...(props.violationTopicArn ? {
          conditions: {
            StringEquals: {
              'aws:ResourceTag/Environment': environment,
              'aws:ResourceTag/ManagedBy': 'cdk',
            },
          },
        } : {}),
      }),
    ];
  }

  private createTaskRuntime(
    props: EcsServiceConstructProps,
    taskExecutionRole: iam.Role,
    logGroup: logs.LogGroup,
    retireLegacyContent: boolean,
  ): {
    taskDefinition: ecs.FargateTaskDefinition;
    container: ecs.ContainerDefinition;
  } {
    const { environment } = props;
    // Task Definition
    const cpu = environment === 'prod' ? 1024 : 512; // 1 vCPU prod, 0.5 dev
    const memory = environment === 'prod' ? 2048 : 1024; // 2GB prod, 1GB dev

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      cpu,
      memoryLimitMiB: memory,
      executionRole: taskExecutionRole,
      taskRole: this.taskRole,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      // Add bind mount volumes for read-only filesystem support (Fargate uses ephemeral storage, not tmpfs)
      volumes: [
        {
          name: 'tmp',
        },
        {
          name: 'nextjs-cache',
        },
        {
          name: 'nextjs-home',
        },
      ],
    });

    // ============================================================================
    // Container Image Strategy
    // ============================================================================
    // Determine image source based on configuration
    // - fromAsset (default): CDK builds and pushes image during deployment
    // - fromEcrRepository: Requires manual image push before deployment
    const containerImage = props.dockerImageSource === 'fromEcrRepository'
      ? ecs.ContainerImage.fromEcrRepository(this.repository, 'latest')
      : ecs.ContainerImage.fromAsset(props.dockerfilePath || '../', {
          file: 'Dockerfile.graviton', // Use Graviton-optimized Dockerfile for ARM64
          platform: ecr_assets.Platform.LINUX_ARM64, // Match runtimePlatform
          exclude: [
            'infra/',         // Exclude CDK infrastructure code
            '.git/',          // Exclude git history
            'node_modules/',  // Will be installed fresh in Docker
            '.next/',         // Will be built in Docker
            'tests/',         // Exclude test files
            '*.md',           // Exclude documentation
            '.env*',          // Exclude environment files (use secrets instead)
            // Claude Code session worktrees — a full second copy of the repo
            // (own node_modules / .next-e2e) that can be ACTIVELY CHURNING while
            // another session works there; asset fingerprinting races the file
            // deletions (lstat ENOENT aborts `cdk deploy`) and bloats the context.
            '.claude/',
            // Local E2E runner build dir (NEXT_DIST_DIR=.next-e2e) — volatile
            // turbopack cache during suite runs, multi-GB when idle. Already in
            // .dockerignore; must ALSO be here because this exclude list governs
            // the CDK fingerprint walk.
            '.next-e2e/',
          ],
        });

    // Retrieve environment variables from SSM Parameter Store
    // These will be set during deployment
    const container = taskDefinition.addContainer('NextJsContainer', {
      containerName: 'nextjs-app',
      image: containerImage,
      memoryLimitMiB: memory,
      memoryReservationMiB: Math.floor(memory * 0.8), // Soft limit for better resource management
      cpu,
      logging: ecs.LogDrivers.awsLogs({
        logGroup,
        streamPrefix: 'frontend',
      }),
      environment: this.createContainerEnvironment(props, memory, retireLegacyContent),
      // Secrets injected from Secrets Manager at runtime
      secrets: this.createContainerSecrets(props),
      // Security: Read-only root filesystem with tmpfs mounts for writable directories
      readonlyRootFilesystem: true,
      // Enable init process for proper signal handling (tini)
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParameters', {
        initProcessEnabled: true, // Critical for graceful shutdown
      }),
      // File descriptor limits
      ulimits: [
        {
          name: ecs.UlimitName.NOFILE,
          softLimit: 65536,
          hardLimit: 65536,
        },
      ],
      // NOTE: Container health check removed - relying on ALB health checks instead
      // ALB health checks work reliably while container health checks have issues in isolated subnets
      // ALB checks the same /api/healthz endpoint and routes traffic only to healthy targets
    });

    // Add bind mount points for writable directories in read-only filesystem
    container.addMountPoints({
      containerPath: '/tmp',
      sourceVolume: 'tmp',
      readOnly: false,
    });
    container.addMountPoints({
      containerPath: '/app/.next/cache',
      sourceVolume: 'nextjs-cache',
      readOnly: false,
    });
    container.addMountPoints({
      containerPath: '/home/nextjs',
      sourceVolume: 'nextjs-home',
      readOnly: false,
    });

    container.addPortMappings({
      containerPort: 3000,
      protocol: ecs.Protocol.TCP,
    });

    return { taskDefinition, container };
  }

  private createContainerEnvironment(
    props: EcsServiceConstructProps,
    memory: number,
    retireLegacyContent: boolean,
  ): Record<string, string> {
    const { environment, documentsBucketName, agentWorkspaceBucketName } = props;
    const googleCloud = googleCloudConfig(this);
    const vertexProjectId = googleCloud.vertexProjectIds[environment];
    if (!vertexProjectId) {
      throw new Error(
        `No Vertex AI project is defined for "${environment}". Add it to ` +
          'googleCloud.vertexProjectIds in infra/cdk.local.json.',
      );
    }

    return {
      NODE_ENV: 'production',
      AWS_REGION: cdk.Stack.of(this).region,
      NEXT_PUBLIC_AWS_REGION: cdk.Stack.of(this).region,
      PORT: '3000',
      ENVIRONMENT: environment,
      // Used by server actions to build Secrets Manager ARNs for the
      // workspace token manifest (#912). Without this the manifest
      // secrets_manager_arn column is stored as null.
      AWS_ACCOUNT_ID: cdk.Stack.of(this).account,
      // Secrets Manager IDs for lazy-loaded workspace config (#912).
      // Consumed at request time — not at task start — so the ECS service
      // deploys cleanly before IT populates real GCP OAuth values.
      // Names not ARNs — Secrets Manager APIs accept either, but the
      // value here is a bare secret name. Suffix is `_SECRET_ID` so the
      // shape is honest.
      GOOGLE_WORKSPACE_OAUTH_SECRET_ID: `psd-agent/${environment}/google-oauth-client`,
      AGENT_INTERNAL_API_KEY_SECRET_ID: `psd-agent/${environment}/internal-api-key`,
      AGENT_INVOCATION_SIGNING_SECRET_ID: `psd-agent/${environment}/invocation-signing-key`,
      AGENT_SCHEDULES_TABLE: `psd-agent-schedules-${environment}`,
      AGENT_USERS_TABLE: `psd-agent-users-${environment}`,
      AGENT_SCHEDULE_GROUP: `psd-agent-${environment}`,
      AGENT_CRON_LAMBDA_ARN:
        `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-agent-cron-${environment}`,
      AGENT_SCHEDULER_ROLE_ARN:
        `arn:aws:iam::${cdk.Stack.of(this).account}:role/psd-agent-scheduler-invoke-${environment}`,
      AGENT_SCHEDULE_DLQ_ARN:
        `arn:aws:sqs:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:psd-agent-async-dlq-${environment}`,
      // Keyless Vertex AI for every Gemini call: chat, Google Search
      // grounding, image, voice (Live) and Deep Research
      // (lib/ai/google-provider.ts, lib/ai/google-vertex-wif.ts).
      // Google side: psd401/psd-gcp-infra vertex-ai.tf, whose `vertex-ai`
      // provider trusts this service's task role BY NAME. The name is
      // CDK-generated; if this role is ever replaced, add the new name there
      // first or every Gemini feature fails closed. None of these is a secret.
      GOOGLE_VERTEX_WIF_AUDIENCE: wifAudience(googleCloud, 'vertex-ai'),
      GOOGLE_VERTEX_SERVICE_ACCOUNT_EMAIL: `aistudio-vertex@${vertexProjectId}.iam.gserviceaccount.com`,
      GOOGLE_VERTEX_PROJECT_ID: vertexProjectId,
      // The web-tier owner-operation broker calls psd-data-mcp on behalf of
      // AgentCore skills, so the endpoint belongs on this trusted container.
      PSD_DATA_MCP_URL:
        (this.node.tryGetContext('psdDataMcpUrl') as string | undefined)
        ?? DEFAULT_PSD_DATA_MCP_URL,
      // DWD token broker (#1232) + agnt_ auto-provisioning (#1233) config —
      // the GCP project number, WIF pool/provider ids, DWD service-account
      // email, and the OneSync provisioning sheet id all live in ONE JSON
      // secret `psd-agent/{env}/gcp-dwd-config`, populated out-of-band by IT
      // (the Server Systems Engineer). aistudio is a PUBLIC repo, so these values must not land in
      // cdk.json / CDK context. The app reads the secret lazily at request time
      // (loadBrokerConfig / getProvisioningSheetId, 5-min cached) and fails
      // CLOSED (BrokerNotConfiguredError / not-configured) until it's populated
      // — the same deploy-cleanly-before-values pattern as the OAuth secret IDs
      // above. The ECS task role already holds GetSecretValue on
      // psd-agent/${environment}/* (below), so no new IAM grant is required.
      GCP_DWD_CONFIG_SECRET_ID: `psd-agent/${environment}/gcp-dwd-config`,
      // #1232 confused-deputy isolation: trusted Workspace execution and
      // account-request proxy to this dedicated mint Lambda (IAM-authed
      // InvokeFunction) instead of performing WIF/signJwt in-process. Setting
      // this env var switches the helpers into Lambda mode; when it is UNSET
      // (local dev) they fall back to running the broker in-process (no real
      // WIF locally). The task role's lambda:InvokeFunction grant above is
      // scoped to exactly this function.
      AGENT_MINT_LAMBDA_NAME: `psd-agent-mint-${environment}`,
      // Opaque connector credential profiles. Values contain secret IDs and
      // approved provider origins, never secret material. Empty by default;
      // deployments opt in with `-c mcpOauthCredentialProfiles='<json>'`.
      MCP_OAUTH_CREDENTIAL_PROFILES: (() => {
        const profiles = this.node.tryGetContext('mcpOauthCredentialProfiles') as unknown;
        return typeof profiles === 'string'
          ? profiles
          : JSON.stringify(profiles ?? {});
      })(),
      // Memory optimization - 70% of container memory
      NODE_OPTIONS: `--max-old-space-size=${Math.floor(memory * 0.7)}`,
      // Application configuration
      S3_BUCKET_NAME: documentsBucketName,
      DOCUMENTS_BUCKET_NAME: documentsBucketName, // Legacy name for compatibility
      RDS_DATABASE_NAME: 'aistudio',
      AUTH_URL: props.authUrl,
      // Canonical absolute origin for Atrium /c and /p reader links. Reuse the
      // ECS service's authoritative auth origin so deployed links are never
      // relative or dependent on a separately hand-managed value.
      ATRIUM_PUBLIC_BASE_URL: props.authUrl,
      // Absolute origin the agent broker (/api/agent/aistudio) uses to build the
      // internal /api/mcp URL. Required — the route throws when it is unset, so
      // every aistudio-MCP skill call fails closed without it. Same authoritative
      // origin as AUTH_URL; the broker also enforces HTTPS.
      APP_BASE_URL: props.authUrl,
      AUTH_COGNITO_CLIENT_ID: props.cognitoClientId,
      AUTH_COGNITO_ISSUER: props.cognitoIssuer,
      // Legacy RDS Data API variables (kept for backward compatibility during migration)
      RDS_RESOURCE_ARN: props.rdsResourceArn,
      RDS_SECRET_ARN: props.rdsSecretArn,
      // Issue #603: Direct PostgreSQL connection via postgres.js
      // DB credentials are injected via secrets below
      DB_HOST: ssm.StringParameter.valueForStringParameter(this, `/aistudio/${environment}/db-host`),
      DB_PORT: '5432',
      DB_NAME: 'aistudio',
      DB_MAX_CONNECTIONS: '20',
      DB_IDLE_TIMEOUT: '20',
      // Queue URLs from Processing Stack exports
      EMBEDDING_QUEUE_URL: cdk.Fn.importValue(`${environment}-EmbeddingQueueUrl`),
      CONTENT_PROCESSING_QUEUE_URL: cdk.Fn.importValue(`${environment}-ContentProcessingQueueUrl`),
      GOOGLE_CONTENT_SYNC_QUEUE_URL: cdk.Fn.importValue(`${environment}-GoogleContentSyncQueueUrl`),
      // Lambda function names from Processing Stack exports
      EMBEDDING_GENERATOR_FUNCTION_NAME: cdk.Fn.importValue(`${environment}-EmbeddingGeneratorFunctionName`),
      ...(!retireLegacyContent
        ? {
            FILE_PROCESSING_QUEUE_URL: cdk.Fn.importValue(
              `${environment}-FileProcessingQueueUrl`,
            ),
            PROCESSING_QUEUE_URL: cdk.Fn.importValue(
              `${environment}-ProcessingQueueUrl`,
            ),
            HIGH_MEMORY_QUEUE_URL: cdk.Fn.importValue(
              `${environment}-HighMemoryQueueUrl`,
            ),
            DOCUMENT_JOBS_TABLE: cdk.Fn.importValue(
              `${environment}-DocumentJobsTableName`,
            ),
            JOB_STATUS_TABLE_NAME: cdk.Fn.importValue(
              `${environment}-JobStatusTableName`,
            ),
            URL_PROCESSOR_FUNCTION_NAME: cdk.Fn.importValue(
              `${environment}-URLProcessorFunctionName`,
            ),
          }
        : {}),
      // Application settings
      MAX_FILE_SIZE_MB: '100',
      SQL_LOGGING: 'false',
      // Public Cognito configuration for client-side
      NEXT_PUBLIC_COGNITO_CLIENT_ID: props.cognitoClientId,
      NEXT_PUBLIC_COGNITO_USER_POOL_ID: cdk.Fn.importValue(`${environment}-CognitoUserPoolId`),
      NEXT_PUBLIC_COGNITO_DOMAIN: `aistudio-${environment}.auth.${cdk.Stack.of(this).region}.amazoncognito.com`,
      // Cognito token configuration
      COGNITO_ACCESS_TOKEN_LIFETIME_SECONDS: '43200', // 12 hours
      COGNITO_JWKS_URL: `https://aistudio-${environment}.auth.${cdk.Stack.of(this).region}.amazoncognito.com/.well-known/jwks.json`,
      // K-12 Content Safety - Bedrock Guardrails configuration
      BEDROCK_GUARDRAIL_ID: cdk.Fn.importValue(`${environment}-GuardrailId`),
      BEDROCK_GUARDRAIL_VERSION: 'DRAFT',
      GUARDRAIL_VIOLATION_TOPIC_ARN: cdk.Fn.importValue(`${environment}-ViolationTopicArn`),
      CONTENT_SAFETY_ENABLED: 'true',
      // Issue #925: Skill publishing pipeline. The agent workspace bucket
      // (published to SSM by AgentPlatformStack) holds SKILL.md folders, and
      // the skill-builder Lambda scans/promotes drafts. Both are optional at
      // runtime — if absent, publishing falls back to a reviewable draft row.
      AGENT_WORKSPACE_BUCKET: agentWorkspaceBucketName,
      AGENT_BEDROCK_API_KEY_SECRET_ID: `psd-agent-bedrock-api-key-${environment}`,
      SKILL_BUILDER_LAMBDA_ARN: `arn:aws:lambda:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:function:psd-agent-skill-builder-${environment}`,
      // Atrium artifact sandbox origin (#1052). Server-only runtime var (NOT
      // NEXT_PUBLIC): the reader/edit Server Components resolve the iframe src
      // from it and pass it down as a prop, and the middleware builds the CSP
      // frame-src from it at request time. Sourced from AtriumSandboxStack.
      ATRIUM_SANDBOX_ORIGIN: props.atriumSandboxOrigin,
      // Atrium artifact sandbox CDN allowlist (#1750). Parity with the CSP the
      // sandbox host actually serves: both are rendered from the same CDK
      // context key (`atriumAllowedArtifactCdns`), so the authoring guidance the
      // app gives a model can never promise an origin the browser then blocks.
      ATRIUM_ALLOWED_ARTIFACT_CDNS: props.atriumAllowedArtifactCdns ?? '',
      // Atrium content events SNS topic (#1055). The app publishes content
      // lifecycle events here; the publisher no-ops when this is empty.
      ATRIUM_EVENTS_TOPIC_ARN: props.atriumEventsTopicArn ?? '',
      // Secret ARN only; the private key set is fetched through the task role
      // and never serialized into the task definition.
      OIDC_SIGNING_JWKS_SECRET_ARN: props.oidcSigningJwksSecretArn,

    };
  }

  private createContainerSecrets(
    props: EcsServiceConstructProps,
  ): Record<string, ecs.Secret> {
    return {
      AUTH_SECRET: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'AuthSecret', props.authSecretArn),
        'AUTH_SECRET'
      ),
      // Atrium collab token signing secret (#1051). Dedicated key so collab
      // tokens (which ride in the websocket URL and land in ALB/proxy logs)
      // don't share AUTH_SECRET; a session-key leak then can't forge them.
      COLLAB_JWT_SECRET: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'CollabJwtSecret', props.collabJwtSecretArn),
        'COLLAB_JWT_SECRET'
      ),
      // Guardrail violation-log hash secret (#727 / 2026-07-06 chat outage):
      // enables real per-session HMAC pseudonymization in violation logs.
      // The app degrades to a 'redacted' placeholder if this is ever missing —
      // it must never take chat down again.
      GUARDRAIL_HASH_SECRET: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'GuardrailHashSecret', props.guardrailHashSecretArn),
        'GUARDRAIL_HASH_SECRET'
      ),
      // Dedicated oidc-provider cookie key. This is intentionally separate
      // from AUTH_SECRET and is required by production readiness checks.
      OIDC_COOKIE_SECRET: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'OidcCookieSecret', props.oidcCookieSecretArn),
        'OIDC_COOKIE_SECRET'
      ),
      // Issue #603: Database credentials for postgres.js driver
      // The RDS secret contains a JSON object with: username, password, host, port, dbname
      DB_USER: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'DbSecret', props.rdsSecretArn),
        'username'
      ),
      DB_PASSWORD: ecs.Secret.fromSecretsManager(
        secretsmanager.Secret.fromSecretCompleteArn(this, 'DbSecretPassword', props.rdsSecretArn),
        'password'
      ),
      // Agent Workspace OAuth secrets (#912) are NOT injected as task
      // secrets. Injecting jsonField-resolved secrets gates task start on
      // the Secrets Manager payload being valid JSON with specific fields
      // — if IT hasn't yet populated the GCP OAuth client credentials (the
      // default state on first deploy), every task fails to start and ECS
      // hits the deployment circuit breaker.
      //
      // Instead, the app code in lib/agent-workspace/secrets-manager.ts
      // reads these at request time (low-traffic paths: consent-link API
      // and OAuth callback only). If the secret is unset or still holds a
      // PLACEHOLDER value, the app surfaces a clean "not configured" error
      // to the operator instead of crash-looping the entire ECS service.
      //
      // IAM read access to psd-agent/${environment}/* is granted above on
      // the task role. The IDs are exposed via env vars (see envVars
      // block — GOOGLE_WORKSPACE_OAUTH_SECRET_ID and
      // AGENT_INTERNAL_API_KEY_SECRET_ID).

    };
  }

  private createService(
    props: EcsServiceConstructProps,
    taskDefinition: ecs.FargateTaskDefinition,
    container: ecs.ContainerDefinition,
    albSecurityGroup: ec2.SecurityGroup,
  ): ecs.FargateService {
    const { vpc, environment } = props;
    // ============================================================================
    // ECS Service with Auto Scaling
    // ============================================================================
    const ecsSecurityGroup = new ec2.SecurityGroup(this, 'EcsSecurityGroup', {
      vpc,
      description: 'Security group for ECS tasks',
      allowAllOutbound: true,
    });

    // Allow traffic from ALB
    ecsSecurityGroup.addIngressRule(
      albSecurityGroup,
      ec2.Port.tcp(3000),
      'Allow traffic from ALB'
    );

    // ============================================================================
    // Atrium collaboration Redis cache (#1051)
    // ============================================================================
    // The Atrium collab server (lib/content/collab/collab-server.ts) only enables
    // Redis fan-out when REDIS_HOST is set, which is what lets Yjs document updates
    // fan out across multiple ECS tasks. The cache is created here (after
    // ecsSecurityGroup exists) so its ingress can be scoped to the ECS service only,
    // then REDIS_HOST/REDIS_PORT/REDIS_TLS are injected into the container.
    // REDIS_TLS=1 matches the transitEncryptionEnabled flag on the cluster.
    const redisCache = new RedisCache(this, 'AtriumRedis', {
      vpc,
      environment,
      ingressSecurityGroup: ecsSecurityGroup,
    });
    container.addEnvironment('REDIS_HOST', redisCache.endpointAddress);
    container.addEnvironment('REDIS_PORT', redisCache.endpointPort);
    container.addEnvironment('REDIS_TLS', '1');
    // REDIS_PASSWORD is the ElastiCache AUTH token, injected from Secrets Manager.
    // Required: without it the cache accepts unauthenticated VPC connections.
    container.addSecret(
      'REDIS_PASSWORD',
      ecs.Secret.fromSecretsManager(redisCache.authSecret)
    );

    const service = new ecs.FargateService(this, 'Service', {
      cluster: this.cluster,
      taskDefinition,
      serviceName: `aistudio-${environment}`,
      desiredCount: props.initialDesiredCount ?? 1,
      minHealthyPercent: environment === 'prod' ? 100 : 0,
      maxHealthyPercent: 200,
      securityGroups: [ecsSecurityGroup],
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC }, // Public subnets for internet access (Cognito auth requires internet)
      assignPublicIp: true, // CRITICAL: Tasks need public IPs to reach internet via internet gateway
      capacityProviderStrategies: this.createCapacityProviderStrategy(environment, props),
      circuitBreaker: {
        rollback: true, // Safe with fromAsset - image exists before service creation
      },
      enableExecuteCommand: true, // For debugging
    });

    // Remove DesiredCount from CloudFormation template to prevent resets on deployment
    // This allows auto-scaling and manual scaling to manage task count independently
    // AWS Best Practice: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/aws-resource-ecs-service.html
    //
    // When DesiredCount is omitted from CloudFormation (as of Nov 2020):
    // - Initial deployment: Uses value from initialDesiredCount parameter
    // - Subsequent deployments: Preserves current desired count (from auto-scaling or manual changes)
    // - No manual intervention required
    const cfnService = service.node.defaultChild as ecs.CfnService;
    cfnService.addPropertyDeletionOverride('DesiredCount');

    return service;
  }

  private createTrafficRouting(
    props: EcsServiceConstructProps,
  ): elbv2.ApplicationTargetGroup {
    const { vpc } = props;
    // ============================================================================
    // Target Group and Listener
    // ============================================================================
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      vpc,
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        path: '/api/healthz', // Use lightweight endpoint for ALB health checks
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
        healthyHttpCodes: '200',
      },
      deregistrationDelay: cdk.Duration.seconds(30),
      targets: [this.service],
    });

    // HTTP Listener - only create if explicitly requested
    // For production, parent stack should configure HTTPS and HTTP->HTTPS redirect
    if (props.createHttpListener !== false) {
      this.loadBalancer.addListener('HttpListener', {
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        defaultTargetGroups: [targetGroup],
      });
    }

    return targetGroup;
  }

  private configureAutoScaling(props: EcsServiceConstructProps): void {
    const { environment } = props;
    // ============================================================================
    // Auto Scaling
    // ============================================================================
    const scaling = this.service.autoScaleTaskCount({
      minCapacity: 1, // Safe with fromAsset - image exists before service creation
      maxCapacity: environment === 'prod' ? 10 : 3,
    });

    scaling.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 70,
      scaleInCooldown: cdk.Duration.seconds(300), // 5 minutes
      scaleOutCooldown: cdk.Duration.seconds(60), // 1 minute
    });

    scaling.scaleOnMemoryUtilization('MemoryScaling', {
      targetUtilizationPercent: 80,
      scaleInCooldown: cdk.Duration.seconds(300),
      scaleOutCooldown: cdk.Duration.seconds(60),
    });

    // Scheduled scaling for production (optional, controlled by prop)
    if (props.enableScheduledScaling && environment === 'prod') {
      this.addScheduledScaling(scaling);
    }
  }

  private configureOutputs(
    environment: EcsServiceConstructProps['environment'],
    albSecurityGroup: ec2.SecurityGroup,
  ): void {
    // ============================================================================
    // Outputs and SSM Parameters
    // ============================================================================
    new ssm.StringParameter(this, 'LoadBalancerDnsParam', {
      parameterName: `/aistudio/${environment}/alb-dns-name`,
      stringValue: this.loadBalancer.loadBalancerDnsName,
      description: 'ALB DNS name for ECS service',
    });

    new ssm.StringParameter(this, 'EcrRepositoryUriParam', {
      parameterName: `/aistudio/${environment}/ecr-repository-uri`,
      stringValue: this.repository.repositoryUri,
      description: 'ECR repository URI for container images',
    });

    new ssm.StringParameter(this, 'EcsClusterNameParam', {
      parameterName: `/aistudio/${environment}/ecs-cluster-name`,
      stringValue: this.cluster.clusterName,
      description: 'ECS cluster name',
    });

    new ssm.StringParameter(this, 'EcsServiceNameParam', {
      parameterName: `/aistudio/${environment}/ecs-service-name`,
      stringValue: this.service.serviceName,
      description: 'ECS service name',
    });

    new ssm.StringParameter(this, 'AlbSecurityGroupIdParam', {
      parameterName: `/aistudio/${environment}/alb-security-group-id`,
      stringValue: albSecurityGroup.securityGroupId,
      description: 'ALB security group ID for Lambda ingress rules',
    });

    // CloudFormation Outputs with unique export names
    new cdk.CfnOutput(this, 'LoadBalancerDnsName', {
      value: this.loadBalancer.loadBalancerDnsName,
      description: 'ALB DNS name',
      exportName: `${environment}-ecs-AlbDnsName`,
    });

    new cdk.CfnOutput(this, 'EcrRepositoryUri', {
      value: this.repository.repositoryUri,
      description: 'ECR Repository URI',
      exportName: `${environment}-ecs-EcrRepositoryUri`,
    });

    new cdk.CfnOutput(this, 'EcsClusterName', {
      value: this.cluster.clusterName,
      description: 'ECS Cluster Name',
      exportName: `${environment}-ecs-EcsClusterName`,
    });

    new cdk.CfnOutput(this, 'EcsServiceName', {
      value: this.service.serviceName,
      description: 'ECS Service Name',
      exportName: `${environment}-ecs-EcsServiceName`,
    });

    new cdk.CfnOutput(this, 'TaskRoleArn', {
      value: this.taskRole.roleArn,
      description: 'ECS Task Role ARN',
      exportName: `${environment}-ecs-EcsTaskRoleArn`,
    });
  }

  /**
   * Create optimized capacity provider strategy based on environment and configuration
   */
  private createCapacityProviderStrategy(
    environment: string,
    props: EcsServiceConstructProps
  ): ecs.CapacityProviderStrategy[] {
    // If Fargate Spot not enabled, use on-demand only
    if (!props.enableFargateSpot) {
      return [
        {
          capacityProvider: 'FARGATE',
          base: 1,
          weight: 1,
        },
      ];
    }

    // Determine spot ratio (default: 100 for dev, 50 for prod)
    const spotRatio = props.spotRatio ?? (environment === 'prod' ? 50 : 100);

    if (environment === 'prod') {
      // Production: Mixed strategy for reliability
      // Base capacity on-demand, burst capacity on Spot
      return [
        {
          capacityProvider: 'FARGATE',
          base: 2, // Always keep 2 tasks on-demand for stability
          weight: 100 - spotRatio,
        },
        {
          capacityProvider: 'FARGATE_SPOT',
          weight: spotRatio,
        },
      ];
    } else {
      // Dev/Staging: Mixed strategy with Spot preference but on-demand fallback
      // Changed from 100% Spot to 70/30 mix for availability resilience
      return [
        {
          capacityProvider: 'FARGATE',
          base: 1, // Always keep 1 task on-demand for availability
          weight: 30,
        },
        {
          capacityProvider: 'FARGATE_SPOT',
          weight: 70, // Prefer Spot for cost savings
        },
      ];
    }
  }

  /**
   * Add scheduled scaling for predictable traffic patterns (prod only).
   * The schedule table and its rationale live in PROD_SCALING_SCHEDULES.
   */
  private addScheduledScaling(scaling: ecs.ScalableTaskCount): void {
    for (const s of PROD_SCALING_SCHEDULES) {
      scaling.scaleOnSchedule(s.id, {
        schedule: autoscaling.Schedule.cron({
          hour: s.hour,
          minute: s.minute,
          weekDay: s.weekDay,
        }),
        timeZone: PROD_SCALING_TIME_ZONE,
        minCapacity: s.minCapacity,
        maxCapacity: s.maxCapacity,
      });
    }
  }

  /**
   * Create CloudWatch dashboard for monitoring the ECS service
   * Includes streaming performance metrics and ALB health monitoring
   */
  /**
   * Create CloudWatch alarms for ECS service monitoring
   */
  public createAlarms(props: {
    environment: string;
    alarmTopic?: cloudwatch_actions.SnsAction;
  }): cloudwatch.Alarm[] {
    const alarms: cloudwatch.Alarm[] = [];

    // High error rate alarm
    const errorRateAlarm = new cloudwatch.Alarm(this, 'HighErrorRate', {
      alarmName: `${props.environment}-ecs-high-error-rate`,
      alarmDescription: 'ECS 5XX error rate exceeds threshold',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApplicationELB',
        metricName: 'HTTPCode_Target_5XX_Count',
        dimensionsMap: {
          LoadBalancer: this.loadBalancer.loadBalancerFullName,
        },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 10,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarms.push(errorRateAlarm);

    // Unhealthy target alarm
    const unhealthyTargetAlarm = new cloudwatch.Alarm(this, 'UnhealthyTargets', {
      alarmName: `${props.environment}-ecs-unhealthy-targets`,
      alarmDescription: 'ECS has unhealthy targets',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ApplicationELB',
        metricName: 'UnHealthyHostCount',
        dimensionsMap: {
          TargetGroup: this.targetGroup.targetGroupFullName,
          LoadBalancer: this.loadBalancer.loadBalancerFullName,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarms.push(unhealthyTargetAlarm);

    // High CPU alarm
    const highCpuAlarm = new cloudwatch.Alarm(this, 'HighCPU', {
      alarmName: `${props.environment}-ecs-high-cpu`,
      alarmDescription: 'ECS CPU utilization exceeds 80%',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ECS',
        metricName: 'CPUUtilization',
        dimensionsMap: {
          ServiceName: this.service.serviceName,
          ClusterName: this.cluster.clusterName,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 80,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarms.push(highCpuAlarm);

    // High memory alarm
    const highMemoryAlarm = new cloudwatch.Alarm(this, 'HighMemory', {
      alarmName: `${props.environment}-ecs-high-memory`,
      alarmDescription: 'ECS memory utilization exceeds 85%',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ECS',
        metricName: 'MemoryUtilization',
        dimensionsMap: {
          ServiceName: this.service.serviceName,
          ClusterName: this.cluster.clusterName,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 85,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarms.push(highMemoryAlarm);

    // No running tasks alarm
    const noTasksAlarm = new cloudwatch.Alarm(this, 'NoRunningTasks', {
      alarmName: `${props.environment}-ecs-no-running-tasks`,
      alarmDescription: 'ECS service has no running tasks',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/ECS',
        metricName: 'RunningTaskCount',
        dimensionsMap: {
          ServiceName: this.service.serviceName,
          ClusterName: this.cluster.clusterName,
        },
        statistic: 'Average',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    alarms.push(noTasksAlarm);

    // Add alarm actions if SNS topic provided
    if (props.alarmTopic) {
      const topic = props.alarmTopic;
      for (const alarm of alarms) alarm.addAlarmAction(topic);
    }

    return alarms;
  }
}
