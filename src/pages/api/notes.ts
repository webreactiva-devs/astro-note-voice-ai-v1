import type { APIRoute } from "astro";
import {
  authenticateRequest,
  createUnauthorizedResponse,
  createBadRequestResponse,
  createServerErrorResponse,
} from "@/lib/middleware";
import { validateNoteContent, sanitizeContent } from "@/lib/validation";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limiter";
import { database } from "@/lib/database";
import { organizeIdeas, generateTitleAndTags } from "@/lib/ai-service";
import { logger, logAPIRequest, logAPIResponse } from "@/lib/logger";

// Utility function to generate unique ID
function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

export const POST: APIRoute = async ({ request }) => {
  const startTime = Date.now();

  try {
    // Authenticate request
    const user = await authenticateRequest(request);

    logAPIRequest('POST', '/api/notes', user.id);

    // Apply rate limiting
    const rateLimitResult = withRateLimit(user.id, "notes", RATE_LIMITS.notes);
    if (!rateLimitResult.allowed) {
      return new Response(
        JSON.stringify({
          error: "Too many requests. Please wait before creating more notes.",
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            ...rateLimitResult.headers,
          },
        }
      );
    }

    const { content, isTranscription = false } = await request.json();

    // Validate content
    const validation = validateNoteContent(content);
    if (!validation.isValid) {
      return createBadRequestResponse(validation.error!);
    }

    // Process content based on whether it's a transcription or direct text
    let processedContent = sanitizeContent(content);
    let organizedContent = null;

    // If it's a transcription, organize the ideas and store both versions
    if (isTranscription) {
      logger.debug("Organizing transcription ideas", { userId: user.id });
      organizedContent = await organizeIdeas(processedContent);
      // For transcriptions, use the organized content for title/tags generation
      processedContent = organizedContent;
    }

    // Generate title and tags from the processed content
    logger.debug("Generating title and tags", { userId: user.id });
    const { title, tags } = await generateTitleAndTags(processedContent);

    // Generate unique ID
    const noteId = generateId();

    // Save note to database with both content and organizedContent
    await database.execute({
      sql: `INSERT INTO notes (id, userId, title, content, organizedContent, tags, createdAt, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      args: [
        noteId,
        user.id,
        title,
        isTranscription ? sanitizeContent(content) : processedContent,
        organizedContent,
        JSON.stringify(tags),
      ],
    });

    logger.info('Note created successfully', {
      userId: user.id,
      noteId,
      isTranscription,
      duration: Date.now() - startTime,
    });

    logAPIResponse('POST', '/api/notes', 201, Date.now() - startTime);

    return new Response(
      JSON.stringify({
        success: true,
        note: {
          id: noteId,
          title,
          content: processedContent,
          tags,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      }),
      {
        status: 201,
        headers: {
          "Content-Type": "application/json",
          ...rateLimitResult.headers,
        },
      }
    );
  } catch (error) {
    logger.error("Notes POST error", error);
    logAPIResponse('POST', '/api/notes', 500, Date.now() - startTime);

    // Handle authentication errors
    if (error instanceof Error && error.message === "Unauthorized") {
      return createUnauthorizedResponse();
    }

    return createServerErrorResponse("Internal server error");
  }
};

export const GET: APIRoute = async ({ request, url }) => {
  const startTime = Date.now();

  try {
    // Authenticate request
    const user = await authenticateRequest(request);

    logAPIRequest('GET', '/api/notes', user.id);

    // Apply rate limiting
    const rateLimitResult = withRateLimit(user.id, "notes", RATE_LIMITS.notes);
    if (!rateLimitResult.allowed) {
      return new Response(
        JSON.stringify({
          error: "Too many requests. Please wait before fetching notes.",
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            ...rateLimitResult.headers,
          },
        }
      );
    }

    // Get query parameters for filtering
    const searchParams = url.searchParams;
    const search = searchParams.get("search") || "";
    const tag = searchParams.get("tag") || "";
    const startDate = searchParams.get("startDate") || "";
    const endDate = searchParams.get("endDate") || "";
    const limit = parseInt(searchParams.get("limit") || "50");
    const offset = parseInt(searchParams.get("offset") || "0");

    // Build query with filters
    let sql = `SELECT id, title, content, organizedContent, tags, createdAt, updatedAt 
               FROM notes 
               WHERE userId = ?`;
    const args: any[] = [user.id];

    // Add search filter
    if (search) {
      sql += ` AND (title LIKE ? OR content LIKE ?)`;
      args.push(`%${search}%`, `%${search}%`);
    }

    // Add tag filter
    if (tag) {
      sql += ` AND tags LIKE ?`;
      args.push(`%"${tag}"%`);
    }

    // Add date filters
    if (startDate) {
      sql += ` AND createdAt >= ?`;
      args.push(startDate);
    }

    if (endDate) {
      sql += ` AND createdAt <= ?`;
      args.push(endDate + " 23:59:59");
    }

    // Add ordering and pagination
    sql += ` ORDER BY createdAt DESC LIMIT ? OFFSET ?`;
    args.push(limit, offset);

    const result = await database.execute({ sql, args });

    // Parse tags from JSON strings
    const notes = result.rows.map((row) => ({
      id: row.id,
      title: row.title,
      content: row.content,
      organizedContent: row.organizedContent,
      tags: JSON.parse((row.tags as string) || "[]"),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));

    // Get total count for pagination
    let countSql = `SELECT COUNT(*) as total FROM notes WHERE userId = ?`;
    const countArgs: any[] = [user.id];

    if (search) {
      countSql += ` AND (title LIKE ? OR content LIKE ?)`;
      countArgs.push(`%${search}%`, `%${search}%`);
    }

    if (tag) {
      countSql += ` AND tags LIKE ?`;
      countArgs.push(`%"${tag}"%`);
    }

    if (startDate) {
      countSql += ` AND createdAt >= ?`;
      countArgs.push(startDate);
    }

    if (endDate) {
      countSql += ` AND createdAt <= ?`;
      countArgs.push(endDate + " 23:59:59");
    }

    const countResult = await database.execute({
      sql: countSql,
      args: countArgs,
    });
    const total = Number(countResult.rows[0]?.total || 0);

    return new Response(
      JSON.stringify({
        success: true,
        notes,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + limit < total,
        },
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ...rateLimitResult.headers,
        },
      }
    );
  } catch (error) {
    logger.error("Notes GET error", error);
    logAPIResponse('GET', '/api/notes', 500, Date.now() - startTime);

    // Handle authentication errors
    if (error instanceof Error && error.message === "Unauthorized") {
      return createUnauthorizedResponse();
    }

    return createServerErrorResponse("Internal server error");
  }
};
