export interface ReturnServerOptions {
  /**
   * Enable local QA endpoints (`GET /__qa/events` and `PUT /__qa/fault`).
   * Defaults to `process.env.RETURN_QA === '1'`.
   */
  qa?: boolean;
  /**
   * Absolute path to the SQLite database file (for example, `/path/to/console.sqlite`).
   * Omit to use an in-memory SQLite database.
   */
  databasePath?: string;
}

export interface ReturnServerAddress {
  address: string;
  family: string;
  port: number;
}

export interface ReturnServer {
  readonly listening: boolean;
  address(): ReturnServerAddress | string | null;
  listen(port?: number, hostname?: string, listeningListener?: () => void): this;
  listen(port?: number, listeningListener?: () => void): this;
  close(callback?: (error?: Error) => void): this;
  closeAllConnections(): void;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  once(event: string | symbol, listener: (...args: unknown[]) => void): this;
  off(event: string | symbol, listener: (...args: unknown[]) => void): this;
  emit(event: string | symbol, ...args: unknown[]): boolean;
}

/**
 * Create the local Return Review Console HTTP server backed by `node:sqlite`.
 */
export function createReturnServer(options?: ReturnServerOptions): ReturnServer;
