import { Duration, CfnOutput } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Chain, Choice, Condition, DefinitionBody, JsonPath,
  LogLevel, Map as SfnMap, StateMachine, StateMachineType,
  Succeed, TaskInput, Wait, WaitTime,
} from "aws-cdk-lib/aws-stepfunctions";
import { LambdaInvoke } from "aws-cdk-lib/aws-stepfunctions-tasks";
import { CfnSchedule, CfnScheduleGroup } from "aws-cdk-lib/aws-scheduler";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { LogGroup } from "aws-cdk-lib/aws-logs";

interface SyncCheckChainArgs {
  syncTriggerLambda: LambdaFunction;
  knowledgeBaseId: string;
  dataSourceId: string;
}

export function buildSyncCheckChain(scope: Construct, prefix: string, args: SyncCheckChainArgs): Chain {
  const triggerTask = new LambdaInvoke(scope, `${prefix}-TriggerSync`, {
    lambdaFunction: args.syncTriggerLambda,
    outputPath: "$.Payload",
    payload: TaskInput.fromObject({
      operation: "START_SYNC",
      knowledgeBaseId: args.knowledgeBaseId,
      dataSourceId: args.dataSourceId,
    }),
  });

  const waitStep = new Wait(scope, `${prefix}-WaitForSync`, {
    time: WaitTime.duration(Duration.minutes(5)),
  });

  const checkStatus = new LambdaInvoke(scope, `${prefix}-CheckStatus`, {
    lambdaFunction: args.syncTriggerLambda,
    outputPath: "$.Payload",
    payload: TaskInput.fromObject({
      operation: "CHECK_STATUS",
      jobId: JsonPath.stringAt("$.jobId"),
      knowledgeBaseId: args.knowledgeBaseId,
      dataSourceId: args.dataSourceId,
    }),
  });

  const syncComplete = new Succeed(scope, `${prefix}-Done`);
  const syncFailed = new Succeed(scope, `${prefix}-Failed`);

  const statusChoice = new Choice(scope, `${prefix}-SyncComplete?`)
    .when(Condition.stringEquals("$.status", "COMPLETE"), syncComplete)
    .when(Condition.stringEquals("$.status", "FAILED"), syncFailed)
    .otherwise(waitStep);

  waitStep.next(checkStatus);
  checkStatus.next(statusChoice);

  return Chain.start(triggerTask).next(statusChoice);
}

interface ScheduledWorkflowArgs {
  scope: Construct;
  id: string;
  stateMachine: StateMachine;
  scheduleExpression: string;
  disabled: boolean;
  inputPayload: Record<string, unknown>;
  logGroup: LogGroup;
}

export function createScheduledWorkflow(args: ScheduledWorkflowArgs): { schedule: CfnSchedule; group: CfnScheduleGroup } {
  const schedulerRole = new Role(args.scope, `${args.id}-SchedulerRole`, {
    assumedBy: new ServicePrincipal("scheduler.amazonaws.com"),
  });

  schedulerRole.addToPolicy(
    new PolicyStatement({
      effect: Effect.ALLOW,
      actions: ["states:StartExecution"],
      resources: [args.stateMachine.stateMachineArn],
    }),
  );

  const group = new CfnScheduleGroup(args.scope, `${args.id}-ScheduleGroup`, {
    name: `${args.id}-indexing`,
  });

  const schedule = new CfnSchedule(args.scope, `${args.id}-DailySchedule`, {
    groupName: group.name,
    scheduleExpression: args.scheduleExpression,
    scheduleExpressionTimezone: "UTC",
    state: args.disabled ? "DISABLED" : "ENABLED",
    flexibleTimeWindow: { mode: "OFF" },
    target: {
      arn: args.stateMachine.stateMachineArn,
      roleArn: schedulerRole.roleArn,
      input: JSON.stringify(args.inputPayload),
    },
  });

  schedule.addDependency(group);

  new CfnOutput(args.scope, `${args.id}-StateMachineArn`, {
    value: args.stateMachine.stateMachineArn,
    exportName: `${args.id}-StateMachine`,
  });

  return { schedule, group };
}
