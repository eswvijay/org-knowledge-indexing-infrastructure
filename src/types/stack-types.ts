import { StackProps } from "aws-cdk-lib";
import { Vpc } from "aws-cdk-lib/aws-ec2";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  PipelineKind,
  ChunkingSpec,
  CodePipelineConfig,
  DocumentPipelineConfig,
  ConfluencePipelineConfig,
  ContextPipelineConfig,
} from "./pipeline-types";
import type { InfrastructureStack } from "../stacks/infrastructure-stack";
import type { SharedLambdaStack } from "../stacks/shared-lambda-stack";

export interface InfrastructureStackProps extends StackProps {
  account: string;
  region?: string;
  description?: string;
  vpc?: Vpc;
  embeddingModelId?: string;
  enableHybridSearch?: boolean;
  disableIndexing?: boolean;
  enabledPipelines: Set<PipelineKind>;
  enableDynamicConfig?: boolean;
  chunkingOverrides?: Partial<Record<PipelineKind, ChunkingSpec>>;
  logRetention?: RetentionDays;
}

export interface SharedLambdaStackProps extends StackProps {
  account: string;
  region?: string;
  infrastructureStack: InfrastructureStack;
}

export interface WorkflowStackProps extends StackProps {
  account: string;
  region?: string;
  infrastructureStack: InfrastructureStack;
  lambdaStack: SharedLambdaStack;
  disableIndexing?: boolean;
}

export interface CodeWorkflowStackProps extends WorkflowStackProps {
  config: CodePipelineConfig;
}

export interface DocumentWorkflowStackProps extends WorkflowStackProps {
  config: DocumentPipelineConfig;
}

export interface ConfluenceWorkflowStackProps extends WorkflowStackProps {
  config: ConfluencePipelineConfig;
}

export interface ContextWorkflowStackProps extends WorkflowStackProps {
  config: ContextPipelineConfig;
}
