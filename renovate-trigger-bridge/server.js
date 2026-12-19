const http = require('node:http');
const {
  buildBridgeLogEntry,
  createDeliveryDeduper,
  createDispatchDebouncer,
  forwardToOpenHands,
  logBridgeEvent,
  resolveTrigger,
  verifyGitHubSignature,
} = require('./bridge');

const port = Number(process.env.PORT || 3000);
const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;
const dryRun = process.env.RENOVATE_BRIDGE_DRY_RUN === 'true';

if (process.env.OPENHANDS_EVENTS_URL && !process.env.OPENHANDS_WEBHOOK_SECRET) {
  throw new Error('OPENHANDS_WEBHOOK_SECRET is required when OPENHANDS_EVENTS_URL is set');
}

const deliveryDeduper = createDeliveryDeduper({
  ttlMs: Number(process.env.RENOVATE_BRIDGE_DELIVERY_TTL_MS || 60 * 60 * 1000),
});

const dispatchDebouncer = createDispatchDebouncer({
  quietMs: Number(process.env.RENOVATE_BRIDGE_QUIET_MS || 30 * 1000),
  maxWaitMs: Number(process.env.RENOVATE_BRIDGE_MAX_WAIT_MS || 5 * 60 * 1000),
});

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];

    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json',
  });
  response.end(JSON.stringify(body));
}

async function handleWebhook(request, response) {
  const rawBody = await readBody(request);
  const signature = request.headers['x-hub-signature-256'];
  const event = request.headers['x-github-event'];
  const delivery = request.headers['x-github-delivery'];

  if (!verifyGitHubSignature(webhookSecret, rawBody, signature)) {
    logBridgeEvent('invalid_signature', { delivery, event, reason: 'invalid signature' });
    sendJson(response, 401, { ok: false, error: 'invalid signature' });
    return;
  }

  const payload = JSON.parse(rawBody.toString('utf8'));

  void forwardToOpenHands({ event, delivery, action: payload.action, rawBody });

  const trigger = resolveTrigger(event, payload);
  const logDetails = {
    delivery,
    event,
    action: payload.action,
    repository: trigger.repository || (payload.repository && payload.repository.full_name),
    reason: trigger.reason,
  };

  if (!trigger.shouldTrigger) {
    logBridgeEvent('ignored', logDetails);
    sendJson(response, 202, {
      ok: true,
      triggered: false,
      reason: trigger.reason,
      delivery,
    });
    return;
  }

  if (deliveryDeduper.check(delivery)) {
    logBridgeEvent('duplicate', logDetails);
    sendJson(response, 202, {
      ok: true,
      triggered: false,
      duplicate: true,
      repository: trigger.repository,
      reason: 'duplicate delivery',
      delivery,
    });
    return;
  }

  if (dryRun) {
    logBridgeEvent('dry_run', logDetails);
    sendJson(response, 202, {
      ok: true,
      triggered: false,
      dryRun: true,
      repository: trigger.repository,
      reason: trigger.reason,
      delivery,
    });
    return;
  }

  const scheduled = dispatchDebouncer.schedule(trigger.repository, trigger.reason);
  logBridgeEvent('scheduled', logDetails);
  sendJson(response, 202, {
    ok: true,
    triggered: true,
    repository: trigger.repository,
    reason: trigger.reason,
    delivery,
    scheduled,
  });
}

const server = http.createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/healthz') {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === 'POST' && request.url === '/github-webhook') {
      await handleWebhook(request, response);
      return;
    }

    sendJson(response, 404, { ok: false, error: 'not found' });
  } catch (error) {
    console.error(JSON.stringify(buildBridgeLogEntry('error', { error: error.message })));
    sendJson(response, 500, { ok: false, error: error.message });
  }
});

server.listen(port, () => {
  console.log(`renovate trigger bridge listening on :${port}`);
});
