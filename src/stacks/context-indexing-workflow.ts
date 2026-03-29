import { Stack } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Chain, DefinitionBody, JsonPath, LogLevel,
  StateMachine, StateMachineType, TaskInput,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { ContextWorkflowStackProps, PipelineKind } from "../types";
import { buildSyncCheckChain, createScheduledWorkflow } from "../pipelines/workflow-factory";

export class ContextIndexingWorkflow extends Stack {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: ContextWorkflowStackProps) {
    super(scope, id, props);

    const infra = props.infrastructureStack;
    const lambdas = props.lambdaStack;
    const bucket = infra.getBucket(PipelineKind.CONTEXT);
    const dataSourceId = infra.getDataSourceId(PipelineKind.CONTEXT);

    const role = new Role(this, "StateMachineRole", {
      assumedBy: new ServicePrincipal("states.amazonaws.com"),
    });

    [lambdas.repositoryProcessorLambda!, lambdas.syncTriggerLambda].forEach((fn) =>
      role.addToPolicy(new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [fn.functionArn],
      })),
    );

    const processContext = new LambdaInvoke(this, "ProcessContextRepo", {
      lambdaFunction: lambdas.repositoryProcessorLambda!,
      outputPath: "$.Payload",
      payload: TaskInput.fromObject({
        package: JsonPath.stringAt("$.package"),
        bucketName: JsonPath.stringAt("$.bucketName"),
        path: JsonPath.stringAt("$.path"),
        generateRepomix: JsonPath.stringAt("$.generateRepomix"),
      }),
    });

    const syncChain = buildSyncCheckChain(this, id, {
      syncTriggerLambda: lambdas.syncTriggerLambda,
      knowledgeBaseId: infra.knowledgeBaseId,
      dataSourceId,
    });

    const definition = Chain.start(processContext).next(syncChain);

    this.stateMachine = new StateMachine(this, "StateMachine", {
      stateMachineName: `${id}-context-indexing`,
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
      scheduleExpression: props.config.scheduleExpression ?? "cron(0 1 * * ? *)",
      disabled: !!props.disableIndexing,
      inputPayload: {
        package: props.config.repositoryName,
        bucketName: bucket.bucketName,
        path: props.config.path ?? "",
        generateRepomix: false,
      },
      logGroup: infra.logGroup,
    });

    this.addDependency(props.infrastructureStack);
    this.addDependency(props.lambdaStack);
  }
}
