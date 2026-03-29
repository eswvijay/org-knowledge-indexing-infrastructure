import { CfnDataSource } from "aws-cdk-lib/aws-bedrock";
import { ChunkingSpec } from "../types";
import { DEFAULT_CHUNKING } from "../constants";
import { PipelineKind } from "../types";

export const toChunkingConfig = (
  kind: PipelineKind,
  override?: ChunkingSpec,
): CfnDataSource.ChunkingConfigurationProperty => {
  const spec = override ?? DEFAULT_CHUNKING[kind];

  return {
    chunkingStrategy: spec.strategy,
    fixedSizeChunkingConfiguration: {
      maxTokens: spec.maxTokens,
      overlapPercentage: spec.overlapPercentage,
    },
  };
};
