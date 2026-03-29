import { Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Chain, DefinitionBody, JsonPath, LogLevel, Map as SfnMap,
  StateMachine, StateMachineType, Succeed, TaskInput,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { CodeWorkflowStackProps, PipelineKind } from "../types";
import { buildSyncCheckChain, createScheduledWorkflow } from "../pipelines/workflow-factory";

export class CodeIndexingWorkflow extends Stack {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: CodeWorkflowStackProps) {
    super(scope, id, props);

    const infra = props.infrastructureStack;
    const lambdas = props.lambdaStack;
    const bucket = infra.getBucket(PipelineKind.CODE);
    const dataSourceId = infra.getDataSourceId(PipelineKind.CODE);

    const role = new Role(this, "StateMachineRole", {
      assumedBy: new ServicePrincipal("states.amazonaws.com"),
    });

    [lambdas.pipelineProcessorLambda!, lambdas.repositoryProcessorLambda!, lambdas.syncTriggerLambda]
      .forEach((fn) =>
        role.addToPolicy(new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["lambda:InvokeFunction"],
          resources: [fn.functionArn],
        })),
      );

    const extractPackages = new LambdaInvoke(this, "ExtractPackages", {
      lambdaFunction: lambdas.pipelineProcessorLambda!,
      outputPath: "$.Payload",
    });

    const processPackage = new LambdaInvoke(this, "ProcessPackage", {
      lambdaFunction: lambdas.repositoryProcessorLambda!,
      outputPath: "$.Payload",
      payload: TaskInput.fromObject({
        package: JsonPath.stringAt("$"),
        bucketName: JsonPath.stringAt("$$.Execution.Input.bucketName"),
      }),
    });

    const packageSuccess = new Succeed(this, "PackageOk");
    processPackage.addCatch(packageSuccess);

    const processAll = new SfnMap(this, "ProcessAllPackages", {
      maxConcurrency: 1,
      itemsPath: "$.packages",
      resultPath: JsonPath.DISCARD,
    });
    processAll.itemProcessor(Chain.start(processPackage).next(packageSuccess));

    const syncChain = buildSyncCheckChain(this, id, {
      syncTriggerLambda: lambdas.syncTriggerLambda,
      knowledgeBaseId: infra.knowledgeBaseId,
      dataSourceId,
    });

    const definition = Chain.start(extractPackages).next(processAll).next(syncChain);

    this.stateMachine = new StateMachine(this, "StateMachine", {
      stateMachineName: `${id}-code-indexing`,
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
      scheduleExpression: props.config.scheduleExpression ?? "cron(0 0 * * ? *)",
      disabled: !!props.disableIndexing,
      inputPayload: {
        bucketName: bucket.bucketName,
        pipelineNames: props.config.ciPipelineNames ?? [],
        packageNames: props.config.repositoryNames ?? [],
      },
      logGroup: infra.logGroup,
    });

    this.addDependency(props.infrastructureStack);
    this.addDependency(props.lambdaStack);
  }
}
