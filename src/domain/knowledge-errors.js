export class KnowledgeError extends Error {
  constructor(code, message, { status } = {}) {
    super(message);
    this.name = 'KnowledgeError';
    this.code = code;
    this.status = status;
  }
}
