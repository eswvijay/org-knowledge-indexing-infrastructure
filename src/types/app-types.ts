import { Vpc } from "aws-cdk-lib/aws-ec2";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { StackProps } from "aws-cdk-lib";
import {
  CodePipelineConfig,
  DocumentPipelineConfig,
  ConfluencePipelineConfig,
  ContextPipelineConfig,
} from "./pipeline-types";

export interface KnowledgeBaseBuilderProps {
  readonly id: string;
  readonly account: string;
  readonly region?: string;
  readonly description?: string;
  readonly vpc?: Vpc;
  readonly embeddingModelId?: string;
  readonly enableHybridSearch?: boolean;
  readonly disableIndexing?: boolean;
  readonly logRetention?: RetentionDays;
  readonly codePipeline?: CodePipelineConfig;
  readonly documentPipeline?: DocumentPipelineConfig;
  readonly confluencePipeline?: ConfluencePipelineConfig;
  readonly contextPipeline?: ContextPipelineConfig;
  readonly stackProps?: Partial<StackProps>;
}
