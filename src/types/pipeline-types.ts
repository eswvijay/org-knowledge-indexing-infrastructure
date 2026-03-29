export const PipelineKind = {
  CODE: "code",
  DOCUMENT: "document",
  CONFLUENCE: "confluence",
  CONTEXT: "context",
} as const;

export type PipelineKind = (typeof PipelineKind)[keyof typeof PipelineKind];

export interface ChunkingSpec {
  strategy: "FIXED_SIZE" | "SEMANTIC" | "HIERARCHICAL";
  maxTokens: number;
  overlapPercentage: number;
}

export interface PipelineSchedule {
  expression: string;
  timezone?: string;
  enabled?: boolean;
}

export interface CodePipelineConfig {
  repositoryNames?: string[];
  ciPipelineNames?: string[];
  scheduleExpression?: string;
  chunkingSpec?: ChunkingSpec;
  enableDynamicConfig?: boolean;
}

export interface DocumentPipelineConfig {
  folderIds: string[];
  scheduleExpression?: string;
  chunkingSpec?: ChunkingSpec;
  enableDynamicConfig?: boolean;
}

export interface ConfluencePipelineConfig {
  spaceKeys: string[];
  scheduleExpression?: string;
  chunkingSpec?: ChunkingSpec;
  dateFilter?: string;
}

export interface ContextPipelineConfig {
  repositoryName: string;
  path?: string;
  scheduleExpression?: string;
  chunkingSpec?: ChunkingSpec;
}

export type PipelineConfigMap = {
  [PipelineKind.CODE]?: CodePipelineConfig;
  [PipelineKind.DOCUMENT]?: DocumentPipelineConfig;
  [PipelineKind.CONFLUENCE]?: ConfluencePipelineConfig;
  [PipelineKind.CONTEXT]?: ContextPipelineConfig;
};

export interface PipelineDefinition {
  kind: PipelineKind;
  bucketSuffix: string;
  logPrefix: string;
}

export const PIPELINE_REGISTRY: readonly PipelineDefinition[] = [
  { kind: PipelineKind.CODE, bucketSuffix: "code-source", logPrefix: "code-bucket-logs/" },
  { kind: PipelineKind.DOCUMENT, bucketSuffix: "doc-source", logPrefix: "doc-bucket-logs/" },
  { kind: PipelineKind.CONFLUENCE, bucketSuffix: "confluence-source", logPrefix: "confluence-bucket-logs/" },
  { kind: PipelineKind.CONTEXT, bucketSuffix: "context-source", logPrefix: "context-bucket-logs/" },
] as const;
