import { Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Chain, DefinitionBody, JsonPath, LogLevel,
  StateMachine, StateMachineType, TaskInput,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { ConfluenceWorkflowStackProps, PipelineKind } from "../types";
import { buildSyncCheckChain, createScheduledWorkflow } from "../pipelines/workflow-factory";

export class ConfluenceIndexingWorkflow extends Stack {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: ConfluenceWorkflowStackProps) {
    super(scope, id, props);

    const infra = props.infrastructureStack;
    const lambdas = props.lambdaStack;
    const bucket = infra.getBucket(PipelineKind.CONFLUENCE);
    const dataSourceId = infra.getDataSourceId(PipelineKind.CONFLUENCE);

    const role = new Role(this, "StateMachineRole", {
      assumedBy: new ServicePrincipal("states.amazonaws.com"),
    });

    [lambdas.confluenceCrawlerLambda!, lambdas.syncTriggerLambda].forEach((fn) =>
      role.addToPolicy(new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [fn.functionArn],
      })),
    );

    const crawlSpaces = new LambdaInvoke(this, "CrawlConfluenceSpaces", {
      lambdaFunction: lambdas.confluenceCrawlerLambda!,
      outputPath: "$.Payload",
      payload: TaskInput.fromObject({
        spaceKeys: JsonPath.stringAt("$.spaceKeys"),
        bucketName: JsonPath.stringAt("$.bucketName"),
        dateFilter: JsonPath.stringAt("$.dateFilter"),
      }),
    });

    const syncChain = buildSyncCheckChain(this, id, {
      syncTriggerLambda: lambdas.syncTriggerLambda,
      knowledgeBaseId: infra.knowledgeBaseId,
      dataSourceId,
    });

    const definition = Chain.start(crawlSpaces).next(syncChain);

    this.stateMachine = new StateMachine(this, "StateMachine", {
      stateMachineName: `${id}-confluence-indexing`,
      definitionBody: DefinitionBody.fromChainable(definition),
      role,
      stateMachineType: StateMachineType.STANDARD,
      logs: { destination: infra.logGroup, level: LogLevel.ALL },
      tracingEnabled: true,
    });

    createScheduledWorkflow({
      scope: this,
      id,
      stateMachine: this.stateMachine,
      scheduleExpression: props.config.scheduleExpression ?? "cron(0 23 * * ? *)",
      disabled: !!props.disableIndexing,
      inputPayload: {
        spaceKeys: props.config.spaceKeys,
        bucketName: bucket.bucketName,
        dateFilter: props.config.dateFilter ?? "2025-01-01",
      },
      logGroup: infra.logGroup,
    });

    this.addDependency(props.infrastructureStack);
    this.addDependency(props.lambdaStack);
  }
}
