import json
from typing import Any, AsyncIterator

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse

from app.config import get_settings
from app.errors import GatewayError
from app.model_router import ModelRouter, get_model_router
from app.schemas import ChatCompletionRequest, ChatCompletionResponse

router = APIRouter()


async def _sse(stream: AsyncIterator[dict[str, Any]]) -> AsyncIterator[str]:
    try:
        async for chunk in stream:
            yield f"data: {json.dumps(chunk)}\n\n"
    except GatewayError as exc:
        yield f"data: {json.dumps(exc.to_body())}\n\n"
    except Exception:
        err = GatewayError(
            "The server had an error while processing your request.",
            code="internal_error",
        )
        yield f"data: {json.dumps(err.to_body())}\n\n"
    yield "data: [DONE]\n\n"


@router.post(
    "/v1/chat/completions",
    response_model=ChatCompletionResponse,
    response_model_exclude_none=True,
)
async def create_chat_completion(
    request: ChatCompletionRequest,
    model_router: ModelRouter = Depends(get_model_router),
):
    model = request.model or get_settings().default_model
    request = request.model_copy(update={"model": model})

    provider = model_router.resolve(model)

    if request.stream:
        stream = await provider.chat_completion_stream(request)
        return StreamingResponse(_sse(stream), media_type="text/event-stream")
    return await provider.chat_completion(request)
