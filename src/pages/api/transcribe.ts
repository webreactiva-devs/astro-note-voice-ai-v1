import type { APIRoute } from 'astro';
import { authenticateRequest, createUnauthorizedResponse, createBadRequestResponse, createServerErrorResponse, createRateLimitResponse } from '@/lib/middleware';
import { validateAudioFile } from '@/lib/validation';
import { withRateLimit, RATE_LIMITS } from '@/lib/rate-limiter';
import { getConfig } from '@/lib/config';
import { logger, logAPIRequest, logAPIResponse } from '@/lib/logger';

export const POST: APIRoute = async ({ request }) => {
  const config = getConfig();
  const startTime = Date.now();

  try {
    // Authenticate request
    const user = await authenticateRequest(request);

    logAPIRequest('POST', '/api/transcribe', user.id);
    
    // Apply rate limiting
    const rateLimitResult = withRateLimit(user.id, 'transcription', RATE_LIMITS.transcription);
    if (!rateLimitResult.allowed) {
      return new Response(
        JSON.stringify({ error: 'Too many transcription requests. Please wait before trying again.' }),
        { 
          status: 429, 
          headers: { 
            'Content-Type': 'application/json',
            ...rateLimitResult.headers
          } 
        }
      );
    }

    // Validate content type
    const contentType = request.headers.get('content-type');
    if (!contentType?.includes('multipart/form-data')) {
      return createBadRequestResponse('Content-Type must be multipart/form-data');
    }

    // Get FormData
    const formData = await request.formData();
    const audioFile = formData.get('audio') as File;

    if (!audioFile) {
      return createBadRequestResponse('No audio file found');
    }

    // Validate audio file
    const validation = validateAudioFile(audioFile);
    if (!validation.isValid) {
      return createBadRequestResponse(validation.error!);
    }

    // Preparar FormData para Groq
    const groqFormData = new FormData();
    groqFormData.append('file', audioFile);
    groqFormData.append('model', 'whisper-large-v3');
    groqFormData.append('language', 'es');
    groqFormData.append('response_format', 'json');

    // Configurar timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 segundos

    try {
      // Llamar a la API de Groq
      const groqResponse = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${config.GROQ_API_KEY}`,
        },
        body: groqFormData,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!groqResponse.ok) {
        const errorText = await groqResponse.text();

        logger.error('Groq API transcription error', {
          status: groqResponse.status,
          userId: user.id,
          errorPreview: errorText.substring(0, 200),
        });

        logAPIResponse('POST', '/api/transcribe', 502, Date.now() - startTime);

        return new Response(
          JSON.stringify({
            error: 'Error en la transcripción',
            details: groqResponse.status === 429 ? 'Límite de rate excedido' : 'Error del servicio'
          }),
          { status: 502, headers: { 'Content-Type': 'application/json' } }
        );
      }

      const transcriptionResult = await groqResponse.json();

      // Verificar que hay texto en la transcripción
      if (!transcriptionResult.text || transcriptionResult.text.trim() === '') {
        logger.warn('Empty transcription result', { userId: user.id });
        logAPIResponse('POST', '/api/transcribe', 422, Date.now() - startTime);

        return new Response(
          JSON.stringify({ error: 'No se pudo transcribir el audio' }),
          { status: 422, headers: { 'Content-Type': 'application/json' } }
        );
      }

      logger.info('Transcription successful', {
        userId: user.id,
        textLength: transcriptionResult.text.length,
        duration: Date.now() - startTime,
      });

      logAPIResponse('POST', '/api/transcribe', 200, Date.now() - startTime);

      return new Response(
        JSON.stringify({
          transcription: transcriptionResult.text.trim(),
          success: true
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            ...rateLimitResult.headers
          }
        }
      );

    } catch (fetchError) {
      clearTimeout(timeoutId);

      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        logger.warn('Transcription timeout', { userId: user.id });
        logAPIResponse('POST', '/api/transcribe', 408, Date.now() - startTime);

        return new Response(
          JSON.stringify({ error: 'Timeout: La transcripción tardó demasiado' }),
          { status: 408, headers: { 'Content-Type': 'application/json' } }
        );
      }

      logger.error('Groq API fetch error', fetchError);
      logAPIResponse('POST', '/api/transcribe', 503, Date.now() - startTime);

      return new Response(
        JSON.stringify({ error: 'Error de conexión con el servicio de transcripción' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    }

  } catch (error) {
    logger.error('Transcribe API error', error);
    logAPIResponse('POST', '/api/transcribe', 500, Date.now() - startTime);

    // Handle authentication errors
    if (error instanceof Error && error.message === 'Unauthorized') {
      return createUnauthorizedResponse();
    }

    return createServerErrorResponse('Error interno del servidor');
  }
};