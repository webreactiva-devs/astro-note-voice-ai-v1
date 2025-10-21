import pino from 'pino';

// ===========================================
// LOGGER CONFIGURATION
// ===========================================

/**
 * Get environment variables safely
 */
function getEnvVar(key: string, defaultValue = ''): string {
  // Browser environment
  if (typeof import.meta !== 'undefined' && import.meta.env) {
    return (import.meta.env[key] as string) || defaultValue;
  }

  // Node.js environment
  if (typeof process !== 'undefined' && process.env) {
    return process.env[key] || defaultValue;
  }

  return defaultValue;
}

/**
 * Get current environment
 */
function getEnvironment(): 'development' | 'production' | 'test' {
  const env = getEnvVar('NODE_ENV', 'development');
  if (env === 'production') return 'production';
  if (env === 'test') return 'test';
  return 'development';
}

/**
 * Check if debug logs are enabled
 */
function isDebugEnabled(): boolean {
  return getEnvVar('ENABLE_DEBUG_LOGS', 'false') === 'true';
}

/**
 * Check if running in browser
 */
function isBrowser(): boolean {
  return typeof window !== 'undefined';
}

// ===========================================
// PINO LOGGER INSTANCE
// ===========================================

const environment = getEnvironment();
const debugEnabled = isDebugEnabled();

/**
 * Create pino logger with appropriate configuration
 */
const pinoLogger = pino({
  level: environment === 'production' ? 'warn' : debugEnabled ? 'debug' : 'info',

  // Browser configuration
  browser: {
    asObject: true,
    serialize: true,
  },

  // Server configuration (only applies in Node.js)
  ...(isBrowser() ? {} : {
    transport: environment === 'development' ? {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'HH:MM:ss',
        ignore: 'pid,hostname',
      }
    } : undefined,
  }),

  // Redact sensitive fields
  redact: {
    paths: [
      'password',
      'secret',
      'token',
      'apiKey',
      'api_key',
      'authToken',
      'auth_token',
      'BETTER_AUTH_SECRET',
      'GROQ_API_KEY',
      'TURSO_AUTH_TOKEN',
      'req.headers.authorization',
      'req.headers.cookie',
    ],
    remove: true,
  },

  // Base metadata
  base: {
    env: environment,
  },
});

// ===========================================
// SAFE LOGGING INTERFACE
// ===========================================

/**
 * List of sensitive field names to never log
 */
const SENSITIVE_FIELDS = [
  'password',
  'secret',
  'token',
  'apiKey',
  'api_key',
  'authToken',
  'auth_token',
  'cookie',
  'authorization',
  'BETTER_AUTH_SECRET',
  'GROQ_API_KEY',
  'TURSO_AUTH_TOKEN',
  'TURSO_DATABASE_URL',
];

/**
 * Sanitize an object to remove sensitive fields
 */
function sanitizeData(data: any): any {
  if (data === null || data === undefined) {
    return data;
  }

  if (typeof data !== 'object') {
    return data;
  }

  if (Array.isArray(data)) {
    return data.map(sanitizeData);
  }

  const sanitized: any = {};
  for (const key in data) {
    // Check if key contains sensitive field name (case insensitive)
    const isSensitive = SENSITIVE_FIELDS.some(field =>
      key.toLowerCase().includes(field.toLowerCase())
    );

    if (isSensitive) {
      sanitized[key] = '[REDACTED]';
    } else if (typeof data[key] === 'object') {
      sanitized[key] = sanitizeData(data[key]);
    } else {
      sanitized[key] = data[key];
    }
  }

  return sanitized;
}

/**
 * Logger interface with safety checks
 */
export const logger = {
  /**
   * Debug level - only in development with ENABLE_DEBUG_LOGS=true
   */
  debug(message: string, data?: any) {
    if (environment === 'development' && debugEnabled) {
      pinoLogger.debug(data ? sanitizeData(data) : {}, message);
    }
  },

  /**
   * Info level - development and staging only
   */
  info(message: string, data?: any) {
    if (environment !== 'production') {
      pinoLogger.info(data ? sanitizeData(data) : {}, message);
    }
  },

  /**
   * Warn level - all environments
   */
  warn(message: string, data?: any) {
    pinoLogger.warn(data ? sanitizeData(data) : {}, message);
  },

  /**
   * Error level - all environments
   */
  error(message: string, error?: any) {
    // For Error objects, extract useful info
    if (error instanceof Error) {
      pinoLogger.error({
        error: {
          message: error.message,
          name: error.name,
          stack: environment !== 'production' ? error.stack : undefined,
        }
      }, message);
    } else {
      pinoLogger.error(error ? sanitizeData(error) : {}, message);
    }
  },

  /**
   * Fatal level - critical errors in all environments
   */
  fatal(message: string, error?: any) {
    if (error instanceof Error) {
      pinoLogger.fatal({
        error: {
          message: error.message,
          name: error.name,
          stack: error.stack,
        }
      }, message);
    } else {
      pinoLogger.fatal(error ? sanitizeData(error) : {}, message);
    }
  },
};

// ===========================================
// SPECIALIZED LOGGERS
// ===========================================

/**
 * API request logger
 */
export function logAPIRequest(method: string, path: string, userId?: string) {
  logger.info(`API Request: ${method} ${path}`, {
    method,
    path,
    userId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * API response logger
 */
export function logAPIResponse(
  method: string,
  path: string,
  status: number,
  duration?: number
) {
  const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';

  const data = {
    method,
    path,
    status,
    duration: duration ? `${duration}ms` : undefined,
    timestamp: new Date().toISOString(),
  };

  if (level === 'error') {
    logger.error(`API Response: ${method} ${path} - ${status}`, data);
  } else if (level === 'warn') {
    logger.warn(`API Response: ${method} ${path} - ${status}`, data);
  } else {
    logger.info(`API Response: ${method} ${path} - ${status}`, data);
  }
}

/**
 * Database query logger
 */
export function logDatabaseQuery(operation: string, table: string, duration?: number) {
  logger.debug(`Database: ${operation} on ${table}`, {
    operation,
    table,
    duration: duration ? `${duration}ms` : undefined,
  });
}

/**
 * Configuration validation logger
 */
export function logConfigValidation(success: boolean, errors?: string[]) {
  if (success) {
    logger.info('✅ Environment configuration validated');
  } else {
    logger.error('❌ Environment configuration validation failed', { errors });
  }
}

/**
 * Security event logger
 */
export function logSecurityEvent(
  event: 'auth_failure' | 'rate_limit' | 'invalid_token' | 'csrf_attempt',
  details?: any
) {
  logger.warn(`Security Event: ${event}`, sanitizeData(details));
}

// ===========================================
// DEVELOPMENT HELPERS
// ===========================================

/**
 * Check if we should log in current environment
 */
export function shouldLog(level: 'debug' | 'info' | 'warn' | 'error'): boolean {
  if (environment === 'production') {
    return level === 'warn' || level === 'error';
  }

  if (level === 'debug') {
    return debugEnabled;
  }

  return true;
}

/**
 * Get current log level
 */
export function getLogLevel(): string {
  return pinoLogger.level;
}

// ===========================================
// EXPORTS
// ===========================================

export default logger;
