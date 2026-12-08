// Ожидаемая ошибка входных данных (плохой файл или параметр).
// Всё остальное считается внутренней ошибкой программы.
export class ProcessingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProcessingError';
    this.code = code;
  }
}

export function fail(code, message) {
  throw new ProcessingError(code, message);
}
