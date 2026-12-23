const SAFE_MESSAGE_NAME_RE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;

function getValidatedWebhookUrl() {
  const raw = String(process.env.GCHAT_WEBHOOK_URL || '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'chat.googleapis.com') {
      console.warn('[pauses-chat] GCHAT_WEBHOOK_URL ignorée : hôte/protocole non autorisé.');
      return null;
    }
    return parsed;
  } catch {
    console.warn('[pauses-chat] GCHAT_WEBHOOK_URL invalide.');
    return null;
  }
}

/**
 * Sends a notification message to Google Chat if GCHAT_WEBHOOK_URL is configured.
 * Errors are swallowed so chat outages never block pause workflows.
 */
export async function postMessage(text, opts = {}) {
  const webhookUrl = getValidatedWebhookUrl();
  if (!webhookUrl) {
    return { thread: '', name: '', skipped: true };
  }

  const target = new URL(webhookUrl.toString());
  const payload = { text: String(text || '').slice(0, 4000) };

  if (opts.threadName && opts.replyInThread) {
    target.searchParams.set('messageReplyOption', 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
    payload.thread = { name: String(opts.threadName).trim() };
  }

  try {
    const res = await fetch(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const result = await res.json().catch(() => null);
    return {
      thread: result?.thread?.name || '',
      name: result?.name || '',
    };
  } catch (err) {
    console.warn('[pauses-chat] postMessage error:', err?.message || err);
    return { thread: '', name: '' };
  }
}

/**
 * Deletes a previously posted Google Chat message by resource name.
 */
export async function deleteMessage(messageName) {
  const name = String(messageName || '').trim();
  if (!name || !SAFE_MESSAGE_NAME_RE.test(name)) return;

  const webhookUrl = getValidatedWebhookUrl();
  if (!webhookUrl) return;

  const key = webhookUrl.searchParams.get('key');
  const token = webhookUrl.searchParams.get('token');
  if (!key || !token) return;

  const delUrl = new URL(`https://chat.googleapis.com/v1/${name}`);
  delUrl.searchParams.set('key', key);
  delUrl.searchParams.set('token', token);

  try {
    await fetch(delUrl.toString(), {
      method: 'DELETE',
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn('[pauses-chat] deleteMessage error:', err?.message || err);
  }
}

export function isConfigured() {
  return getValidatedWebhookUrl() !== null;
}
