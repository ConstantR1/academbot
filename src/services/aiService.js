// src/services/aiService.js
import fetch from 'node-fetch';
import { logger } from '../logger.js';

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';

export async function getAIResponse(message, userId) {
    try {
        const response = await fetch(`${AI_SERVICE_URL}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, user_id: userId.toString() }),
        });
        if (!response.ok) {
            const errorText = await response.text();
            throw new Error(`AI service error ${response.status}: ${errorText}`);
        }
        const data = await response.json();
        return data.reply || 'Извините, нейросеть не вернула ответ.';
    } catch (err) {
        logger.error('Ошибка в getAIResponse:', err.message);
        return '❌ Извините, нейросеть временно недоступна. Попробуйте позже.';
    }
}