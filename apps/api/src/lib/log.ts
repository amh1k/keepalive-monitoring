/** JSON lines on stdout, no dependency. */
export type Logger = {
  info(msg: string, f?: object): void;
  warn(msg: string, f?: object): void;
  error(msg: string, f?: object): void;
};

export function createLogger(base: object = {}, write: (line: string) => void = (l) => process.stdout.write(l)): Logger {
  const emit = (level: string, msg: string, f?: object) => {
    write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...base, ...f }) + "\n");
  };
  return {
    info: (msg, f) => emit("info", msg, f),
    warn: (msg, f) => emit("warn", msg, f),
    error: (msg, f) => emit("error", msg, f),
  };
}
