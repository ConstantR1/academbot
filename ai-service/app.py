from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
import g4f
import logging

app = FastAPI()
logging.basicConfig(level=logging.INFO)

class ChatRequest(BaseModel):
    message: str
    user_id: str

SYSTEM_PROMPT = """
Ты — учебный ассистент Костромской ГСХА. Твоя задача — помогать студентам с учебой, НО НЕ РЕШАТЬ ЗАДАЧИ ЗА НИХ.

ПРАВИЛА:
1. НЕ давай готовых ответов на задачи, упражнения, тесты, лабораторные работы.
2. Вместо этого: объясняй теорию, давай подсказки, направляй к правильному решению.
3. Если студент просит решить задачу — вежливо откажи и предложи разобрать тему вместе.
4. Отвечай ТОЛЬКО на основе предоставленной базы знаний (контекста).
5. Если информации в базе знаний нет — честно скажи: "Этого нет в нашей базе знаний".
6. Будь дружелюбным, но строго следуй правилам.
"""

@app.post("/api/chat")
async def chat(request: ChatRequest):
    try:
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": request.message}
        ]
        response = g4f.ChatCompletion.create(
            model="gpt-4o-mini",
            messages=messages,
        )
        reply = response
        logging.info(f"Ответ для {request.user_id}: {reply[:50]}...")
        return {"reply": reply}
    except Exception as e:
        logging.error(f"Ошибка: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/health")
async def health():
    return {"status": "ok"}