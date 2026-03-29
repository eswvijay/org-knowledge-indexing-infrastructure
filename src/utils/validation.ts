import { VALIDATION } from "../constants";
import { PipelineKind } from "../types";

export class ValidationError extends Error {
  constructor(message: string, public readonly field?: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function assertValid(condition: boolean, message: string, field?: string): asserts condition {
  if (!condition) throw new ValidationError(message, field);
}

export const validateId = (id: string): boolean =>
  typeof id === "string" &&
  id.length >= VALIDATION.MIN_ID_LENGTH &&
  id.length <= VALIDATION.MAX_ID_LENGTH &&
  VALIDATION.ID_PATTERN.test(id);

export const validateAtLeastOnePipeline = (pipelines: Set<PipelineKind>): boolean =>
  pipelines.size > 0;
