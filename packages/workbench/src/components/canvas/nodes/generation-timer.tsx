import { useEffect, useState } from "react";

/** 「生成中」的秒表：节点被虚拟化卸载再挂回来时不能归零，所以开始时间放在模块级。 */
const startedAt = new Map<string, number>();
/** 超过这个时长还没结束，只可能是上一轮生成留下的时间戳，按新一轮重新计时。 */
const MAX_AGE_MS = 60 * 60 * 1000;

function startOf(key: string): number | undefined {
    const start = startedAt.get(key);
    if (start === undefined) return undefined;
    if (Date.now() - start > MAX_AGE_MS) {
        startedAt.delete(key);
        return undefined;
    }
    return start;
}

function elapsedSeconds(key: string): number {
    const start = startOf(key);
    return start === undefined ? 0 : Math.max(0, Math.floor((Date.now() - start) / 1000));
}

export function formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/** key 用节点 id（批量出图时带上槽位 id），active 为 true 时开始计时。 */
export function useElapsedSeconds(key: string, active: boolean): number {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        if (!active) {
            startedAt.delete(key);
            setSeconds(0);
            return;
        }
        if (startOf(key) === undefined) startedAt.set(key, Date.now());
        setSeconds(elapsedSeconds(key));
        const timer = setInterval(() => setSeconds(elapsedSeconds(key)), 1000);
        return () => clearInterval(timer);
    }, [key, active]);
    return seconds;
}

/** 生成中的文案：生成中 · 12s */
export function GeneratingLabel({ nodeKey, active, className }: { nodeKey: string; active: boolean; className?: string }) {
    const seconds = useElapsedSeconds(nodeKey, active);
    return (
        <span className={className ?? "text-[10px] tracking-[0.2em]"}>
            生成中 · {formatElapsed(seconds)}
        </span>
    );
}
