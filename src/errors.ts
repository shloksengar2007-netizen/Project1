import type { NextFunction, Request, Response } from "express";

export type ErrorType =
  | "invalid_request_error"
  | "api_error"
  | "rate_limit_error"
  | "server_error";

export interface GatewayErrorOptions {
  statusCode?: number;
  errorType?: ErrorType;
  code?: string | null;
  param?: string | null;
  retryable?: boolean;
  headers?: Record<string, string>;
}

export interface OpenAIErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

export class GatewayError extends Error {
  readonly statusCode: number;
  readonly errorType: ErrorType;
  readonly code: string | null;
  readonly param: string | null;
  readonly retryable: boolean;
  readonly headers: Record<string, string>;

  constructor(message: string, options: GatewayErrorOptions = {}) {
    super(message);
    this.name = "GatewayError";
    this.statusCode = options.statusCode ?? 500;
    this.errorType = options.errorType ?? "server_error";
    this.code = options.code ?? null;
    this.param = options.param ?? null;
    this.retryable =
      options.retryable ??
      (this.statusCode >= 500 || this.statusCode === 429 || this.statusCode === 408);
    this.headers = options.headers ?? {};
  }

  toBody(): OpenAIErrorBody {
    return {
      error: {
        message: this.message,
        type: this.errorType,
        param: this.param,
        code: this.code,
      },
    };
  }
}

export function notFoundHandler(req: Request, res: Response): void {
  const err = new GatewayError(`Route '${req.method} ${req.path}' not found.`, {
    statusCode: 404,
    errorType: "invalid_request_error",
    code: "not_found",
  });
  res.status(404).json(err.toBody());
}

export function errorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof GatewayError) {
    for (const [k, v] of Object.entries(err.headers)) {
      res.setHeader(k, v);
    }
    res.status(err.statusCode).json(err.toBody());
    return;
  }

  // Express body-parser JSON syntax error
  if (
    err instanceof SyntaxError &&
    "status" in err &&
    (err as { status?: number }).status === 400
  ) {
    const gatewayErr = new GatewayError("Invalid request: malformed JSON body.", {
      statusCode: 400,
      errorType: "invalid_request_error",
      code: "invalid_request_body",
      retryable: false,
    });
    res.status(400).json(gatewayErr.toBody());
    return;
  }

  // Full details go to server logs only, never to the client.
  console.error("Unhandled error:", err instanceof Error ? err.name : typeof err, err);
  const internalErr = new GatewayError(
    "The server had an error while processing your request.",
    {
      statusCode: 500,
      errorType: "server_error",
      code: "internal_error",
    },
  );
  res.status(500).json(internalErr.toBody());
}
