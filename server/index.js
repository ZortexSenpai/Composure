import { loadConfig } from './config.js';
import { startComposure } from './composure.js';

let config;
let composure;
try {
  config = loadConfig();
  composure = await startComposure(config);
} catch (err) {
  console.error(`Composure cannot start: ${err.message}`);
  process.exit(1);
}
console.log(`Composure ${composure.version} listening on http://${config.host}:${config.port}`);
if (config.disableAuth) console.warn('The login is turned off (DISABLE_AUTH): whoever can reach this address controls the Docker host');
composure.recovered.then(
  () => console.log('Connected to Docker'),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  await composure.stop();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
