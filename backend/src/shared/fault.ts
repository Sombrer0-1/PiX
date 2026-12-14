import type { ErrorCode } from "./protocol.js";

export class OperationFault extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "OperationFault";
    this.code = code;
    this.retryable = retryable;
  }
}
