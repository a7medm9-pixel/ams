/** Application error with a stable machine code, an HTTP status and an Arabic user message. */
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what = 'العنصر') => new AppError('NOT_FOUND', `${what} غير موجود`, 404);
export const forbidden = (message = 'ليست لديك صلاحية لتنفيذ هذا الإجراء') => new AppError('FORBIDDEN', message, 403);
export const unauthorized = (message = 'يجب تسجيل الدخول') => new AppError('UNAUTHENTICATED', message, 401);
export const badRequest = (code: string, message: string, details?: unknown) => new AppError(code, message, 400, details);
export const unprocessable = (code: string, message: string, details?: unknown) => new AppError(code, message, 422, details);
export const conflict = (code: string, message: string, details?: unknown) => new AppError(code, message, 409, details);

/** Map low-level database errors to AppErrors (constraint violations raised by the DB guards). */
export function mapDbError(e: unknown): AppError | null {
  const err = e as { code?: string; message?: string; constraint?: string; detail?: string };
  switch (err?.code) {
    case '23505':
      return conflict('DUPLICATE', 'السجل موجود مسبقاً (تكرار)', { constraint: err.constraint });
    case '23503':
      return conflict('REFERENCE_VIOLATION', 'العملية مرتبطة ببيانات أخرى أو تشير إلى بيانات غير موجودة', { constraint: err.constraint });
    case '23514':
      return unprocessable('CONSTRAINT_VIOLATION', err.message?.replace(/^.*?: /, '') || 'قيمة مخالفة للقيود', { constraint: err.constraint });
    case '23502':
      return unprocessable('MISSING_VALUE', 'حقل مطلوب غير موجود', { detail: err.detail });
    case '42501':
      return new AppError('IMMUTABLE_RECORD', 'هذا السجل محمي من التعديل (سجل مالي أو شحنة مغلقة). استخدم قيد تعديل أو أعد فتح الشحنة بصلاحية خاصة.', 409, { message: err.message });
    default:
      return null;
  }
}
