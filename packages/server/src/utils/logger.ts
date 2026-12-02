import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {inspect} from "node:util";

import winston, {format, transports, type Logger as WinstonLogger} from "winston";

import {formatDateForFilename} from "./date.js";

/** 管理 Canvas Agent 的终端与文件 Debug 日志。 */
export class Logger {
    readonly enabled = process.argv.includes("--debug");
    private date = formatDateForFilename();
    private file?: InstanceType<typeof transports.File>;
    private readonly logger: WinstonLogger;
    private readonly output: winston.Logform.Format;

    /** 普通模式输出 Info 以上日志，Debug 模式额外输出 Debug 并写入文件。 */
    constructor() {
        const line = format.printf(({level, message, timestamp, details}) => `${timestamp} ${level.toUpperCase()} ${message}${formatDetails(details)}`);
        this.output = format.combine(format.timestamp({format: "YYYY-MM-DD HH:mm:ss"}), line);
        this.file = this.enabled ? this.createFile() : undefined;
        this.logger = winston.createLogger({
            level: this.enabled ? "debug" : "info",
            transports: [
                new transports.Console({format: this.output, stderrLevels: ["error"]}),
                ...(this.file ? [this.file] : []),
            ],
        });
    }

    /** 当天日志文件；跨天后指向新的一天。 */
    get filePath() {
        return this.enabled ? path.join(os.homedir(), ".infinite-canvas", "logs", `infinite-canvas-${this.date}.log`) : "";
    }

    /** 输出 Debug 级别日志。 */
    debug(message: string, details?: unknown) {
        this.write("debug", message, details);
    }

    /** 输出 Info 级别日志。 */
    info(message: string, details?: unknown) {
        this.write("info", message, details);
    }

    /** 输出 Warn 级别日志。 */
    warn(message: string, details?: unknown) {
        this.write("warn", message, details);
    }

    /** 输出 Error 级别日志。 */
    error(message: string, details?: unknown) {
        this.write("error", message, details);
    }

    private write(level: "debug" | "info" | "warn" | "error", message: string, details?: unknown) {
        this.rotate();
        if (details === undefined) this.logger[level](message);
        else this.logger[level](message, {details: sanitize(details)});
    }

    /** 跨天时换成当天的文件，长时间运行的服务器不会继续写启动那天的日志。 */
    private rotate() {
        if (!this.enabled) return;
        const date = formatDateForFilename();
        if (date === this.date) return;
        this.date = date;
        const previous = this.file;
        this.file = this.createFile();
        this.logger.add(this.file);
        if (previous) this.logger.remove(previous);
    }

    private createFile() {
        fs.mkdirSync(path.dirname(this.filePath), {recursive: true});
        return new transports.File({filename: this.filePath, format: this.output});
    }
}

/** 将日志详情格式化为紧凑的单行文本。 */
function formatDetails(details: unknown) {
    if (details === undefined) return "";
    if (!details || typeof details !== "object" || Array.isArray(details)) return ` ${inspect(details, {depth: null, breakLength: Infinity})}`;
    const text = Object.entries(details).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${inspect(value, {depth: null, breakLength: Infinity})}`).join(" ");
    return text ? ` ${text}` : "";
}

/** 清理日志内容中的敏感数据和不可序列化引用。 */
function sanitize(value: unknown, key = "", seen = new WeakSet<object>()): unknown {
    if (/token|authorization|api.?key|dataurl/i.test(key)) return "[REDACTED]";
    if (typeof value === "string" && value.startsWith("data:")) return `[DATA URL ${value.length} chars]`;
    if (value instanceof Error) return {name: value.name, message: value.message, stack: value.stack};
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => sanitize(item, key, seen));
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([field, item]) => [field, sanitize(item, field, seen)]));
}

export const logger = new Logger();
