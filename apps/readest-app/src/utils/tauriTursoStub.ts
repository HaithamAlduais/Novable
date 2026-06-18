// Stub for tauri-plugin-turso — this Tauri-native SQLite plugin is not
// available on the web platform. All exports are no-ops / placeholder types
// so that the bundler can resolve the module without errors.
// The NativeDatabaseService that imports this is only instantiated at runtime
// when the app is running as a native Tauri app (platform !== 'web').

export type QueryResult = {
  lastInsertId: number;
  rowsAffected: number;
};

export class Database {
  static async load(_path: string): Promise<Database> {
    throw new Error('tauri-plugin-turso is not available on the web platform');
  }

  async execute(_sql: string, _params?: unknown[]): Promise<QueryResult> {
    throw new Error('tauri-plugin-turso is not available on the web platform');
  }

  // The real plugin's select<R> returns R directly (the caller passes T[] as R to get T[])
  async select<R>(_sql: string, _params?: unknown[]): Promise<R> {
    throw new Error('tauri-plugin-turso is not available on the web platform');
  }

  async batch(_statements: string[]): Promise<void> {
    throw new Error('tauri-plugin-turso is not available on the web platform');
  }

  async close(): Promise<void> {
    throw new Error('tauri-plugin-turso is not available on the web platform');
  }
}
