/**
 * 极简分级日志：所有日志只走 stderr（stdout 属于 MCP 协议）。
 * 级别：debug < info < warn < error，由 PI_BRIDGE_LOG_LEVEL 控制，默认 info。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({
  level = 'info',
  name = 'pi-bridge',
  sink = process.stderr,
  prefix = '',
} = {}) {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  const write = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const label = lvl === 'info' ? '' : `${lvl.toUpperCase()} `;
    sink.write(`[${name}] ${prefix}${label}${args.join(' ')}\n`);
  };
  return {
    level,
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  };
}
