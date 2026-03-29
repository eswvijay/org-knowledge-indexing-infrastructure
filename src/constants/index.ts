import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { ChunkingSpec, PipelineKind } from "../types";

export const DEFAULT_REGION = "us-east-1";

export const DEFAULT_EMBEDDING_MODEL = "amazon.titan-embed-text-v2:0";

export const DEFAULT_LOG_RETENTION = RetentionDays.ONE_YEAR;

export const DEFAULT_CHUNKING: Record<PipelineKind, ChunkingSpec> = {
  [PipelineKind.CODE]: { strategy: "FIXED_SIZE", maxTokens: 1500, overlapPercentage: 20 },
  [PipelineKind.DOCUMENT]: { strategy: "FIXED_SIZE", maxTokens: 1500, overlapPercentage: 20 },
  [PipelineKind.CONFLUENCE]: { strategy: "FIXED_SIZE", maxTokens: 1500, overlapPercentage: 20 },
  [PipelineKind.CONTEXT]: { strategy: "FIXED_SIZE", maxTokens: 1500, overlapPercentage: 20 },
};

export const NAMING_LIMITS = {
  S3_BUCKET: 63,
  OPENSEARCH_INDEX: 80,
  OPENSEARCH_COLLECTION: 32,
  IAM_ROLE: 64,
  LAMBDA_FUNCTION: 64,
} as const;

export const VALIDATION = {
  MIN_ID_LENGTH: 1,
  MAX_ID_LENGTH: 32,
  ID_PATTERN: /^[a-zA-Z][a-zA-Z0-9-]*$/,
} as const;

export const EMBEDDING_DIMENSIONS = 1024;

export const VECTOR_FIELD_NAMES = {
  vector: "bedrock-knowledge-base-default-vector",
  text: "AMAZON_BEDROCK_TEXT_CHUNK",
  metadata: "AMAZON_BEDROCK_METADATA",
} as const;
