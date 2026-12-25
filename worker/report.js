// The worker talks to the server through JSON lines on stdout, or on stderr when a file goes there.

let output = 'stdout';

const send = (event) => process[output].write(`${JSON.stringify(event)}\n`);

export const report = {
  send,
  leaveStdout: () => (output = 'stderr'),
  info: (message) => send({ type: 'log', level: 'info', message }),
  warning: (message) => send({ type: 'log', level: 'warning', message }),
  /** Reports at most twice a second. */
  progress(label, total) {
    let last = 0;
    return (done) => {
      const now = Date.now();
      if (now - last < 500) return;
      last = now;
      send({ type: 'progress', label, done, total });
    };
  },
};

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

export function formatBytes(bytes) {
  let n = bytes;
  let unit = 0;
  while (n >= 1000 && unit < UNITS.length - 1) {
    n /= 1000;
    unit += 1;
  }
  return `${unit === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${UNITS[unit]}`;
}
