import { Stack, Duration, RemovalPolicy, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import { Bucket, BlockPublicAccess, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { Role, ServicePrincipal, PolicyStatement, Effect } from "aws-cdk-lib/aws-iam";
import { CfnKnowledgeBase, CfnDataSource } from "aws-cdk-lib/aws-bedrock";
import { Vpc } from "aws-cdk-lib/aws-ec2";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Table, AttributeType, BillingMode, StreamViewType } from "aws-cdk-lib/aws-dynamodb";

import { VectorSearchCollection } from "../constructs/core/opensearch-serverless";
import { PrivateLinkService } from "../constructs/core/private-link-service";
import { PipelineKind, PIPELINE_REGISTRY, PipelineDefinition, InfrastructureStackProps } from "../types";
import { safeIndexName, safeCollectionName, toChunkingConfig } from "../utils";
import { DEFAULT_CHUNKING, DEFAULT_EMBEDDING_MODEL, DEFAULT_LOG_RETENTION, DEFAULT_REGION, EMBEDDING_DIMENSIONS, VECTOR_FIELD_NAMES } from "../constants";

interface PipelineResources {
  bucket: Bucket;
  dataSourceId: string;
}

export class InfrastructureStack extends Stack {
  readonly vpc: Vpc;
  readonly logGroup: LogGroup;
  readonly knowledgeBaseId: string;
  readonly serviceRole: Role;
  configTable?: Table;
  documentSecretArn?: string;
  readonly pipelineResources: Map<PipelineKind, PipelineResources> = new Map();

  constructor(scope: Construct, id: string, props: InfrastructureStackProps) {
    super(scope, id, props);

    this.vpc = props.vpc ?? new Vpc(this, "Vpc", {});
    this.logGroup = new LogGroup(this, "LogGroup", {
      retention: props.logRetention ?? DEFAULT_LOG_RETENTION,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    this.provisionPrivateLinks(id, props);
    const accessLogBucket = this.createAccessLogBucket(id);
    this.serviceRole = this.createServiceRole(id, props);

    const activePipelines = PIPELINE_REGISTRY.filter((p) => props.enabledPipelines.has(p.kind));

    const bucketMap = this.createPipelineBuckets(id, activePipelines, accessLogBucket);

    this.grantBucketAccess(bucketMap);

    this.addServiceRolePolicies(props);

    const vectorSearch = this.createVectorSearch(id, props);

    const knowledgeBase = this.createKnowledgeBase(id, props, vectorSearch);
    this.knowledgeBaseId = knowledgeBase.attrKnowledgeBaseId;

    this.createDataSources(id, knowledgeBase, bucketMap, props);

    this.provisionDocumentSecret(id, props);
    this.provisionConfigTable(id, props);

    new CfnOutput(this, "KnowledgeBaseId", {
      value: knowledgeBase.attrKnowledgeBaseId,
      exportName: `${id}-KB-Id`,
    });
    new CfnOutput(this, "KnowledgeBaseArn", {
      value: knowledgeBase.attrKnowledgeBaseArn,
      exportName: `${id}-KB-Arn`,
    });
  }

  private provisionPrivateLinks(id: string, props: InfrastructureStackProps): void {
    if (props.disableIndexing) return;

    const gitNeeded = props.enabledPipelines.has(PipelineKind.CODE) || props.enabledPipelines.has(PipelineKind.CONTEXT);

    const links: Array<{ condition: boolean; friendlyName: string; serviceName: string; endpoint: string; port?: number }> = [
      {
        condition: gitNeeded,
        friendlyName: "GitServiceAuth",
        serviceName: process.env.GIT_AUTH_VPC_SERVICE ?? "com.amazonaws.vpce.us-east-1.vpce-svc-placeholder-auth",
        endpoint: process.env.GIT_AUTH_ENDPOINT ?? "git-service-auth.internal",
      },
      {
        condition: gitNeeded,
        friendlyName: "GitSSH",
        serviceName: process.env.GIT_SSH_VPC_SERVICE ?? "com.amazonaws.vpce.us-east-1.vpce-svc-placeholder-ssh",
        endpoint: process.env.GIT_SSH_ENDPOINT ?? "git.internal",
        port: 2222,
      },
    ];

    links
      .filter((l) => l.condition)
      .forEach((l) =>
        new PrivateLinkService(this, `${id}-${l.friendlyName}`, {
          vpc: this.vpc,
          friendlyName: l.friendlyName,
          serviceName: l.serviceName,
          endpoint: l.endpoint,
          portOverride: l.port,
        }),
      );
  }

  private createAccessLogBucket(id: string): Bucket {
    return new Bucket(this, "AccessLogsBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [{ id: "ExpireAfter90Days", enabled: true, expiration: Duration.days(90) }],
    });
  }

  private createPipelineBuckets(id: string, pipelines: PipelineDefinition[], accessLogBucket: Bucket): Map<PipelineKind, Bucket> {
    const buckets = new Map<PipelineKind, Bucket>();

    pipelines.forEach((pipeline) => {
      const bucket = new Bucket(this, `${pipeline.kind}-Bucket`, {
        blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
        encryption: BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        removalPolicy: RemovalPolicy.RETAIN,
        versioned: true,
        serverAccessLogsBucket: accessLogBucket,
        serverAccessLogsPrefix: pipeline.logPrefix,
      });
      buckets.set(pipeline.kind, bucket);
    });

    return buckets;
  }

  private createServiceRole(id: string, props: InfrastructureStackProps): Role {
    const role = new Role(this, "BedrockServiceRole", {
      roleName: `${id}BedrockRole`,
      assumedBy: new ServicePrincipal("bedrock.amazonaws.com"),
    });
    return role;
  }

  private grantBucketAccess(buckets: Map<PipelineKind, Bucket>): void {
    buckets.forEach((bucket) => bucket.grantRead(this.serviceRole));
  }

  private addServiceRolePolicies(props: InfrastructureStackProps): void {
    const statements = [
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["aoss:APIAccessAll"],
        resources: [`arn:aws:aoss:*:${props.account}:collection/*`],
      }),
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["bedrock:InvokeModel"],
        resources: ["arn:aws:bedrock:*::foundation-model/*"],
      }),
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["bedrock:Rerank"],
        resources: ["*"],
      }),
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["bedrock:Retrieve"],
        resources: [`arn:aws:bedrock:${props.region ?? DEFAULT_REGION}:${this.account}:knowledge-base/*`],
      }),
    ];

    statements.forEach((s) => this.serviceRole.addToPolicy(s));
  }

  private createVectorSearch(id: string, props: InfrastructureStackProps): VectorSearchCollection {
    return new VectorSearchCollection(this, "VectorSearch", {
      collectionName: safeCollectionName(id, "kb-collection"),
      indexName: safeIndexName(id, "kb-index"),
      embeddingModelId: props.embeddingModelId ?? DEFAULT_EMBEDDING_MODEL,
      account: props.account,
      serviceRole: this.serviceRole,
      enableHybridSearch: props.enableHybridSearch,
    });
  }

  private createKnowledgeBase(id: string, props: InfrastructureStackProps, vectorSearch: VectorSearchCollection): CfnKnowledgeBase {
    const embeddingModel = props.embeddingModelId ?? DEFAULT_EMBEDDING_MODEL;
    const region = props.region ?? DEFAULT_REGION;

    const kb = new CfnKnowledgeBase(this, "KnowledgeBase", {
      name: `${id}-kb`,
      description: props.description,
      roleArn: this.serviceRole.roleArn,
      knowledgeBaseConfiguration: {
        type: "VECTOR",
        vectorKnowledgeBaseConfiguration: {
          embeddingModelArn: `arn:aws:bedrock:${region}::foundation-model/${embeddingModel}`,
          embeddingModelConfiguration: {
            bedrockEmbeddingModelConfiguration: { dimensions: EMBEDDING_DIMENSIONS, embeddingDataType: "FLOAT32" },
          },
        },
      },
      storageConfiguration: {
        type: "OPENSEARCH_SERVERLESS",
        opensearchServerlessConfiguration: {
          collectionArn: vectorSearch.collection.attrArn,
          vectorIndexName: vectorSearch.indexName,
          fieldMapping: VECTOR_FIELD_NAMES,
        },
      },
      tags: { [`${id}-kb`]: "true", "knowledge-indexing": "true" },
    });

    kb.node.addDependency(vectorSearch.indexCreationResource);
    return kb;
  }

  private createDataSources(
    id: string,
    kb: CfnKnowledgeBase,
    buckets: Map<PipelineKind, Bucket>,
    props: InfrastructureStackProps,
  ): void {
    buckets.forEach((bucket, kind) => {
      const chunkingOverride = props.chunkingOverrides?.[kind];
      const ds = new CfnDataSource(this, `${kind}-DataSource`, {
        name: `${id}-${kind}-datasource`,
        knowledgeBaseId: kb.attrKnowledgeBaseId,
        dataSourceConfiguration: {
          type: "S3",
          s3Configuration: { bucketArn: bucket.bucketArn },
        },
        vectorIngestionConfiguration: {
          chunkingConfiguration: toChunkingConfig(kind, chunkingOverride),
        },
      });

      this.pipelineResources.set(kind, {
        bucket,
        dataSourceId: ds.attrDataSourceId,
      });
    });
  }

  private provisionDocumentSecret(id: string, props: InfrastructureStackProps): void {
    if (!props.enabledPipelines.has(PipelineKind.DOCUMENT)) return;

    const secret = new Secret(this, "DocumentApiSecret", {
      secretName: `${id}-document-api-secret`,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.documentSecretArn = secret.secretArn;
  }

  private provisionConfigTable(id: string, props: InfrastructureStackProps): void {
    if (!props.enableDynamicConfig) return;

    this.configTable = new Table(this, "IndexingConfigTable", {
      tableName: `${id}-IndexingConfig`,
      partitionKey: { name: "configType", type: AttributeType.STRING },
      sortKey: { name: "resourceId", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
      stream: StreamViewType.NEW_AND_OLD_IMAGES,
    });

    new CfnOutput(this, "ConfigTableName", {
      value: this.configTable.tableName,
      exportName: `${id}-ConfigTable`,
    });
  }

  getBucket(kind: PipelineKind): Bucket {
    const resources = this.pipelineResources.get(kind);
    if (!resources) throw new Error(`Pipeline ${kind} is not enabled`);
    return resources.bucket;
  }

  getDataSourceId(kind: PipelineKind): string {
    const resources = this.pipelineResources.get(kind);
    if (!resources) throw new Error(`Pipeline ${kind} is not enabled`);
    return resources.dataSourceId;
  }
}
