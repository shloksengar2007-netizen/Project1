"""OpenAI-style error responses. Never leaks secrets or stack traces."""
import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger("gateway")


class GatewayError(Exception):
    def __init__(
        self,
        message: str,
        *,
        status_code: int = 500,
        error_type: str = "server_error",
        code: str | None = None,
        param: str | None = None,
    ):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.error_type = error_type
        self.code = code
        self.param = param

    def to_body(self) -> dict:
        return {
            "error": {
                "message": self.message,
                "type": self.error_type,
                "param": self.param,
                "code": self.code,
            }
        }


async def _gateway_error_handler(request: Request, exc: GatewayError):
    return JSONResponse(status_code=exc.status_code, content=exc.to_body())


async def _validation_error_handler(request: Request, exc: RequestValidationError):
    errors = exc.errors()
    first = errors[0] if errors else {}
    loc = [str(p) for p in first.get("loc", ()) if p != "body"]
    param = ".".join(loc) or None
    detail = first.get("msg", "Invalid request body.")
    message = f"Invalid request: {detail}" + (f" (at '{param}')" if param else "")
    err = GatewayError(
        message,
        status_code=400,
        error_type="invalid_request_error",
        code="invalid_request_body",
        param=param,
    )
    return JSONResponse(status_code=400, content=err.to_body())


async def _http_exception_handler(request: Request, exc: StarletteHTTPException):
    code = {404: "not_found", 405: "method_not_allowed"}.get(exc.status_code, "http_error")
    err = GatewayError(
        str(exc.detail),
        status_code=exc.status_code,
        error_type="invalid_request_error",
        code=code,
    )
    return JSONResponse(status_code=exc.status_code, content=err.to_body())


async def _unhandled_error_handler(request: Request, exc: Exception):
    # Full details go to server logs only, never to the client.
    logger.error("Unhandled error: %s", type(exc).__name__, exc_info=exc)
    err = GatewayError(
        "The server had an error while processing your request.",
        status_code=500,
        error_type="server_error",
        code="internal_error",
    )
    return JSONResponse(status_code=500, content=err.to_body())


def register_exception_handlers(app: FastAPI) -> None:
    app.add_exception_handler(GatewayError, _gateway_error_handler)
    app.add_exception_handler(RequestValidationError, _validation_error_handler)
    app.add_exception_handler(StarletteHTTPException, _http_exception_handler)
    app.add_exception_handler(Exception, _unhandled_error_handler)
