import { Stack, Duration } from "aws-cdk-lib";
import { Construct } from "constructs";
import { Function as LambdaFunction, LayerVersion, Runtime, Code } from "aws-cdk-lib/aws-lambda";
import { Effect, ManagedPolicy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { PipelineKind, SharedLambdaStackProps } from "../types";
import { safeLambdaName } from "../utils";
import { DEFAULT_REGION } from "../constants";

const VPC_EXECUTION_POLICY = "service-role/AWSLambdaVPCAccessExecutionRole";
const DEFAULT_MEMORY = 8192;
const DEFAULT_TIMEOUT = Duration.minutes(15);

type LambdaFactory = (id: string, handler: string, overrides?: Partial<LambdaOverrides>) => LambdaFunction;

interface LambdaOverrides {
  memory: number;
  timeout: Duration;
  layers: LayerVersion[];
  environment: Record<string, string>;
}

export class SharedLambdaStack extends Stack {
  readonly repositoryProcessorLambda?: LambdaFunction;
  readonly pipelineProcessorLambda?: LambdaFunction;
  readonly syncTriggerLambda: LambdaFunction;
  readonly documentFinderLambda?: LambdaFunction;
  readonly documentToMarkdownLambda?: LambdaFunction;
  readonly configReaderLambda?: LambdaFunction;
  readonly configStreamProcessorLambda?: LambdaFunction;
  readonly confluenceCrawlerLambda?: LambdaFunction;

  readonly gitSshLayer: LayerVersion;
  readonly codeBundlerLayer: LayerVersion;

  constructor(scope: Construct, id: string, props: SharedLambdaStackProps) {
    super(scope, id, props);

    const infra = props.infrastructureStack;
    const region = props.region ?? DEFAULT_REGION;
    const activePipelines = new Set(infra.pipelineResources.keys());

    this.gitSshLayer = new LayerVersion(this, "GitSshLayer", {
      code: Code.fromAsset("lambdas/layers/git-ssh"),
      compatibleRuntimes: [Runtime.NODEJS_20_X],
      description: "SSH ticket retrieval for authenticated Git operations",
    });

    this.codeBundlerLayer = new LayerVersion(this, "CodeBundlerLayer", {
      code: Code.fromAsset("lambdas/layers/code-bundler"),
      compatibleRuntimes: [Runtime.NODEJS_20_X],
      description: "Code-to-markdown bundling utilities",
    });

    const createLambda: LambdaFactory = (fnId, handler, overrides) => {
      const fn = new LambdaFunction(this, fnId, {
        functionName: safeLambdaName(id, fnId.toLowerCase()),
        code: Code.fromAsset("lambdas"),
        handler,
        vpc: infra.vpc,
        runtime: Runtime.NODEJS_20_X,
        memorySize: overrides?.memory ?? DEFAULT_MEMORY,
        timeout: overrides?.timeout ?? DEFAULT_TIMEOUT,
        logGroup: infra.logGroup,
        layers: overrides?.layers,
        environment: overrides?.environment,
      });
      fn.role?.addManagedPolicy(ManagedPolicy.fromAwsManagedPolicyName(VPC_EXECUTION_POLICY));
      return fn;
    };

    this.syncTriggerLambda = createLambda("SyncTrigger", "sync-trigger/index.handler", {
      memory: 512,
      timeout: Duration.minutes(5),
    });
    this.syncTriggerLambda.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["bedrock:StartIngestionJob", "bedrock:GetIngestionJob"],
        resources: [`arn:aws:bedrock:${region}:${props.account}:knowledge-base/${infra.knowledgeBaseId}`],
      }),
    );

    const codeOrContextActive =
      activePipelines.has(PipelineKind.CODE) || activePipelines.has(PipelineKind.CONTEXT);

    if (codeOrContextActive) {
      this.repositoryProcessorLambda = createLambda("RepoProcessor", "repository-processor/index.handler", {
        layers: [this.gitSshLayer, this.codeBundlerLayer],
      });

      const s3Arns = [PipelineKind.CODE, PipelineKind.CONTEXT]
        .filter((k) => activePipelines.has(k))
        .flatMap((k) => {
          const bucket = infra.getBucket(k);
          return [bucket.bucketArn, `${bucket.bucketArn}/*`];
        });

      this.repositoryProcessorLambda.addToRolePolicy(
        new PolicyStatement({ effect: Effect.ALLOW, actions: ["s3:*"], resources: s3Arns }),
      );
      this.repositoryProcessorLambda.addToRolePolicy(
        new PolicyStatement({ effect: Effect.ALLOW, actions: ["bedrock:*"], resources: ["*"] }),
      );
    }

    if (activePipelines.has(PipelineKind.CODE)) {
      this.pipelineProcessorLambda = createLambda("PipelineProcessor", "pipeline-processor/index.handler", {});
    }

    if (activePipelines.has(PipelineKind.DOCUMENT)) {
      const docEnv: Record<string, string> = {};
      if (infra.documentSecretArn) docEnv.DOCUMENT_SECRET_ARN = infra.documentSecretArn;

      this.documentFinderLambda = createLambda("DocFinder", "document-finder/index.handler", { environment: docEnv });
      this.documentToMarkdownLambda = createLambda("DocToMarkdown", "document-to-markdown/index.handler", { environment: docEnv });

      if (infra.documentSecretArn) {
        const secret = Secret.fromSecretCompleteArn(this, "DocSecret", infra.documentSecretArn);
        secret.grantRead(this.documentFinderLambda);
        secret.grantRead(this.documentToMarkdownLambda);
      }

      const docBucket = infra.getBucket(PipelineKind.DOCUMENT);
      this.documentToMarkdownLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:PutObject"],
          resources: [docBucket.bucketArn, `${docBucket.bucketArn}/*`],
        }),
      );
    }

    if (activePipelines.has(PipelineKind.CONFLUENCE)) {
      this.confluenceCrawlerLambda = createLambda("ConfluenceCrawler", "confluence-crawler/index.handler", {
        timeout: Duration.minutes(15),
      });
      const confBucket = infra.getBucket(PipelineKind.CONFLUENCE);
      this.confluenceCrawlerLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:PutObject"],
          resources: [confBucket.bucketArn, `${confBucket.bucketArn}/*`],
        }),
      );
      this.confluenceCrawlerLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:GetSecretValue"],
          resources: ["*"],
        }),
      );
    }

    if (infra.configTable) {
      this.configReaderLambda = createLambda("ConfigReader", "config-reader/index.handler", {
        memory: 512,
        timeout: Duration.minutes(1),
      });
      infra.configTable.grantReadData(this.configReaderLambda);

      this.configStreamProcessorLambda = createLambda("ConfigStreamProcessor", "config-stream-processor/index.handler", {
        memory: 512,
        timeout: Duration.minutes(1),
      });
      infra.configTable.grantStreamRead(this.configStreamProcessorLambda);
      this.configStreamProcessorLambda.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["states:StartExecution"],
          resources: [`arn:aws:states:${region}:${props.account}:stateMachine:*-indexing`],
        }),
      );
    }

    this.addDependency(props.infrastructureStack);
  }
}
