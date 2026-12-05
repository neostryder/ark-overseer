import { pathToFileURL } from 'node:url';
import { Worker, workerData } from 'node:worker_threads';

async function sendCopy({ name, fields, client, directOk }, load = (path) => import(pathToFileURL(path).href)) {
  const { loadConfig, senderConfig, getToken, sendEvent } = await load(client);
  const cfg = loadConfig();
  const entry = cfg.senders?.[name];
  if (entry?.mode !== 'both' && entry?.mode !== 'cresset') return;
  const sender = senderConfig(cfg, name);
  if (!sender.url?.trim()) return;
  let token;
  try {
    token = getToken({ ...sender, secret_timeout_seconds: 2 });
  } catch {
    return;
  }
  cfg.senders = {
    ...cfg.senders,
    [name]: { ...entry, mode: 'both', remote_config: false, timeout_seconds: 4, defaults: {} },
  };
  await sendEvent(fields, name, { cfg, token, fallback: () => directOk });
}

if (workerData?.arkCressetCopy) await sendCopy(workerData.arkCressetCopy);

export function compareNotice({ name, fields, directOk, log, client, load }) {
  if (!client) return;
  const copy = { name, fields, client, directOk };
  const failed = () => log('Cresset could not process the alert.');
  if (load) {
    setImmediate(() => {
      void sendCopy(copy, load).catch(failed);
    });
    return;
  }
  try {
    // The kit can block on disk or a credential command.
    const worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { arkCressetCopy: copy } });
    const deadline = setTimeout(() => {
      failed();
      void worker.terminate();
    }, 10000);
    worker.once('error', failed);
    worker.once('exit', () => clearTimeout(deadline));
  } catch {
    failed();
  }
}
