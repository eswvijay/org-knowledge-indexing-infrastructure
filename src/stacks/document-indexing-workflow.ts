import { Stack, Duration } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Chain, DefinitionBody, JsonPath, LogLevel, Map as SfnMap,
  StateMachine, StateMachineType, TaskInput, Wait, WaitTime,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { DocumentWorkflowStackProps, PipelineKind } from "../types";
import { buildSyncCheckChain, createScheduledWorkflow } from "../pipelines/workflow-factory";

export class DocumentIndexingWorkflow extends Stack {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: DocumentWorkflowStackProps) {
    super(scope, id, props);

    const infra = props.infrastructureStack;
    const lambdas = props.lambdaStack;
    const bucket = infra.getBucket(PipelineKind.DOCUMENT);
    const dataSourceId = infra.getDataSourceId(PipelineKind.DOCUMENT);

    const role = new Role(this, "StateMachineRole", {
      assumedBy: new ServicePrincipal("states.amazonaws.com"),
    });

    [lambdas.documentFinderLambda!, lambdas.documentToMarkdownLambda!, lambdas.syncTriggerLambda]
      .forEach((fn) =>
        role.addToPolicy(new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["lambda:InvokeFunction"],
          resources: [fn.functionArn],
        })),
      );

    const findDocuments = new LambdaInvoke(this, "FindDocuments", {
      lambdaFunction: lambdas.documentFinderLambda!,
      resultPath: "$.finderResult",
      outputPath: "$",
      payload: TaskInput.fromObject({
        folderIds: JsonPath.stringAt("$.folderIds"),
        secretArn: JsonPath.stringAt("$.secretArn"),
        bucketName: JsonPath.stringAt("$.bucketName"),
      }),
    });

    const convertChunk = new LambdaInvoke(this, "ConvertToMarkdown", {
      lambdaFunction: lambdas.documentToMarkdownLambda!,
      resultPath: "$.markdownResult",
      outputPath: "$",
      payload: TaskInput.fromObject({
        threadIds: JsonPath.stringAt("$.threadIds"),
        secretArn: JsonPath.stringAt("$.secretArn"),
        bucketName: JsonPath.stringAt("$.bucketName"),
      }),
    });

    const waitAfterConversion = new Wait(this, "WaitAfterConversion", {
      time: WaitTime.duration(Duration.hours(1)),
    });

    const processChunks = new SfnMap(this, "ProcessDocumentChunks", {
      itemsPath: "$.finderResult.Payload.threadChunks",
      maxConcurrency: 1,
      itemSelector: {
        "threadIds.$": "$$.Map.Item.Value.threadIds",
        "secretArn.$": "$.secretArn",
        "bucketName.$": "$.bucketName",
      },
    });
    processChunks.itemProcessor(Chain.start(convertChunk).next(waitAfterConversion));

    const waitAfterFind = new Wait(this, "WaitAfterFind", {
      time: WaitTime.duration(Duration.seconds(5)),
    });

    const syncChain = buildSyncCheckChain(this, id, {
      syncTriggerLambda: lambdas.syncTriggerLambda,
      knowledgeBaseId: infra.knowledgeBaseId,
      dataSourceId,
    });

    const definition = Chain.start(findDocuments)
      .next(waitAfterFind)
      .next(processChunks)
      .next(syncChain);

    this.stateMachine = new StateMachine(this, "StateMachine", {
      stateMachineName: `${id}-document-indexing`,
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
      scheduleExpression: props.config.scheduleExpression ?? "cron(0 22 * * ? *)",
      disabled: !!props.disableIndexing,
      inputPayload: {
        secretArn: infra.documentSecretArn ?? "",
        bucketName: bucket.bucketName,
        folderIds: props.config.folderIds,
      },
      logGroup: infra.logGroup,
    });

    this.addDependency(props.infrastructureStack);
    this.addDependency(props.lambdaStack);
  }
}
