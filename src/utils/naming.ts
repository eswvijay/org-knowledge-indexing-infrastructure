import { NAMING_LIMITS } from "../constants";

export const truncate = (str: string, max: number): string =>
  str.length <= max ? str : str.substring(0, max);

export const sanitize = (input: string): string =>
  input.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");

const buildName = (base: string, suffix: string, limit: number): string =>
  truncate(`${sanitize(base)}-${sanitize(suffix)}`, limit);

export const safeBucketName = (base: string, suffix: string): string =>
  buildName(base, suffix, NAMING_LIMITS.S3_BUCKET);

export const safeIndexName = (base: string, suffix: string): string =>
  buildName(base, suffix, NAMING_LIMITS.OPENSEARCH_INDEX);

export const safeCollectionName = (base: string, suffix: string): string =>
  buildName(base, suffix, NAMING_LIMITS.OPENSEARCH_COLLECTION);

export const safeLambdaName = (base: string, suffix: string): string =>
  truncate(
    `${base.replace(/[^a-zA-Z0-9-_]/g, "-")}-${suffix.replace(/[^a-zA-Z0-9-_]/g, "-")}`,
    NAMING_LIMITS.LAMBDA_FUNCTION,
  );
