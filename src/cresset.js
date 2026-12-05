import { pathToFileURL } from 'node:url';
import { parentPort, Worker, workerData } from 'node:worker_threads';

async function sendNotice({ name, fields, client }, load = (path) => import(pathToFileURL(path).href)) {
  const { loadConfig, senderConfig, getToken, buildEvent, httpPost } = await load(client);
  const cfg = loadConfig();
  const entry = cfg.senders?.[name];
  // Legacy 'both' uses the same Cresset-first path as 'cresset'.
  if (entry?.mode !== 'both' && entry?.mode !== 'cresset') return false;
  const sender = senderConfig(cfg, name);
  if (!sender.url?.trim()) return false;
  let token;
  try {
    token = getToken({ ...sender, secret_timeout_seconds: 2 });
  } catch {
    return false;
  }
  if (!token) return false;
  // A one-shot post keeps failed alerts out of the kit's retry spool.
  const event = buildEvent(fields, { ...sender, defaults: {} });
  const { status } = await httpPost(sender.url, '/v1/events', token, event, 4);
  return status >= 200 && status < 300;
}

if (workerData?.arkCressetNotice) parentPort.postMessage(await sendNotice(workerData.arkCressetNotice));

export async function tryCressetNotice({ name, fields, log, client, load }) {
  if (!client) return false;
  const notice = { name, fields, client };
  let worker;
  let deadline;
  try {
    if (load) return await sendNotice(notice, load);
    // The kit can block on disk or a credential command.
    worker = new Worker(new URL(import.meta.url), { execArgv: [], workerData: { arkCressetNotice: notice } });
    return await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', reject);
      deadline = setTimeout(reject, 10000);
    });
  } catch {
    log('Cresset could not process the alert.');
    return false;
  } finally {
    clearTimeout(deadline);
    if (worker) void worker.terminate();
  }
}
