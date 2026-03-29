import { App } from "aws-cdk-lib";
import { Stack } from "aws-cdk-lib";
import {
  InfrastructureStack,
  SharedLambdaStack,
  CodeIndexingWorkflow,
  DocumentIndexingWorkflow,
  ConfluenceIndexingWorkflow,
  ContextIndexingWorkflow,
} from "./stacks";
import { KnowledgeBaseBuilderProps, PipelineKind } from "./types";
import { validateId, validateAtLeastOnePipeline, assertValid } from "./utils";

type WorkflowStack = CodeIndexingWorkflow | DocumentIndexingWorkflow | ConfluenceIndexingWorkflow | ContextIndexingWorkflow;

export class KnowledgeBaseBuilder {
  readonly stacks: Stack[] = [];
  readonly infrastructureStack: InfrastructureStack;
  readonly lambdaStack: SharedLambdaStack;
  readonly workflows: Map<PipelineKind, WorkflowStack> = new Map();

  constructor(app: App, props: KnowledgeBaseBuilderProps) {
    const enabledPipelines = this.resolveEnabledPipelines(props);

    assertValid(validateId(props.id), `Invalid ID: must match /^[a-zA-Z][a-zA-Z0-9-]*$/ and be 1-32 chars`, "id");
    assertValid(validateAtLeastOnePipeline(enabledPipelines), "At least one pipeline must be enabled", "pipelines");

    const baseStackProps = { ...props.stackProps, env: { account: props.account, region: props.region ?? "us-east-1" } };

    this.infrastructureStack = new InfrastructureStack(app, `${props.id}-Infra`, {
      ...baseStackProps,
      account: props.account,
      region: props.region,
      description: props.description,
      vpc: props.vpc,
      embeddingModelId: props.embeddingModelId,
      enableHybridSearch: props.enableHybridSearch,
      disableIndexing: props.disableIndexing,
      enabledPipelines,
      enableDynamicConfig:
        props.codePipeline?.enableDynamicConfig ||
        props.documentPipeline?.enableDynamicConfig,
      logRetention: props.logRetention,
    });
    this.stacks.push(this.infrastructureStack);

    this.lambdaStack = new SharedLambdaStack(app, `${props.id}-Lambda`, {
      ...baseStackProps,
      account: props.account,
      region: props.region,
      infrastructureStack: this.infrastructureStack,
    });
    this.stacks.push(this.lambdaStack);

    const workflowBase = {
      ...baseStackProps,
      account: props.account,
      region: props.region,
      infrastructureStack: this.infrastructureStack,
      lambdaStack: this.lambdaStack,
      disableIndexing: props.disableIndexing,
    };

    type WorkflowEntry = {
      kind: PipelineKind;
      factory: () => WorkflowStack;
    };

    const workflowDefinitions: WorkflowEntry[] = [
      {
        kind: PipelineKind.CODE,
        factory: () => new CodeIndexingWorkflow(app, `${props.id}-CodeIndexing`, { ...workflowBase, config: props.codePipeline! }),
      },
      {
        kind: PipelineKind.DOCUMENT,
        factory: () => new DocumentIndexingWorkflow(app, `${props.id}-DocIndexing`, { ...workflowBase, config: props.documentPipeline! }),
      },
      {
        kind: PipelineKind.CONFLUENCE,
        factory: () => new ConfluenceIndexingWorkflow(app, `${props.id}-ConfluenceIndexing`, { ...workflowBase, config: props.confluencePipeline! }),
      },
      {
        kind: PipelineKind.CONTEXT,
        factory: () => new ContextIndexingWorkflow(app, `${props.id}-ContextIndexing`, { ...workflowBase, config: props.contextPipeline! }),
      },
    ];

    workflowDefinitions
      .filter((w) => enabledPipelines.has(w.kind))
      .forEach((w) => {
        const stack = w.factory();
        this.workflows.set(w.kind, stack);
        this.stacks.push(stack);
      });
  }

  private resolveEnabledPipelines(props: KnowledgeBaseBuilderProps): Set<PipelineKind> {
    const pipelines = new Set<PipelineKind>();
    const configMap: Array<[unknown, PipelineKind]> = [
      [props.codePipeline, PipelineKind.CODE],
      [props.documentPipeline, PipelineKind.DOCUMENT],
      [props.confluencePipeline, PipelineKind.CONFLUENCE],
      [props.contextPipeline, PipelineKind.CONTEXT],
    ];
    configMap.forEach(([config, kind]) => { if (config) pipelines.add(kind); });
    return pipelines;
  }

  getAllStacks(): Stack[] {
    return [...this.stacks];
  }
}
