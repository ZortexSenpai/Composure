/** Resolves with { code, stderr } once the process has ended. */
export function finished(child, name) {
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (text) => {
    stderr = (stderr + text).slice(-20_000);
  });
  return new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`Cannot run ${name}: ${err.message}`)));
    child.on('close', (code, signal) => resolve({ code: code ?? signal, stderr }));
  });
}
