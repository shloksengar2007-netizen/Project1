from fastapi import FastAPI

from app.errors import register_exception_handlers
from app.routes.chat import router as chat_router


def create_app() -> FastAPI:
    app = FastAPI(title="LLM Gateway", version="0.1.0")
    register_exception_handlers(app)
    app.include_router(chat_router)

    @app.get("/health")
    async def health():
        return {"status": "ok"}

    return app


app = create_app()
